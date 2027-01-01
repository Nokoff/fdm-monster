import type { Repository } from "typeorm";
import { FarmTime } from "@/entities/farm-time.entity";
import { HeartfeltSyncService, PRINTED_STAGES } from "@/services/heartfelt/heartfelt-sync.service";
import { isAttended } from "@/services/heartfelt/attended-hours";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { PrintQueueService } from "@/services/print-queue.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { dayKey, isFree, type TimeCause, timeCause, type TimeContext } from "./farm-time";
import type { LivePrinterDto } from "./live-status.service";

/** The printers are looked at every 15 s. A longer gap (the server was off) was not watched, so it does not count. */
const MAX_STEP_MS = 60_000;

/** Farm fork: adds up what each printer's time goes to, per day. */
export class FarmTimeService {
  private readonly repository: Repository<FarmTime>;
  private lastAt: number | null = null;
  /** Milliseconds not saved yet */
  private readonly pending = new Map<string, Omit<FarmTime, "id" | "seconds"> & { ms: number }>();
  private savedAt = 0;
  saveEveryMs = 60_000;
  private work: { at: number; idle: (printerId: number) => TimeContext["idle"] } | null = null;
  /** Working out the next prints takes a while, and they change slowly */
  workCacheMs = 60_000;

  constructor(
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly nextPrintService: NextPrintService,
    private readonly orderForecastService: OrderForecastService,
    private readonly printQueueService: PrintQueueService,
  ) {
    this.repository = typeormService.getDataSource().getRepository(FarmTime);
  }

  /** The time since the last look goes to what each printer does now */
  async record(printers: LivePrinterDto[], stalled: Set<number>, now: number) {
    const step = this.lastAt === null ? 0 : Math.min(Math.max(now - this.lastAt, 0), MAX_STEP_MS);
    this.lastAt = now;
    if (!step) return;
    const attended = isAttended(now, await this.orderForecastService.attendedHours());
    const free = attended && printers.some((p) => p.enabled && p.online && p.state !== "printing" && isFree(p));
    const idle = free ? await this.idleReasons(now) : () => "no_work" as const;
    const day = dayKey(now);
    for (const p of printers) {
      const cause = timeCause(p, { attended, stalled: stalled.has(p.printerId), idle: idle(p.printerId) });
      if (cause) this.add(day, p, cause, step);
    }
    if (now - this.savedAt >= this.saveEveryMs) await this.save(now);
  }

  private add(day: string, p: LivePrinterDto, cause: TimeCause, ms: number) {
    const key = `${day}|${p.printerId}|${cause}`;
    const row = this.pending.get(key) ?? { day, printerId: p.printerId, printerName: p.name, cause, ms: 0 };
    row.ms += ms;
    this.pending.set(key, row);
  }

  private async save(now: number) {
    this.savedAt = now;
    for (const [key, row] of [...this.pending]) {
      const seconds = Math.floor(row.ms / 1000);
      if (!seconds) continue;
      await this.repository.query(
        `INSERT INTO "farm_time" ("day", "printerId", "printerName", "cause", "seconds") VALUES (?, ?, ?, ?, ?)
         ON CONFLICT ("day", "printerId", "cause")
         DO UPDATE SET "seconds" = "seconds" + excluded."seconds", "printerName" = excluded."printerName"`,
        [row.day, row.printerId, row.printerName, row.cause, seconds],
      );
      row.ms -= seconds * 1000;
      if (!row.ms) this.pending.delete(key);
    }
  }

  private async idleReasons(now: number) {
    if (this.work && Math.abs(now - this.work.at) < this.workCacheMs) return this.work.idle;
    const [next, orders, [, queued]] = await Promise.all([
      this.nextPrintService.nextPrints(now),
      this.heartfeltSyncService.listOrders(false),
      this.printQueueService.getGlobalQueuePaged(1, 1),
    ]);
    const units = orders.flatMap((o) => o.units).filter((u) => !u.removed);
    const sent = new Set(units.map((u) => u.sentToPrinterId));
    const notReady = units.some(
      (u) =>
        !u.printStatus &&
        !PRINTED_STAGES.includes(u.stage) &&
        u.stage !== "printing" &&
        !(u.stage === "ready_for_print" && u.fileState === "ready"),
    );
    const idle = (id: number) => {
      if (next[id] || sent.has(id) || queued) return "not_started" as const;
      return notReady ? ("no_file" as const) : ("no_work" as const);
    };
    this.work = { at: now, idle };
    return idle;
  }
}
