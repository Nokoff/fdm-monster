import { Like, MoreThan, type Repository } from "typeorm";
import type { LoggerService } from "@/handlers/logger";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { HeartfeltUnit } from "@/entities/heartfelt.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { namedPart, parseFileName } from "@/services/heartfelt/unit-reference.util";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { type FinishedPrint, LEARN_DAYS, learnTimes, type LearnedTimes, NOTHING_LEARNED } from "./print-times";

/** Enough to have the latest prints of every model among them */
const MAX_JOBS = 400;
/** A unit is marked printed within a poll or two of its print's end */
const SAME_END_MS = 10 * 60_000;

/** Farm fork: what the farm learned from its finished prints about how long a print takes. */
export class PrintTimeService {
  private readonly logger: LoggerService;
  private readonly jobs: Repository<PrintJob>;
  private readonly alerts: Repository<FarmAlert>;
  private readonly units: Repository<HeartfeltUnit>;
  private readonly farmStates: Repository<PrinterFarmState>;
  private cached: { at: number; times: Promise<LearnedTimes> } | null = null;
  /** One more finished print hardly changes it, and it is asked for on every refresh of Live */
  cacheMs = 10 * 60_000;

  constructor(loggerFactory: ILoggerFactory, typeormService: TypeormService) {
    this.logger = loggerFactory(PrintTimeService.name);
    const source = typeormService.getDataSource();
    this.jobs = source.getRepository(PrintJob);
    this.alerts = source.getRepository(FarmAlert);
    this.units = source.getRepository(HeartfeltUnit);
    this.farmStates = source.getRepository(PrinterFarmState);
  }

  /** Never throws: without it the slicer's times still hold */
  async learned(): Promise<LearnedTimes> {
    const now = Date.now();
    if (!this.cached || now - this.cached.at >= this.cacheMs) {
      const times = this.load(now).catch((e) => {
        this.logger.error(`Could not learn from the finished prints: ${(e as Error).message}`);
        return NOTHING_LEARNED;
      });
      this.cached = { at: now, times };
    }
    return this.cached.times;
  }

  private async load(now: number): Promise<LearnedTimes> {
    const from = new Date(now - LEARN_DAYS * 24 * 3600_000);
    const [jobs, pauses, units, states] = await Promise.all([
      this.jobs.find({
        select: {
          id: true,
          printerId: true,
          fileName: true,
          statusReason: true,
          startedAt: true,
          endedAt: true,
          analysisState: true,
          metadata: true as never,
        },
        where: { status: "COMPLETED", endedAt: MoreThan(from) },
        order: { endedAt: "DESC" },
        take: MAX_JOBS,
      }),
      this.alerts.findBy([
        { key: Like("%:paused"), startedAt: MoreThan(from) },
        { key: Like("%:pause-%"), startedAt: MoreThan(from) },
        { key: Like("%:error:%"), startedAt: MoreThan(from) },
        { key: Like("%:stalled"), startedAt: MoreThan(from) },
      ]),
      this.units.find({
        select: { ref: true, printerId: true, printedAt: true },
        where: { printStatus: "printed", printedAt: MoreThan(from) },
      }),
      this.farmStates.find(),
    ]);
    const model = new Map(states.map((s) => [s.printerId, s.printerModel]));
    return learnTimes(
      jobs
        // Marked by hand: it ended at some time before that
        .filter((j) => j.startedAt && j.endedAt && !/^Manually marked/i.test(j.statusReason ?? ""))
        .map((j): FinishedPrint => {
          const startedAt = j.startedAt!.getTime();
          const endedAt = j.endedAt!.getTime();
          const sliced = Number(j.metadata?.gcodePrintTimeSeconds);
          const { refs, legacy } = parseFileName(j.fileName);
          const named = !!refs.length || !!legacy?.labelSeq;
          return {
            model: (j.printerId && model.get(j.printerId)) || null,
            startedAt,
            endedAt,
            pauses: pauses
              .filter((a) => a.printerId === j.printerId)
              .map((a) => [a.startedAt.getTime(), a.endedAt?.getTime() ?? now]),
            // Without the file the printer's own time left was noted, at whatever point that was
            slicedSeconds: j.analysisState === "ANALYZED" && sliced > 0 ? sliced : null,
            // A Bambu printer can report the plate's name only: then it goes by the unit that was done at that time
            figurine:
              named ||
              (namedPart(j.fileName) !== "base" &&
                units.some(
                  (u) => u.printerId === j.printerId && Math.abs(u.printedAt!.getTime() - endedAt) < SAME_END_MS,
                )),
          };
        }),
    );
  }
}
