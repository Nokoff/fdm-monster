import EventEmitter2 from "eventemitter2";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { clock } from "@/services/farm/farm-alerts";
import { type LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

interface WatchedPrint {
  fileName: string | null;
  progress: number | null;
  lastSeenAt: number;
  sent: boolean;
  retryAt: number;
  /** Someone got the message: they want to know when it is back */
  told: boolean;
  /** Reachable again since */
  backAt: number | null;
}

/** What the printer does now that it is back, and whether anyone has to go there */
export function backMessage(
  p: Pick<LivePrinterDto, "name" | "state" | "progress" | "remainingSeconds">,
  awayMs: number,
  now: number,
): { title: string; body: string; quiet?: boolean; offer?: "resume" | "bed" } {
  const away = `It was out of reach for about ${Math.max(1, Math.round(awayMs / 60_000))} min.`;
  const back = `📶 ${p.name} is back`;
  switch (p.state) {
    case "printing": {
      const at = p.progress === null ? "" : ` at ${Math.round(p.progress)}%`;
      const done = p.remainingSeconds === null ? "" : `, done about ${clock(now + p.remainingSeconds * 1000, now)}`;
      return {
        title: `${back} and still printing`,
        body: `Now${at || " printing"}${done}. ${away}\nNothing to do.`,
        quiet: true,
      };
    }
    case "paused":
      return { title: `${back}, but its print is paused`, body: away, offer: "resume" };
    case "complete":
      return { title: `${back}: the print finished`, body: `${away}\nClear the bed.`, quiet: true, offer: "bed" };
    case "cancelled":
      return { title: `${back}, but its print was cancelled`, body: away, offer: "bed" };
    case "error":
      return { title: `${back}, with an error`, body: `${away}\nLook at the printer.` };
    default:
      return {
        title: `${back}, but no longer printing`,
        body: `${away} It may have lost power.\nLook at the printer and its print.`,
      };
  }
}

/**
 * Farm fork: sends a message when a printer stays unreachable in the middle of a print. Judged as on the Live page, so
 * both agree on what offline means. Once it is back, another message says whether its print still runs, so nobody walks
 * over for nothing. Kept in memory: a printer already offline when the server starts sends nothing,
 * since nobody can tell whether it was still printing.
 */
export class OfflineWatchTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly prints = new Map<number, WatchedPrint>();
  /** Shorter outages (Wi-Fi hiccup, printer restarting after a power cut) send nothing */
  holdMs = 2 * 60_000;
  /** The same outage may have cut off the internet: try again until one channel got the message */
  retryMs = 60_000;
  /** A printer that just came back does not know at once what it is doing, and may drop off again */
  backHoldMs = 30_000;
  /** After this long without a channel that takes it, being back is no news */
  backGiveUpMs = 10 * 60_000;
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
      eventEmitter2.on(ended, (e: { printerId: number }) => {
        // Someone was told that it is offline: how the print ended is in the message that it is back
        if (!this.prints.get(e.printerId)?.told) this.prints.delete(e.printerId);
      });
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
      const known = this.prints.get(p.printerId);
      if (p.online) {
        if (known?.told) {
          known.backAt ??= now;
          if (now - known.backAt < this.backHoldMs) continue;
          const told = await this.sendBack(p, known.backAt - known.lastSeenAt, now);
          if (!told && now - known.backAt < this.backGiveUpMs) continue;
        }
        if (p.state === "printing" || p.state === "paused") {
          this.prints.set(p.printerId, {
            fileName: p.fileName,
            progress: p.progress,
            lastSeenAt: now,
            sent: false,
            retryAt: 0,
            told: false,
            backAt: null,
          });
        } else {
          this.prints.delete(p.printerId);
        }
        continue;
      }
      const print = known;
      if (print) print.backAt = null;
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
      print.told = results.some((r) => r.ok);
      print.sent = !results.length || print.told;
    } catch (e) {
      this.logger.error(`Offline notification for printer ${printerId} failed: ${(e as Error).message}`);
    }
  }

  /** True when it is done: someone got it, or no channel wants it */
  private async sendBack(p: LivePrinterDto, awayMs: number, now: number): Promise<boolean> {
    try {
      const results = await this.notificationService.dispatchBack(p.printerId, backMessage(p, awayMs, now));
      return !results.length || results.some((r) => r.ok);
    } catch (e) {
      this.logger.error(`Notification that printer ${p.printerId} is back failed: ${(e as Error).message}`);
      return false;
    }
  }
}
