import { Between, In, IsNull, MoreThanOrEqual, Not, type Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { HeartfeltOrder, HeartfeltOrderRisk } from "@/entities/heartfelt.entity";
import { HeartfeltOrderCheck } from "@/entities/heartfelt-order-check.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { isAttended, newOrderText } from "@/services/heartfelt/order-forecast";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

const DAY = 24 * 3600_000;

/**
 * Farm fork: says of each order that comes in whether it can make its ship-by date, and which orders it makes late.
 * Waits for the working hours and a working printer, like the message about orders at risk: before that the answer
 * would be about a farm that is switched off.
 */
export class NewOrderTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly orders: Repository<HeartfeltOrder>;
  private readonly checks: Repository<HeartfeltOrderCheck>;
  private readonly risks: Repository<HeartfeltOrderRisk>;
  /** Older orders are not news: a first sync brings in everything that is open */
  maxAgeMs = 3 * DAY;
  /** An answer this old says little about the farm now */
  staleMs = 12 * 3600_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(NewOrderTask.name);
    const source = typeormService.getDataSource();
    this.orders = source.getRepository(HeartfeltOrder);
    this.checks = source.getRepository(HeartfeltOrderCheck);
    this.risks = source.getRepository(HeartfeltOrderRisk);
  }

  async run() {
    if (!this.heartfeltSyncService.isConfigured()) return;
    const now = this.now();
    if (!isAttended(now, await this.orderForecastService.attendedHours())) return;
    await this.check(now);
    await this.notify(now);
  }

  private async check(now: number) {
    const recent = await this.orders.find({
      select: { id: true, number: true, shipBy: true, paidAt: true },
      where: { status: "paid", createdAt: MoreThanOrEqual(new Date(now - this.maxAgeMs)) },
    });
    if (!recent.length) return;
    const known = await this.checks.findBy({ orderId: In(recent.map((o) => o.id)) });
    const fresh = recent.filter((o) => !known.some((k) => k.orderId === o.id));
    if (!fresh.length) return;

    const isNews = (paidAt: string | null) => !paidAt || now - Date.parse(paidAt) <= this.maxAgeMs;
    const ids = fresh.filter((o) => o.shipBy && isNews(o.paidAt)).map((o) => o.id);
    const answer = ids.length ? await this.orderForecastService.checkNew(ids, now) : [];
    // The network or the whole farm is off: ask again later
    if (!answer) return;
    for (const o of fresh) {
      const found = answer.find((a) => a.orderId === o.id);
      await this.checks.insert({
        orderId: o.id,
        orderNumber: o.number,
        shipBy: o.shipBy,
        inTime: found?.inTime ?? null,
        text: found ? newOrderText(found, now) : null,
        checkedAt: new Date(now),
      });
      if (found) this.logger.log(newOrderText(found, now));
    }
  }

  private async notify(now: number) {
    const due = await this.checks.find({
      where: {
        text: Not(IsNull()),
        notifiedAt: IsNull(),
        checkedAt: Between(new Date(now - this.staleMs), new Date(now)),
      },
      order: { checkedAt: "ASC", orderNumber: "ASC" },
    });
    if (!due.length) return;
    const late = due.filter((c) => !c.inTime);
    const [one] = due;
    const title =
      due.length === 1
        ? `New order #${one.orderNumber} ${one.inTime ? "can make its date" : "will miss its ship-by date"}`
        : `${due.length} new orders: ${late.length ? `${late.length} will miss the ship-by date` : "all can make their date"}`;
    const results = await this.notificationService.announce(NotificationEvent.NewOrder, {
      title: `🆕 ${title}`,
      body: due.map((c) => c.text).join("\n"),
      tags: ["new"],
    });
    if (!results.some((r) => r.ok)) return;
    await this.checks.update({ orderId: In(due.map((c) => c.orderId)) }, { notifiedAt: new Date(now) });
    // Told: OrderRiskTask does not have to say the same half an hour later
    const { orders } = await this.orderForecastService.forecast();
    for (const c of late) {
      const risk = orders.find((r) => r.orderId === c.orderId && r.shipBy === c.shipBy);
      // Not urgent enough for the forecast yet: that will be news then
      if (!risk) continue;
      const key = { orderId: c.orderId, shipBy: c.shipBy! };
      if (await this.risks.existsBy(key)) await this.risks.update(key, { notifiedAt: new Date(now) });
      else {
        await this.risks.insert({
          ...key,
          orderNumber: c.orderNumber,
          cause: risk.cause,
          expectedAt: risk.expectedAt,
          detectedAt: new Date(now),
          notifiedAt: new Date(now),
        });
      }
    }
  }
}
