import { IsNull, type Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { HeartfeltOrderRisk } from "@/entities/heartfelt.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { isAttended, type OrderRisk, riskLine } from "@/services/heartfelt/order-forecast";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

/** More orders than this are counted, so the message stays readable on a phone */
const MAX_LINES = 8;

/**
 * Farm fork: records the orders that will miss their ship-by date and sends one message about the new ones. Each order
 * is reported once per ship-by date. Runs only in the hours someone is there: at night nobody can act on it, and
 * printers switched off until the morning would make every order look late.
 */
export class OrderRiskTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<HeartfeltOrderRisk>;
  /** Order and ship-by date -> since when the forecast has it late, for risks not recorded yet */
  private readonly pending = new Map<string, number>();
  /** A printer that drops out for a while moves every date: a risk has to last this long to count */
  holdMs = 30 * 60_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(OrderRiskTask.name);
    this.repository = typeormService.getDataSource().getRepository(HeartfeltOrderRisk);
  }

  async run() {
    if (!this.heartfeltSyncService.isConfigured()) return;
    const now = this.now();
    if (!isAttended(now, await this.orderForecastService.attendedHours())) {
      this.pending.clear();
      return;
    }
    const { workingPrinters, orders } = await this.orderForecastService.forecast();
    // The network or the whole farm is off: that says nothing about the orders
    if (!workingPrinters) {
      this.pending.clear();
      return;
    }

    const key = (r: { orderId: string; shipBy: string }) => `${r.orderId}|${r.shipBy}`;
    const risks = new Map(orders.map((r) => [key(r), r]));
    for (const k of this.pending.keys()) if (!risks.has(k)) this.pending.delete(k);

    const open = await this.repository.findBy({ clearedAt: IsNull() });
    for (const row of open) {
      const risk = risks.get(key(row));
      if (!risk) await this.repository.update(row.id, { clearedAt: new Date(now) });
      else if (risk.cause !== row.cause || risk.expectedAt !== row.expectedAt) {
        await this.repository.update(row.id, { cause: risk.cause, expectedAt: risk.expectedAt });
      }
    }

    const recorded = new Set(open.map(key));
    for (const [k, risk] of risks) {
      if (recorded.has(k)) continue;
      const since = this.pending.get(k) ?? now;
      this.pending.set(k, since);
      if (now - since < this.holdMs) continue;
      await this.record(risk, now);
      this.pending.delete(k);
    }
    await this.notify(risks, key, now);
  }

  private async record(risk: OrderRisk, now: number) {
    const { orderId, orderNumber, shipBy, cause, expectedAt } = risk;
    const earlier = await this.repository.findOneBy({ orderId, shipBy });
    // At risk again: the same issue, already reported if it was before
    if (earlier) await this.repository.update(earlier.id, { cause, expectedAt, clearedAt: null });
    else await this.repository.insert({ orderId, orderNumber, shipBy, cause, expectedAt, detectedAt: new Date(now) });
  }

  private async notify(
    risks: Map<string, OrderRisk>,
    key: (r: { orderId: string; shipBy: string }) => string,
    now: number,
  ) {
    const rows = await this.repository.findBy({ clearedAt: IsNull(), notifiedAt: IsNull() });
    const due = new Set(rows.map(key));
    const fresh = [...risks.values()].filter((r) => due.has(key(r)));
    if (!fresh.length) return;
    const lines = fresh.slice(0, MAX_LINES).map(riskLine);
    if (fresh.length > MAX_LINES) lines.push(`And ${fresh.length - MAX_LINES} more, on the Live page.`);
    const results = await this.notificationService.announce(NotificationEvent.OrdersAtRisk, {
      title:
        fresh.length === 1
          ? "⏰ An order will miss its ship-by date"
          : `⏰ ${fresh.length} orders will miss their ship-by date`,
      body: lines.join("\n"),
      tags: ["alarm_clock", "warning"],
    });
    // Nobody got it (no channel wants it yet, or the internet is down): it stays due
    if (!results.some((r) => r.ok)) return;
    for (const row of rows)
      if (risks.has(key(row))) await this.repository.update(row.id, { notifiedAt: new Date(now) });
    this.logger.log(`Reported ${fresh.length} order(s) at risk of missing their ship-by date`);
  }
}
