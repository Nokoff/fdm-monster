import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { type BestRound, bestRound } from "./best-round";
import { LiveStatusService } from "./live-status.service";

/** Farm fork: the best time for one round along the printers today. */
export class FarmRoundService {
  private cached: { at: number; round: Promise<BestRound | null> } | null = null;
  /** Several screens ask */
  cacheMs = 30_000;

  constructor(
    private readonly liveStatusService: LiveStatusService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly nextPrintService: NextPrintService,
    private readonly orderForecastService: OrderForecastService,
  ) {}

  async best(now = Date.now()): Promise<BestRound | null> {
    if (!this.cached || Math.abs(now - this.cached.at) >= this.cacheMs) {
      const entry = { at: now, round: this.load(now) };
      this.cached = entry;
      entry.round.catch(() => {
        if (this.cached === entry) this.cached = null;
      });
    }
    return this.cached.round;
  }

  private async load(now: number) {
    const [printers, next, orders, hours] = await Promise.all([
      this.liveStatusService.listLive(),
      this.nextPrintService.nextPrints(now),
      this.heartfeltSyncService.listOrders(false),
      this.orderForecastService.attendedHours(),
    ]);
    const sent = new Set(orders.flatMap((o) => o.units.filter((u) => !u.removed).map((u) => u.sentToPrinterId)));
    return bestRound(printers, (id) => !!next[id] || sent.has(id), hours, now);
  }
}
