import type { Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmSummary } from "@/entities/farm-summary.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { summaryDue } from "@/services/farm/farm-summary";
import { FarmSummaryService } from "@/services/farm/farm-summary.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

const EVENT = { morning: NotificationEvent.MorningSummary, evening: NotificationEvent.EveningSummary } as const;

/** Farm fork: tells the owner how the farm stands when the working hours start and an hour before they end. */
export class FarmSummaryTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmSummary>;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmSummaryService: FarmSummaryService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(FarmSummaryTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmSummary);
  }

  async run() {
    const now = this.now();
    const due = summaryDue(now, await this.orderForecastService.attendedHours());
    if (!due) return;
    const dueAt = new Date(due.dueAt);
    if (await this.repository.existsBy({ dueAt })) return;

    const message = await this.farmSummaryService.message(due.kind, due.dueAt, now);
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
}
