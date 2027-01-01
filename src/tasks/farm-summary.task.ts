import type { Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { FarmAiService } from "@/services/farm-ai/farm-ai.service";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { summaryDue, type SummaryKind } from "@/services/farm/farm-summary";
import { FarmSummaryService } from "@/services/farm/farm-summary.service";
import { FarmRoundService } from "@/services/farm/farm-round.service";
import { roundIsNow, roundLine } from "@/services/farm/best-round";
import { weeklyDue, weeklyMessage } from "@/services/farm/weekly-report";
import { WeeklyReportService } from "@/services/farm/weekly-report.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

const EVENT = { morning: NotificationEvent.MorningSummary, evening: NotificationEvent.EveningSummary } as const;

/**
 * Farm fork: tells the owner how the farm stands when the working hours start and an hour before they end, how last
 * week went on Monday, and when it is the best time for a round along the printers.
 */
export class FarmSummaryTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmSummary>;
  /** Kept while a summary is sent again, so Claude is asked (and paid) once for each */
  private advice: { dueAt: number; at: number; text: string | null } | null = null;
  /** Older advice may be about a bed that is long clear */
  private readonly adviceMaxAgeMs = 30 * 60_000;
  /** A round nobody walked stays the best time for one: do not keep saying so */
  roundCooldownMs = 4 * 3600_000;
  private roundSentAt = -Infinity;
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
    private readonly weeklyReportService: WeeklyReportService,
    private readonly farmRoundService: FarmRoundService,
  ) {
    this.logger = loggerFactory(FarmSummaryTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmSummary);
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      await this.sendIfDue();
      await this.sendWeekly();
      await this.sendRound();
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

  private async sendWeekly() {
    const now = this.now();
    const due = weeklyDue(now, await this.orderForecastService.attendedHours());
    if (due === null) return;
    const dueAt = new Date(due);
    if (await this.repository.existsBy({ dueAt })) return;
    if (!(await this.notificationService.isWanted(NotificationEvent.WeeklyReport))) return;
    const message = weeklyMessage(...(await this.weeklyReportService.weeks(1, now)));
    if (message) {
      const results = await this.notificationService.announce(NotificationEvent.WeeklyReport, {
        ...message,
        tags: ["bar_chart"],
      });
      // Tried again all Monday
      if (!results.some((r) => r.ok)) return;
      this.logger.log("Sent the weekly report");
    }
    await this.repository.insert({
      kind: "weekly",
      dueAt,
      title: message?.title ?? "",
      body: message?.body ?? "",
      sentAt: message ? new Date(now) : null,
    });
  }

  private async sendRound() {
    const now = this.now();
    if (now - this.roundSentAt < this.roundCooldownMs) return;
    if (!(await this.notificationService.isWanted(NotificationEvent.BestRound))) return;
    const round = await this.farmRoundService.best(now);
    if (!round || !roundIsNow(round, now)) return;
    const results = await this.notificationService.announce(NotificationEvent.BestRound, {
      title: `🚶 Good time for a round: ${round.printers.length} printers`,
      body: `${roundLine(round, now)}.`,
      tags: ["walking"],
    });
    if (results.some((r) => r.ok)) this.roundSentAt = now;
  }

  private async adviceFor(kind: SummaryKind, dueAt: number, now: number) {
    if (this.advice?.dueAt !== dueAt) this.advice = { dueAt, at: now, text: await this.farmAiService.advice(kind) };
    return now - this.advice.at <= this.adviceMaxAgeMs ? this.advice.text : null;
  }
}
