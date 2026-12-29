import { Between, In, LessThan, type Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { PrintJob } from "@/entities/print-job.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlertService } from "@/services/farm/farm-alert.service";
import { readyUnits } from "@/services/farm/farm-alerts";
import { type SummaryKind, summaryDue, summaryMessage, unitsWithoutFile } from "@/services/farm/farm-summary";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

const EVENT = { morning: NotificationEvent.MorningSummary, evening: NotificationEvent.EveningSummary } as const;

/** Farm fork: tells the owner how the farm stands when the working hours start and an hour before they end. */
export class FarmSummaryTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmSummary>;
  private readonly jobRepository: Repository<PrintJob>;
  /** After a long stop, count no further back than this */
  maxPeriodMs = 24 * 3600_000;
  /** Website orders this old are worth a warning; the farm asks for them every few minutes at most */
  staleMs = 3600_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmAlertService: FarmAlertService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(FarmSummaryTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmSummary);
    this.jobRepository = typeormService.getDataSource().getRepository(PrintJob);
  }

  async run() {
    const now = this.now();
    const due = summaryDue(now, await this.orderForecastService.attendedHours());
    if (!due) return;
    const dueAt = new Date(due.dueAt);
    if (await this.repository.existsBy({ dueAt })) return;

    const message = await this.message(due.kind, due.dueAt, now);
    if (!message) {
      await this.repository.insert({ kind: due.kind, dueAt, title: "", body: "", sentAt: null });
      return;
    }
    const results = await this.notificationService.announce(EVENT[due.kind], {
      ...message,
      tags: [due.kind === "morning" ? "sunrise" : "crescent_moon"],
    });
    // Nobody got it (no channel wants it, or the internet is down): try again while it is still of use
    if (!results.some((r) => r.ok)) return;
    await this.repository.insert({ kind: due.kind, dueAt, ...message, sentAt: new Date(now) });
    this.logger.log(`Sent the ${due.kind} summary`);
  }

  private async message(kind: SummaryKind, dueAt: number, now: number) {
    const [last] = await this.repository.find({
      where: { dueAt: LessThan(new Date(dueAt)) },
      order: { dueAt: "DESC" },
      take: 1,
    });
    const earliest = now - this.maxPeriodMs;
    const since = Math.max(last?.dueAt.getTime() ?? earliest, earliest);

    // First and on its own: on a new farm this creates the row the others read
    const status = await this.heartfeltSyncService.status();
    const [printers, alerts, orders, forecast, ended] = await Promise.all([
      this.farmAlertService.listLive(),
      this.farmAlertService.listOpen(),
      this.heartfeltSyncService.listOrders(false),
      this.orderForecastService.forecast(),
      this.jobRepository.find({
        select: { id: true, printerName: true, status: true },
        where: { endedAt: Between(new Date(since), new Date(now)), status: In(["COMPLETED", "FAILED", "CANCELLED"]) },
      }),
    ]);
    const lastSuccess = status.lastSuccessAt?.getTime() ?? null;
    const stale = status.configured && lastSuccess !== null && now - lastSuccess > this.staleMs;
    return summaryMessage({
      kind,
      now,
      since,
      printers,
      alerts,
      ended,
      risks: forecast.orders,
      waiting: await this.farmAlertService.countWaiting(printers),
      noFile: unitsWithoutFile(orders),
      unsliced: readyUnits(orders, printers).filter((u) => u.printFile?.kind === "project").length,
      ordersStaleSince: stale ? lastSuccess : null,
    });
  }
}
