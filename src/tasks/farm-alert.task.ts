import { In, IsNull, LessThanOrEqual, MoreThan, type Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmAlert } from "@/entities/farm-alert.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlertService, type OpenFarmAlert } from "@/services/farm/farm-alert.service";
import { FarmTimeService } from "@/services/farm/farm-time.service";
import { clock, LOW_USE_ID, notPrintingBecause } from "@/services/farm/farm-alerts";
import { isStalledId } from "@/services/farm/silent-failures";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { isAttended } from "@/services/heartfelt/order-forecast";
import { NotificationService } from "@/services/notifications/notification.service";
import { type FarmEventKey, NotificationEvent } from "@/services/notifications/notification.constants";

/**
 * Farm fork: keeps the alerts and their history going without a Live page open, and sends one message when too few
 * printers print while work waits, and one for each failure that shows nowhere else (a stalled print, a website link
 * that stopped). Orders whose files must be ready soon and failed
 * prints get one message each. Failed and paused prints, printers lost mid-print and late orders have their own messages, so the
 * other alerts send nothing here. Quiet outside the hours someone is there: a farm that stood still overnight is
 * reported in the morning. Only a stalled print is reported at any hour, as a paused one is.
 */
export class FarmAlertTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmAlert>;
  /** A farm that hovers around the limit would otherwise report it all day */
  cooldownMs = 2 * 3600_000;
  /** Try again until one channel got the message */
  retryMs = 60_000;
  private retryAt = 0;
  private silentRetryAt = 0;
  private remindRetryAt = 0;
  private readonly onceRetryAt = new Map<string, number>();
  /** A failed print's printer needs a moment to say what it does next */
  reprintHoldMs = 2 * 60_000;
  /** A printer that drops out for a while moves every date: a file has to be due this long to count */
  fileHoldMs = 10 * 60_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmAlertService: FarmAlertService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
    private readonly farmTimeService: FarmTimeService,
  ) {
    this.logger = loggerFactory(FarmAlertTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmAlert);
  }

  async run() {
    const printers = await this.farmAlertService.update();
    const now = this.now();
    const attended = isAttended(now, await this.orderForecastService.attendedHours());
    await this.reportSilentFailures(now, attended);
    if (attended) {
      await this.remind(now);
      await this.reportFilesDue(now);
      await this.reportReprints(now);
      await this.reportFileChecks(now);
      await this.reportLowUse(printers, now);
    }
    // Last: counting hours must not hold up a message
    await this.farmTimeService.record(printers, this.farmAlertService.stalledPrinters(), now);
  }

  /**
   * One more message about a printer that still waits for someone. Only while someone is there: what stops at night is
   * reminded of in the morning. A printer gets one reminder at a time, also when what is wrong with it changes.
   */
  private async remind(now: number) {
    const { remindMinutes } = await this.farmAlertService.getSettings();
    if (!remindMinutes || now < this.remindRetryAt) return;
    const waitMs = remindMinutes * 60_000;
    const alerts = this.farmAlertService.stopped();
    if (!alerts.length) return;
    const rows = await this.repository.findBy({
      key: In(alerts.map((a) => a.id)),
      endedAt: IsNull(),
      remindedAt: IsNull(),
    });
    const recent = await this.repository.findBy({ remindedAt: MoreThan(new Date(now - waitMs)) });
    const due = alerts.filter((a) => {
      const row = rows.find((r) => r.key === a.id);
      if (!row || recent.some((r) => r.printerId === a.printerId)) return false;
      // A stalled print has stood still for a while before anyone is told: it counts from then
      const from = isStalledId(a.id) ? row.notifiedAt?.getTime() : Date.parse(a.since);
      return from !== undefined && now - from >= waitMs;
    });
    if (!due.length) return;
    const results = await this.notificationService.announce(NotificationEvent.Reminder, reminderMessage(due, now));
    if (!results.some((r) => r.ok)) {
      this.remindRetryAt = now + this.retryMs;
      return;
    }
    for (const row of rows) {
      if (due.some((a) => a.id === row.key)) await this.repository.update(row.id, { remindedAt: new Date(now) });
    }
    this.logger.log(`Reminded of ${due.length} printer(s) that wait for someone`);
  }

  /** Once per order and ship-by date */
  private reportFilesDue(now: number) {
    return this.reportOnce(NotificationEvent.FilesDue, this.farmAlertService.filesDue(), now, {
      holdMs: this.fileHoldMs,
      againAfterMs: Infinity,
      emoji: "📄",
      many: (n) => `${n} orders need their print files soon`,
      tags: ["page_facing_up"],
    });
  }

  /** Once per failed print, when the plan for the reprint has settled */
  private reportReprints(now: number) {
    return this.reportOnce(NotificationEvent.Reprint, this.farmAlertService.reprints(), now, {
      holdMs: this.reprintHoldMs,
      // The same unit can fail again, after its reprint started. Sooner than this it is the same failure
      againAfterMs: this.reprintHoldMs * 5,
      emoji: "🔁",
      many: (n) => `${n} prints failed: print them again`,
      tags: ["repeat"],
    });
  }

  /** Once per file version */
  private reportFileChecks(now: number) {
    return this.reportOnce(NotificationEvent.FileCheck, this.farmAlertService.fileChecks(), now, {
      // The website's version can come in a little before its file
      holdMs: this.reprintHoldMs,
      againAfterMs: Infinity,
      emoji: "🔍",
      many: (n) => `${n} print files do not look right`,
      tags: ["mag"],
    });
  }

  /** One message for all alerts nobody was told about yet, once they have lasted */
  private async reportOnce(
    event: FarmEventKey,
    alerts: OpenFarmAlert[],
    now: number,
    how: { holdMs: number; againAfterMs: number; emoji: string; many: (n: number) => string; tags: string[] },
  ) {
    if (!alerts.length || now < (this.onceRetryAt.get(event) ?? 0)) return;
    const keys = alerts.map((a) => a.id);
    const rows = await this.repository.findBy({
      key: In(keys),
      endedAt: IsNull(),
      notifiedAt: IsNull(),
      startedAt: LessThanOrEqual(new Date(now - how.holdMs)),
    });
    if (!rows.length) return;
    const toldSince = new Date(Math.max(0, now - how.againAfterMs));
    const told = await this.repository.findBy({ key: In(keys), notifiedAt: MoreThan(toldSince) });
    const due = alerts.filter((a) => rows.some((r) => r.key === a.id) && !told.some((r) => r.key === a.id));
    if (!due.length) return;
    const [one] = due;
    const results = await this.notificationService.announce(event, {
      title: `${how.emoji} ${due.length === 1 ? one.title : how.many(due.length)}`,
      body: due.length === 1 ? one.detail! : due.map((a) => `${a.title}. ${a.detail}`).join("\n"),
      tags: how.tags,
    });
    if (!results.some((r) => r.ok)) {
      this.onceRetryAt.set(event, now + this.retryMs);
      return;
    }
    for (const row of rows) {
      if (due.some((a) => a.id === row.key)) await this.repository.update(row.id, { notifiedAt: new Date(now) });
    }
    this.logger.log(`Sent ${event} about ${due.length} alert(s)`);
  }

  private async reportSilentFailures(now: number, attended: boolean) {
    if (now < this.silentRetryAt) return;
    for (const alert of this.farmAlertService.silentFailures()) {
      if (!attended && !isStalledId(alert.id)) continue;
      const row = await this.dueRow(alert.id, now);
      if (!row) continue;
      const results = await this.notificationService.announce(
        NotificationEvent.SilentFailure,
        silentFailureMessage(alert),
      );
      if (results.some((r) => r.ok)) {
        await this.repository.update(row.id, { notifiedAt: new Date(now) });
        this.logger.log(`Reported ${alert.id}: ${alert.detail}`);
      } else this.silentRetryAt = now + this.retryMs;
    }
  }

  /** The alert's row in the history, when nobody was told about it yet nor about the same thing a short while ago */
  private async dueRow(key: string, now: number): Promise<FarmAlert | null> {
    const row = await this.repository.findOneBy({ key, endedAt: IsNull(), notifiedAt: IsNull() });
    if (!row) return null;
    const recent = { key, notifiedAt: MoreThan(new Date(now - this.cooldownMs)) };
    return (await this.repository.existsBy(recent)) ? null : row;
  }

  private async reportLowUse(printers: LivePrinterDto[], now: number) {
    if (now < this.retryAt || this.farmAlertService.isSnoozed(LOW_USE_ID)) return;
    // The network or the whole farm is off: that is not about starting prints
    if (!printers.some((p) => p.enabled && p.online)) return;

    const row = await this.dueRow(LOW_USE_ID, now);
    if (!row) return;
    const waiting = await this.farmAlertService.countWaiting(printers);
    // It may just have ended: the row closes a little later
    if (!waiting) return;

    this.retryAt = now + this.retryMs;
    const results = await this.notificationService.announce(NotificationEvent.LowUse, this.message(printers, waiting));
    // Nobody got it (no channel wants it yet, or the internet is down): it stays due
    if (!results.some((r) => r.ok)) return;
    await this.repository.update(row.id, { notifiedAt: new Date(now) });
    this.logger.log(`Reported low utilisation: ${row.detail}`);
  }

  private message(printers: LivePrinterDto[], waiting: number) {
    const enabled = printers.filter((p) => p.enabled);
    const stopped = enabled.flatMap((p) => {
      const why = notPrintingBecause(p);
      return why ? [`${p.name}: ${why}`] : [];
    });
    return {
      title: `💤 ${enabled.length - stopped.length} of ${enabled.length} printers printing, ${waiting} waiting to print`,
      body: stopped.join("\n"),
      tags: ["zzz"],
    };
  }
}

function reminderMessage(alerts: OpenFarmAlert[], now: number) {
  const since = (a: OpenFarmAlert) => clock(Date.parse(a.since), now);
  // What an offline printer was printing can name a customer's engraving
  const what = (a: OpenFarmAlert) => (a.detail && !a.id.endsWith(":offline") ? `${a.title}: ${a.detail}` : a.title);
  const common = { tags: ["alarm_clock", "warning"], urgent: true };
  // Two things can be wrong with one printer: the most serious comes first
  const printers = alerts.filter((a, i) => alerts.findIndex((b) => b.printerId === a.printerId) === i);
  if (printers.length > 1) {
    return {
      ...common,
      title: `⏰ ${printers.length} printers still wait for someone`,
      body: printers.map((a) => `${a.printerName}, since ${since(a)}: ${what(a)}`).join("\n"),
    };
  }
  const [a] = printers;
  return {
    ...common,
    title: `⏰ ${a.printerName} still waits for someone, since ${since(a)}`,
    body: `${what(a)}\n${a.action}.`,
    printerId: a.printerId!,
    printerName: a.printerName,
    offer: /^\d+:pause/.test(a.id) ? ("resume" as const) : undefined,
  };
}

function silentFailureMessage(a: OpenFarmAlert) {
  const body = `${a.detail}\n${a.action}.`;
  if (a.printerId === null) return { title: `⚠️ ${a.title}`, body, tags: ["warning"] };
  return {
    title: `🐌 ${a.printerName}: ${a.title.toLowerCase()}`,
    body,
    tags: ["snail", "warning"],
    // Stops production until someone looks, as a pause does
    urgent: true,
    printerId: a.printerId,
    printerName: a.printerName,
  };
}
