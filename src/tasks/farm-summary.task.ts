import type { Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { FarmAiService } from "@/services/farm-ai/farm-ai.service";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { summaryDue, type SummaryKind } from "@/services/farm/farm-summary";
import { FarmSummaryService } from "@/services/farm/farm-summary.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

const EVENT = { morning: NotificationEvent.MorningSummary, evening: NotificationEvent.EveningSummary } as const;

/** Farm fork: tells the owner how the farm stands when the working hours start and an hour before they end. */
export class FarmSummaryTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmSummary>;
  /** Kept while a summary is sent again, so Claude is asked (and paid) once for each */
  private advice: { dueAt: number; at: number; text: string | null } | null = null;
  /** Older advice may be about a bed that is long clear */
  private readonly adviceMaxAgeMs = 30 * 60_000;
  /** Waiting for advice can take longer than the minute between two runs */
  private running = false;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmSummaryService: FarmSummaryService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
    private readonly farmAiService: FarmAiService,
  ) {
    this.logger = loggerFactory(FarmSummaryTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmSummary);
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      await this.sendIfDue();
    } finally {
      this.running = false;
    }
  }

  private async sendIfDue() {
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
    // Nobody to tell, so no reason to pay for advice. Tried again while it is still of use.
    if (!(await this.notificationService.isWanted(EVENT[due.kind]))) return;
    const advice = await this.adviceFor(due.kind, due.dueAt, now);
    if (advice) message.body = [message.body, advice].filter(Boolean).join("\n\n");
    const results = await this.notificationService.announce(EVENT[due.kind], {
      ...message,
      tags: [due.kind === "morning" ? "sunrise" : "crescent_moon"],
    });
    // Nobody got it (the internet is down, for example): try again while it is still of use
    if (!results.some((r) => r.ok)) return;
    await this.repository.insert({ kind: due.kind, dueAt, ...message, sentAt: new Date(now) });
    this.logger.log(`Sent the ${due.kind} summary`);
  }

  private async adviceFor(kind: SummaryKind, dueAt: number, now: number) {
    if (this.advice?.dueAt !== dueAt) this.advice = { dueAt, at: now, text: await this.farmAiService.advice(kind) };
    return now - this.advice.at <= this.adviceMaxAgeMs ? this.advice.text : null;
  }
}
