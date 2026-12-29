import EventEmitter2 from "eventemitter2";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

interface WatchedPrint {
  fileName: string | null;
  progress: number | null;
  lastSeenAt: number;
  sent: boolean;
  retryAt: number;
}

/**
 * Farm fork: sends a message when a printer stays unreachable in the middle of a print. Judged as on the Live page, so
 * both agree on what offline means. Kept in memory: a printer already offline when the server starts sends nothing,
 * since nobody can tell whether it was still printing.
 */
export class OfflineWatchTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly prints = new Map<number, WatchedPrint>();
  /** Shorter outages (Wi-Fi hiccup, printer restarting after a power cut) send nothing */
  holdMs = 2 * 60_000;
  /** The same outage may have cut off the internet: try again until one channel got the message */
  retryMs = 60_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    eventEmitter2: EventEmitter2,
    private readonly liveStatusService: LiveStatusService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(OfflineWatchTask.name);
    // A print that ended and a printer switched off straight after can both fall between two checks
    for (const ended of ["printJob.completed", "printJob.cancelled", "printJob.failed"]) {
      eventEmitter2.on(ended, (e: { printerId: number }) => void this.prints.delete(e.printerId));
    }
  }

  async run() {
    const live = await this.liveStatusService.listLive();
    const now = this.now();
    const known = new Set(live.filter((p) => p.enabled).map((p) => p.printerId));
    for (const id of this.prints.keys()) if (!known.has(id)) this.prints.delete(id);

    const lost: [number, WatchedPrint][] = [];
    for (const p of live) {
      if (!p.enabled) continue;
      if (p.online) {
        if (p.state === "printing" || p.state === "paused") {
          this.prints.set(p.printerId, {
            fileName: p.fileName,
            progress: p.progress,
            lastSeenAt: now,
            sent: false,
            retryAt: 0,
          });
        } else {
          this.prints.delete(p.printerId);
        }
        continue;
      }
      const print = this.prints.get(p.printerId);
      if (print && !print.sent && now - print.lastSeenAt >= this.holdMs && now >= print.retryAt) {
        lost.push([p.printerId, print]);
      }
    }
    await Promise.all(lost.map(([id, print]) => this.send(id, print, now)));
  }

  private async send(printerId: number, print: WatchedPrint, now: number) {
    print.retryAt = now + this.retryMs;
    const minutes = Math.round((now - print.lastSeenAt) / 60_000);
    const at = print.progress === null ? "" : ` at ${Math.round(print.progress)}%`;
    try {
      const results = await this.notificationService.dispatch(NotificationEvent.PrinterOffline, printerId, {
        fileName: print.fileName ?? undefined,
        reason: `Lost contact ${minutes} min ago${at}. It may have lost power or its network connection.`,
      });
      print.sent = !results.length || results.some((r) => r.ok);
    } catch (e) {
      this.logger.error(`Offline notification for printer ${printerId} failed: ${(e as Error).message}`);
    }
  }
}
