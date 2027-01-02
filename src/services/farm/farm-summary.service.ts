import { Between, In, LessThan, Not, type Repository } from "typeorm";
import type { LoggerService } from "@/handlers/logger";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlertService } from "@/services/farm/farm-alert.service";
import { readyUnits } from "@/services/farm/farm-alerts";
import { FarmPatternService } from "@/services/farm/farm-pattern.service";
import { type SummaryFacts, summaryMessage, tellsPatterns, unitsWithoutFile } from "@/services/farm/farm-summary";
import { nightOutlook, sentNext } from "@/services/farm/night-outlook";
import { roundLine } from "@/services/farm/best-round";
import { FarmRoundService } from "@/services/farm/farm-round.service";
import { PrinterAddressService } from "@/services/farm/printer-address.service";
import { assemblyLine } from "@/services/heartfelt/assembly";
import { swapsLine } from "@/services/heartfelt/day-plan";
import { filamentLine } from "@/services/heartfelt/filament-need";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { weekAheadLine } from "@/services/heartfelt/week-ahead";

/** Farm fork: how the farm stands, in words: for the morning and evening summary and for a call to the owner. */
export class FarmSummaryService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmSummary>;
  private readonly jobRepository: Repository<PrintJob>;
  /** After a long stop, count no further back than this */
  maxPeriodMs = 24 * 3600_000;
  /** Website orders this old are worth a warning; the farm asks for them every few minutes at most */
  staleMs = 3600_000;

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmAlertService: FarmAlertService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly orderForecastService: OrderForecastService,
    private readonly farmPatternService: FarmPatternService,
    private readonly nextPrintService: NextPrintService,
    private readonly farmRoundService: FarmRoundService,
    private readonly printerAddressService: PrinterAddressService,
  ) {
    this.logger = loggerFactory(FarmSummaryService.name);
    this.repository = typeormService.getDataSource().getRepository(FarmSummary);
    this.jobRepository = typeormService.getDataSource().getRepository(PrintJob);
  }

  /** The summary, counting prints since the last one planned before `dueAt`; null when there is nothing to tell */
  async message(kind: SummaryFacts["kind"], dueAt: number, now: number) {
    const [last] = await this.repository.find({
      // The weekly report counts its own prints
      where: { dueAt: LessThan(new Date(dueAt)), kind: Not("weekly") },
      order: { dueAt: "DESC" },
      take: 1,
    });
    const earliest = now - this.maxPeriodMs;
    const since = Math.max(last?.dueAt.getTime() ?? earliest, earliest);

    // First and on its own: on a new farm this creates the row the others read
    const status = await this.heartfeltSyncService.status();
    const [printers, alerts, orders, forecast, hours, next, ended] = await Promise.all([
      this.farmAlertService.listLive(),
      this.farmAlertService.listOpen(),
      this.heartfeltSyncService.listOrders(false),
      this.orderForecastService.forecast(),
      this.orderForecastService.attendedHours(),
      kind === "evening" ? this.nextPrintService.nextPrints(now) : {},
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
      patterns: tellsPatterns(kind, now, hours) ? await this.patterns(now) : [],
      round: kind === "morning" ? await this.round(now) : null,
      swaps: kind === "morning" ? await this.swaps(now) : null,
      assembly: await this.assembly(),
      // Enough to order filament by: once a week
      filament: tellsPatterns(kind, now, hours) ? await this.filament() : null,
      ahead: tellsPatterns(kind, now, hours) ? await this.ahead(now) : null,
      moved: await this.printerAddressService.changesSince(since),
      tonight:
        kind === "evening"
          ? nightOutlook(printers, { ...next, ...sentNext(orders, printers, hours, now) }, hours, now)
          : [],
    });
  }

  private async round(now: number) {
    try {
      const round = await this.farmRoundService.best(now);
      return round && roundLine(round, now);
    } catch (e) {
      this.logger.error(`Could not work out the best time for a round: ${(e as Error).message}`);
      return null;
    }
  }

  private async swaps(now: number) {
    try {
      return swapsLine(await this.nextPrintService.dayPlan(now));
    } catch (e) {
      this.logger.error(`Could not work out today's spool swaps: ${(e as Error).message}`);
      return null;
    }
  }

  private async assembly() {
    try {
      return assemblyLine(await this.heartfeltSyncService.assembly());
    } catch (e) {
      this.logger.error(`Could not work out what is ready for assembly: ${(e as Error).message}`);
      return null;
    }
  }

  private async filament() {
    try {
      return filamentLine(await this.nextPrintService.filamentNeed());
    } catch (e) {
      this.logger.error(`Could not work out the filament for the open orders: ${(e as Error).message}`);
      return null;
    }
  }

  private async ahead(now: number) {
    try {
      return weekAheadLine(await this.orderForecastService.weekAhead(now));
    } catch (e) {
      this.logger.error(`Could not work out the coming week: ${(e as Error).message}`);
      return null;
    }
  }

  /** The summary goes out without them rather than not at all */
  private async patterns(now: number) {
    try {
      return await this.farmPatternService.list(now);
    } catch (e) {
      this.logger.error(`Could not work out what keeps happening: ${(e as Error).message}`);
      return [];
    }
  }
}
