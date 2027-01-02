import { Between, IsNull, MoreThanOrEqual, Not, type Repository } from "typeorm";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmRepair } from "@/entities/farm-repair.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { PrinterCache } from "@/state/printer.cache";
import { type FarmPattern, farmPatterns, PATTERN_DAYS, type PatternFacts, sincePattern } from "./farm-patterns";
import type { SinceRepair } from "./farm-repairs";

const DAY = 24 * 3600_000;
/** Older repairs are judged by this much history at most */
const MAX_DAYS = 90;

/** Farm fork: what keeps happening on the farm, from the print jobs and the alert history. */
export class FarmPatternService {
  private readonly jobs: Repository<PrintJob>;
  private readonly alerts: Repository<FarmAlert>;
  private readonly repairs: Repository<FarmRepair>;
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
    this.repairs = typeormService.getDataSource().getRepository(FarmRepair);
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

  /** Something was repaired: the next answer goes by that */
  forget() {
    this.cached = null;
  }

  /** What happened since each repair of the problem it was for, by repair id. Repairs without a problem are left out. */
  async sinceRepairs(repairs: FarmRepair[], now = Date.now()): Promise<Map<number, SinceRepair>> {
    const linked = repairs.filter((r) => r.patternId);
    if (!linked.length) return new Map();
    const oldest = Math.min(...linked.map((r) => r.doneAt.getTime()));
    const facts = await this.facts(now, Math.max(oldest - DAY, now - MAX_DAYS * DAY));
    return new Map(
      linked.flatMap((r) => {
        const since = sincePattern(facts, r.patternId!, r.doneAt.getTime());
        return since ? [[r.id, since] as const] : [];
      }),
    );
  }

  private async load(now: number): Promise<FarmPattern[]> {
    // Twice as far back, to tell whether it is getting worse
    const from = now - 2 * PATTERN_DAYS * DAY;
    const facts = await this.facts(now, from);
    const patterns = farmPatterns(facts);
    if (!patterns.length) return patterns;
    const repairs = await this.repairs.find({
      where: { doneAt: MoreThanOrEqual(new Date(from)), patternId: Not(IsNull()) },
      order: { doneAt: "ASC" },
    });
    const last = new Map(repairs.map((r) => [r.patternId, r]));
    return patterns.flatMap((p) => {
      const repair = last.get(p.id);
      if (!repair) return [p];
      const times = sincePattern(facts, p.id, repair.doneAt.getTime())?.times ?? 0;
      // Repaired: what happened before does not count any more
      if (!times) return [];
      const day = repair.doneAt.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      const detail = `${p.detail}. ${times === 1 ? "Once" : `${times} times`} since the repair on ${day}`;
      return [{ ...p, detail, repair: { doneAt: repair.doneAt.toISOString(), times } }];
    });
  }

  private async facts(now: number, since: number): Promise<PatternFacts> {
    const from = new Date(since);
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
    return {
      now,
      jobs,
      alerts,
      printers: printers.map((p) => ({ id: p.id, name: p.name })),
      orders,
      jobsSince: oldestJob?.endedAt?.getTime() ?? null,
      alertsSince: oldestAlert?.startedAt.getTime() ?? null,
    };
  }
}
