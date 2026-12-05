import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { LiveStatusService } from "@/services/farm/live-status.service";

/**
 * Farm fork: every run follows what the printers are printing (to tick off website units), and every
 * HEARTFELT_POLL_SECONDS (default 60) pulls new and changed website orders.
 */
export class HeartfeltSyncTask implements TaskService {
  private readonly logger: LoggerService;
  private lastPoll = 0;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly liveStatusService: LiveStatusService,
  ) {
    this.logger = loggerFactory(HeartfeltSyncTask.name);
  }

  private pollIntervalMs() {
    const s = Number(process.env.HEARTFELT_POLL_SECONDS);
    return (Number.isFinite(s) && s >= 15 ? s : 60) * 1000;
  }

  async run() {
    if (!this.heartfeltSyncService.isConfigured()) return;
    if (Date.now() - this.lastPoll >= this.pollIntervalMs()) {
      this.lastPoll = Date.now();
      await this.heartfeltSyncService.poll();
    }
    try {
      const live = await this.liveStatusService.listLive();
      await this.heartfeltSyncService.trackPrints(
        live.map((p) => ({ printerId: p.printerId, state: p.state, fileName: p.fileName })),
      );
    } catch (e) {
      this.logger.warn(`Print tracking failed: ${(e as Error).message}`);
    }
  }
}
