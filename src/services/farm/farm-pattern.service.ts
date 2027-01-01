import { Between, IsNull, MoreThanOrEqual, Not, type Repository } from "typeorm";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { PrinterCache } from "@/state/printer.cache";
import { type FarmPattern, farmPatterns, PATTERN_DAYS } from "./farm-patterns";

/** Farm fork: what keeps happening on the farm, from the print jobs and the alert history. */
export class FarmPatternService {
  private readonly jobs: Repository<PrintJob>;
  private readonly alerts: Repository<FarmAlert>;
  private cached: { at: number; patterns: Promise<FarmPattern[]> } | null = null;
  /** Two weeks of history hardly change in this time, and several screens ask */
  cacheMs = 5 * 60_000;

  constructor(
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly printerCache: PrinterCache,
  ) {
    this.jobs = typeormService.getDataSource().getRepository(PrintJob);
    this.alerts = typeormService.getDataSource().getRepository(FarmAlert);
  }

  /** What costs most first */
  async list(now = Date.now()): Promise<FarmPattern[]> {
    if (!this.cached || Math.abs(now - this.cached.at) >= this.cacheMs) {
      const entry = { at: now, patterns: this.load(now) };
      this.cached = entry;
      entry.patterns.catch(() => {
        if (this.cached === entry) this.cached = null;
      });
    }
    return this.cached.patterns;
  }

  private async load(now: number) {
    // Twice as far back, to tell whether it is getting worse
    const from = new Date(now - 2 * PATTERN_DAYS * 24 * 3600_000);
    const [jobs, alerts, [oldestJob], [oldestAlert], printers, orders] = await Promise.all([
      this.jobs.find({
        select: {
          id: true,
          printerId: true,
          fileName: true,
          status: true,
          statusReason: true,
          startedAt: true,
          endedAt: true,
        },
        where: [{ endedAt: Between(from, new Date(now)) }, { startedAt: MoreThanOrEqual(from) }],
      }),
      this.alerts.findBy({ startedAt: Between(from, new Date(now)) }),
      this.jobs.find({
        select: { id: true, endedAt: true },
        where: { endedAt: Not(IsNull()) },
        order: { endedAt: "ASC" },
        take: 1,
      }),
      this.alerts.find({ select: { id: true, startedAt: true }, order: { startedAt: "ASC" }, take: 1 }),
      this.printerCache.listCachedPrinters(true),
      this.heartfeltSyncService.listOrders(),
    ]);
    return farmPatterns({
      now,
      jobs,
      alerts,
      printers: printers.map((p) => ({ id: p.id, name: p.name })),
      orders,
      jobsSince: oldestJob?.endedAt?.getTime() ?? null,
      alertsSince: oldestAlert?.startedAt.getTime() ?? null,
    });
  }
}
