import { IsNull, type Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmAlertSnooze } from "@/entities/farm-alert-snooze.entity";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { nextDayOpening } from "@/services/heartfelt/attended-hours";
import { HeartfeltStatusService } from "@/services/heartfelt/heartfelt-status.service";
import { HeartfeltSyncService, pollIntervalMs } from "@/services/heartfelt/heartfelt-sync.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { PrintQueueService } from "@/services/print-queue.service";
import { LiveStatusService, type LivePrinterDto } from "./live-status.service";
import { PowerLossResumeService } from "./power-loss-resume.service";
import {
  alertsFor,
  type FarmAlertItem,
  heldAlerts,
  isStopped,
  LOW_USE_ID,
  lowUseAlert,
  utilisation,
  waitingUnits,
} from "./farm-alerts";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { DatabaseBackupService } from "./database-backup.service";
import {
  failedUnits,
  fileDueAlert,
  fileCheckAlerts,
  isFileCheckId,
  isFileDueId,
  isReprintId,
  reprintAlerts,
  spoolAlerts,
} from "./planned-alerts";
import {
  backupFailedAlert,
  isBackupId,
  type FailingFile,
  failingFiles,
  FILES_FAILED_ID,
  filesFailedAlert,
  isStalledId,
  isWebsiteId,
  namesUnit,
  ordersStaleAlert,
  ordersStaleSince,
  type StallClock,
  stallClock,
  stalledAlert,
  START_MS,
  STATUS_STUCK_ID,
  STATUS_STUCK_MS,
  statusStuckAlert,
  TROUBLE_MS,
} from "./silent-failures";

/** An alert someone put off, for every screen. It makes no sound, sends no message and is not in the summaries. */
export interface AlertSnooze {
  /** ISO; null = until the alert is over */
  until: string | null;
  reason: string;
  by: string | null;
  at: string;
}

export interface OpenFarmAlert extends FarmAlertItem {
  since: string;
  snooze: AlertSnooze | null;
}

/** `opening` is the start of the next working day, `cleared` until the alert is over */
export const SNOOZE_FOR = ["hour", "4hours", "opening", "week", "cleared"] as const;
export type SnoozeFor = (typeof SNOOZE_FOR)[number];
const HOUR_MS = 3600_000;

export interface FarmAlertSettings {
  /** Alert when fewer than this percentage of the enabled printers print while work waits (0 = never) */
  lowUseBelow: number;
  /** ...for this many minutes in a row, so the gap between two jobs does not count */
  lowUseMinutes: number;
  /** Remind once when a stopped printer still waits for someone after this many minutes (0 = never) */
  remindMinutes: number;
}

interface Tracked {
  alert: FarmAlertItem;
  since: number;
  lastSeen: number;
  /** Its row in the history, once saved */
  rowId: number | null;
  /** What the row says, to save only changes */
  saved: string;
}

const savedFields = (a: FarmAlertItem) => ({
  severity: a.severity,
  kind: a.kind,
  title: a.title,
  detail: a.detail,
  printerName: a.printerName,
  orderNumber: a.orderNumber,
  unit: a.unit,
});

/**
 * Farm fork: the alerts that stand now and since when. The Live page and the periodic FarmAlertTask both read the
 * printers through here, so they always agree; the task writes the history.
 */
export class FarmAlertService {
  private readonly repository: Repository<FarmAlert>;
  private readonly snoozeRepository: Repository<FarmAlertSnooze>;
  private readonly snoozes = new Map<string, FarmAlertSnooze>();
  private readonly tracked = new Map<string, Tracked>();
  /** Alerts that are over, with a row still to be closed */
  private readonly ended = new Map<number, number>();
  private current = new Set<string>();
  private lowUse: FarmAlertItem | null = null;
  private lowUseSince: number | null = null;
  /** How long each printer's print has stood still. In memory only: after a restart it starts again. */
  private readonly stalls = new Map<number, StallClock>();
  /** What is wrong with the website link, each with since when */
  private website: { alert: FarmAlertItem; since: number }[] = [];
  /** What will go wrong unless someone acts first */
  private planned: FarmAlertItem[] = [];
  private plannedAt = 0;
  /** Dates and spools change slowly, and working them out takes a while */
  plannedEveryMs = 60_000;
  /** Just started: whether the website link works is not known yet */
  private websiteStarting = false;
  /** Null until they have been looked at */
  private failing: FailingFile[] | null = null;
  private startedAt: number | null = null;
  /** When the orders last were not coming through; since the start, as far as anyone knows */
  private cutOffAt = 0;
  private loading: Promise<void> | undefined;
  /** An alert that goes away and comes back within this is the same alert */
  graceMs = 60_000;
  /** A printer that drops off for a moment (Wi-Fi, server restart) is not worth a row in the history */
  offlineHoldMs = 20_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    typeormService: TypeormService,
    private readonly liveStatusService: LiveStatusService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly printQueueService: PrintQueueService,
    private readonly powerLossResumeService: PowerLossResumeService,
    private readonly heartfeltStatusService: HeartfeltStatusService,
    private readonly orderForecastService: OrderForecastService,
    private readonly nextPrintService: NextPrintService,
    private readonly databaseBackupService: DatabaseBackupService,
  ) {
    this.repository = typeormService.getDataSource().getRepository(FarmAlert);
    this.snoozeRepository = typeormService.getDataSource().getRepository(FarmAlertSnooze);
  }

  async getSettings(): Promise<FarmAlertSettings> {
    const { lowUseBelow, lowUseMinutes, remindMinutes } = await this.powerLossResumeService.getSettings();
    return { lowUseBelow, lowUseMinutes, remindMinutes };
  }

  async updateSettings(input: Partial<FarmAlertSettings>): Promise<FarmAlertSettings> {
    await this.powerLossResumeService.updateSettings(input);
    await this.load();
    await this.checkLowUse(await this.liveStatusService.listLive());
    return this.getSettings();
  }

  /** The live view, with each printer's alerts */
  async listLive(): Promise<(LivePrinterDto & { alerts: OpenFarmAlert[] })[]> {
    const printers = await this.liveStatusService.listLive();
    await this.observe(printers);
    return printers.map((p) => ({ ...p, alerts: this.alertsOf(p, this.now()).map((a) => this.withSince(a)) }));
  }

  /** Everything that needs someone now: each printer's alerts and the farm's own */
  async listOpen(): Promise<OpenFarmAlert[]> {
    await this.observe(await this.liveStatusService.listLive());
    return [...this.current].map((id) => this.withSince(this.tracked.get(id)!.alert));
  }

  /** Puts an alert off on every screen. It comes back when the time is over, and when it clears and happens again. */
  async snooze(key: string, how: SnoozeFor, reason: string, by: string | null): Promise<AlertSnooze> {
    const alert = (await this.listOpen()).find((a) => a.id === key);
    if (!alert) throw new NotFoundException("This alert is over already");
    if (how === "cleared" && alert.severity === "critical") {
      throw new BadRequestException("A critical alert can only be snoozed for a time");
    }
    const now = this.now();
    const until = {
      hour: now + HOUR_MS,
      "4hours": now + 4 * HOUR_MS,
      opening: nextDayOpening(now, await this.orderForecastService.attendedHours()),
      week: now + 7 * 24 * HOUR_MS,
      cleared: null,
    }[how];
    const row = { key, until: until === null ? null : new Date(until), reason, by, at: new Date(now) };
    await this.snoozeRepository.save(row);
    this.snoozes.set(key, row);
    return this.snoozeOf(alert)!;
  }

  async endSnooze(key: string) {
    await this.load();
    this.snoozes.delete(key);
    await this.snoozeRepository.delete({ key });
  }

  /** As last seen */
  isSnoozed(key: string) {
    const alert = this.tracked.get(key)?.alert;
    return !!alert && this.snoozeOf(alert) !== null;
  }

  /** Null when its time is over, or when the alert became critical after it was put off for good */
  private snoozeOf(alert: FarmAlertItem): AlertSnooze | null {
    const s = this.snoozes.get(alert.id);
    if (!s || (s.until ? s.until.getTime() <= this.now() : alert.severity === "critical")) return null;
    return { until: s.until?.toISOString() ?? null, reason: s.reason, by: s.by, at: s.at.toISOString() };
  }

  /** Forgets the snoozes that are over. What still waits after its time may be reminded of again. */
  private async cleanSnoozes() {
    for (const [key, s] of this.snoozes) {
      const over = s.until !== null && s.until.getTime() <= this.now();
      if (!over && this.tracked.has(key)) continue;
      if (over) await this.repository.update({ key, endedAt: IsNull() }, { remindedAt: null });
      await this.snoozeRepository.delete({ key });
      this.snoozes.delete(key);
    }
  }

  /** The alerts that stand as last seen, without those put off */
  private awake(wanted: (a: FarmAlertItem) => boolean): OpenFarmAlert[] {
    return [...this.current]
      .map((id) => this.withSince(this.tracked.get(id)!.alert))
      .filter((a) => !a.snooze && wanted(a));
  }

  /** Looks at the printers, the use of the farm, and brings the history up to date. Returns what it saw. */
  async update(): Promise<LivePrinterDto[]> {
    const printers = await this.liveStatusService.listLive();
    await this.load();
    await this.checkLowUse(printers);
    await this.checkWebsite();
    // The other alerts go on without it; the last answer stands. OrderRiskTask logs a forecast that fails.
    await this.checkPlanned(printers).catch(() => undefined);
    await this.observe(printers);
    await this.save();
    await this.cleanSnoozes();
    return printers;
  }

  /** The silent failures among the alerts, as last seen: these have no other message */
  silentFailures(): OpenFarmAlert[] {
    return this.awake(({ id }) => isStalledId(id) || isWebsiteId(id) || isBackupId(id));
  }

  /** The printers that stopped in the middle of their work and wait for someone, as last seen */
  stopped(): OpenFarmAlert[] {
    return this.awake(isStopped);
  }

  /** Orders whose files must be ready soon, as last seen */
  filesDue(): OpenFarmAlert[] {
    return this.awake((a) => isFileDueId(a.id));
  }

  /** Failed prints that have to be printed again, as last seen */
  reprints(): OpenFarmAlert[] {
    return this.awake((a) => isReprintId(a.id));
  }

  /** Files that do not look right for their unit, as last seen */
  fileChecks(): OpenFarmAlert[] {
    return this.awake((a) => isFileCheckId(a.id));
  }

  /** The printers whose print stands still although they say they print */
  stalledPrinters(): Set<number> {
    return new Set([...this.current].filter(isStalledId).map((id) => this.tracked.get(id)!.alert.printerId!));
  }

  /** Units ready to print plus jobs in the farm's queue */
  async countWaiting(printers: LivePrinterDto[]): Promise<number> {
    const [[, queued], orders] = await Promise.all([
      this.printQueueService.getGlobalQueuePaged(1, 1),
      this.heartfeltSyncService.listOrders(false),
    ]);
    return queued + waitingUnits(orders, printers);
  }

  private alertsOf(p: LivePrinterDto, now: number): FarmAlertItem[] {
    const stalled = stalledAlert(p, this.stalls.get(p.printerId), now);
    const planned = p.enabled && p.online ? this.planned.filter((a) => a.printerId === p.printerId) : [];
    return [...(stalled ? [stalled] : []), ...alertsFor(p, now), ...planned];
  }

  private withSince(alert: FarmAlertItem): OpenFarmAlert {
    return {
      ...alert,
      since: new Date(this.tracked.get(alert.id)?.since ?? this.now()).toISOString(),
      snooze: this.snoozeOf(alert),
    };
  }

  /** What was going on when the server stopped goes on from there */
  private load() {
    this.loading ??= Promise.all([this.repository.findBy({ endedAt: IsNull() }), this.snoozeRepository.find()]).then(
      ([rows, snoozes]) => {
        for (const s of snoozes) this.snoozes.set(s.key, s);
        for (const r of rows) {
          const alert = { ...r, id: r.key, action: "", url: null } as unknown as FarmAlertItem;
          this.tracked.set(r.key, {
            alert,
            since: new Date(r.startedAt).getTime(),
            lastSeen: this.now(),
            rowId: r.id,
            saved: JSON.stringify(savedFields(alert)),
          });
        }
      },
      (e) => {
        this.loading = undefined;
        throw e;
      },
    );
    return this.loading;
  }

  private async observe(printers: LivePrinterDto[]) {
    await this.load();
    const now = this.now();
    this.watchStalls(printers, now);
    const alerts = printers.flatMap((p) => this.alertsOf(p, now));
    if (this.lowUse) alerts.push(this.lowUse);
    alerts.push(...this.website.map((w) => w.alert), ...this.planned.filter((a) => a.printerId === null));
    const backup = this.databaseBackupService.failing();
    if (backup) alerts.push(backupFailedAlert(backup.since, now));
    this.current = new Set(alerts.map((a) => a.id));
    for (const alert of alerts) {
      const known = this.tracked.get(alert.id);
      if (known) Object.assign(known, { alert, lastSeen: now });
      else {
        const since = this.startOf(alert) ?? now;
        this.tracked.set(alert.id, { alert, since, lastSeen: now, rowId: null, saved: "" });
      }
    }
    const held = heldAlerts(this.current);
    for (const [id, t] of this.tracked) {
      if (this.current.has(id)) continue;
      if (held(id) || (this.websiteStarting && isWebsiteId(id))) t.lastSeen = now;
      else if (now - t.lastSeen > this.graceMs) {
        this.tracked.delete(id);
        if (t.rowId !== null) this.ended.set(t.rowId, t.lastSeen);
      }
    }
  }

  /** When it began, for alerts that only show once something has lasted */
  private startOf(alert: FarmAlertItem): number | null | undefined {
    if (alert.id === LOW_USE_ID) return this.lowUseSince;
    if (isStalledId(alert.id)) return this.stalls.get(alert.printerId!)?.movedAt;
    return this.website.find((w) => w.alert.id === alert.id)?.since;
  }

  private watchStalls(printers: LivePrinterDto[], now: number) {
    const known = new Set(printers.map((p) => p.printerId));
    for (const id of this.stalls.keys()) if (!known.has(id)) this.stalls.delete(id);
    for (const p of printers) {
      const still = stallClock(this.stalls.get(p.printerId) ?? null, p, now);
      if (still) this.stalls.set(p.printerId, still);
      else this.stalls.delete(p.printerId);
    }
  }

  /**
   * Whether orders, files and status updates get through. A website that is down stops all three: that is one alert,
   * about the orders. So nothing new is raised about the other two while the orders do not come through either, nor
   * until they had time to catch up afterwards.
   */
  private async checkWebsite() {
    // Kept until the new answer is complete: a Live page can ask in between
    this.website = await this.websiteTrouble();
  }

  private async websiteTrouble() {
    const found: { alert: FarmAlertItem; since: number }[] = [];
    const now = this.now();
    if (this.startedAt === null) this.startedAt = this.cutOffAt = now;
    const configured = this.heartfeltSyncService.isConfigured();
    this.websiteStarting = configured && now - this.startedAt < START_MS;
    if (!configured) return found;

    const [state, missing] = await Promise.all([
      this.heartfeltSyncService.getState(),
      this.heartfeltSyncService.missingFiles(),
    ]);
    // Failed before a restart: it does not have to last its time again
    const old = this.failing ? undefined : this.tracked.get(FILES_FAILED_ID);
    this.failing = failingFiles(this.failing ?? [], missing, now, (ref) =>
      old && namesUnit(old.alert, ref) ? old.since : null,
    );
    if (this.websiteStarting) return found;

    const lastSuccess = state.lastSuccessAt ? new Date(state.lastSuccessAt).getTime() : null;
    const stale = ordersStaleSince(lastSuccess, this.startedAt, now, pollIntervalMs());
    if (stale !== null) {
      this.cutOffAt = now;
      found.push({ alert: ordersStaleAlert(lastSuccess, state.lastError, now), since: stale });
    }
    const lasted = (id: string, since: number, ms: number) =>
      now - since > ms && (this.tracked.has(id) || (!state.lastError && now - this.cutOffAt > ms));

    const stuck = stale === null ? await this.heartfeltStatusService.stuck() : null;
    if (stuck && lasted(STATUS_STUCK_ID, stuck.since, STATUS_STUCK_MS)) {
      found.push({ alert: statusStuckAlert(stuck, now), since: stuck.since });
    }
    const failed = this.failing.filter((f) => lasted(FILES_FAILED_ID, f.since, TROUBLE_MS));
    if (failed.length) {
      found.push({ alert: filesFailedAlert(failed), since: Math.min(...failed.map((f) => f.since)) });
    }
    return found;
  }

  private async checkPlanned(printers: LivePrinterDto[]) {
    const now = this.now();
    if (!this.heartfeltSyncService.isConfigured()) {
      this.planned = [];
      return;
    }
    if (Math.abs(now - this.plannedAt) < this.plannedEveryMs) return;
    const [forecast, orders, palette] = await Promise.all([
      this.orderForecastService.forecast(),
      this.heartfeltSyncService.listOrders(false),
      this.heartfeltSyncService.palette(),
    ]);
    // With the whole farm off nothing can be said about dates
    const files = forecast.workingPrinters ? forecast.filesDue.map((d) => fileDueAlert(d, now)) : [];
    const next = failedUnits(orders).length ? await this.nextPrintService.nextPrints(now) : {};
    const reprints = reprintAlerts(orders, next, forecast, printers, now);
    this.planned = [...files, ...reprints, ...fileCheckAlerts(orders), ...spoolAlerts(printers, orders, palette)];
    this.plannedAt = now;
  }

  private async checkLowUse(printers: LivePrinterDto[]) {
    const { lowUseBelow, lowUseMinutes } = await this.getSettings();
    const percent = utilisation(printers);
    if (percent === null || percent >= lowUseBelow || !(await this.countWaiting(printers))) {
      this.lowUse = null;
      this.lowUseSince = null;
      return;
    }
    // Low since before a restart: it does not have to last its minutes again
    this.lowUseSince ??= this.tracked.get(LOW_USE_ID)?.since ?? this.now();
    const longEnough = this.now() - this.lowUseSince >= lowUseMinutes * 60_000;
    this.lowUse = longEnough ? lowUseAlert(percent, lowUseBelow) : null;
  }

  private async save() {
    for (const [rowId, endedAt] of this.ended) {
      await this.repository.update(rowId, { endedAt: new Date(endedAt) });
      this.ended.delete(rowId);
    }
    for (const [id, t] of this.tracked) {
      const away = id.endsWith(":offline") || id.endsWith(":unknown");
      if (t.rowId === null && away && t.lastSeen - t.since < this.offlineHoldMs) continue;
      const fields = savedFields(t.alert);
      const saved = JSON.stringify(fields);
      if (saved === t.saved) continue;
      if (t.rowId !== null) await this.repository.update(t.rowId, fields);
      else {
        const row = this.repository.create({
          ...fields,
          key: id,
          printerId: t.alert.printerId,
          startedAt: new Date(t.since),
        });
        t.rowId = (await this.repository.save(row)).id;
      }
      t.saved = saved;
    }
  }
}
