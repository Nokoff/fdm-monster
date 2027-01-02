import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { type LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";
import { NotificationService } from "@/services/notifications/notification.service";

/** Printers name the layer they are working on: on the third, two are down */
const LOOK_AT_LAYER = 3;
/** First seen this early, for example after a restart of the server, a print still gets its message */
const STILL_EARLY_LAYER = 6;
/** For a file that does not tell the printer its layers: time spent printing, without heating and levelling */
const WITHOUT_LAYERS_SECONDS = 15 * 60;
const WITHOUT_LAYERS_LATEST_SECONDS = 25 * 60;

interface WatchedPrint {
  fileName: string | null;
  /** Seen before the third layer, so a later layer belongs to this print and is not left over from the last one */
  seenStart: boolean;
  /** The printer names this print's layers: without one for a moment, it is not back at the start */
  hasLayers: boolean;
  dueAt: number | null;
  done: boolean;
  retryAt: number;
}

/**
 * Farm fork: most prints that fail go wrong in the first layers. Once two are down, this sends a camera picture, so
 * someone can look and stop the print while little is lost. Once per print. Kept in memory: a print that is further
 * along when the server starts sends nothing.
 */
export class FirstLayersTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly prints = new Map<number, WatchedPrint>();
  /** No channel could be reached: try again, but an old picture of the first layers is no use */
  retryMs = 60_000;
  giveUpMs = 10 * 60_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly liveStatusService: LiveStatusService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(FirstLayersTask.name);
  }

  async run() {
    const live = await this.liveStatusService.listLive();
    const now = this.now();
    const present = new Set(live.filter((p) => p.enabled).map((p) => p.printerId));
    for (const id of this.prints.keys()) if (!present.has(id)) this.prints.delete(id);
    await Promise.all(live.filter((p) => p.enabled).map((p) => this.check(p, now)));
  }

  private async check(p: LivePrinterDto, now: number) {
    // Out of reach or paused, it is still the same print
    if (!p.online || p.state === "paused") return;
    if (p.state !== "printing") {
      this.prints.delete(p.printerId);
      return;
    }
    let print = this.prints.get(p.printerId);
    if (p.layer === null && print?.hasLayers && print.fileName === p.fileName) return;
    const early = p.layer === null ? (p.elapsedSeconds ?? 0) < WITHOUT_LAYERS_SECONDS : p.layer < LOOK_AT_LAYER;
    // Back at the start: the next print began between two checks
    if (!print || print.fileName !== p.fileName || (early && print.dueAt !== null)) {
      print = { fileName: p.fileName, seenStart: false, hasLayers: false, dueAt: null, done: false, retryAt: 0 };
      this.prints.set(p.printerId, print);
    }
    print.hasLayers ||= p.layer !== null;
    if (early) {
      print.seenStart = true;
      return;
    }
    if (print.done || now < print.retryAt) return;
    if (print.dueAt === null) {
      const justStarted =
        p.layer === null ? (p.elapsedSeconds ?? 0) <= WITHOUT_LAYERS_LATEST_SECONDS : p.layer <= STILL_EARLY_LAYER;
      // Left over from the last print, or too far along: the start of the next one is seen later
      if (!print.seenStart && !justStarted) return;
      print.dueAt = now;
    }
    print.retryAt = now + this.retryMs;
    try {
      const results = await this.notificationService.dispatch(NotificationEvent.FirstLayers, p.printerId, {
        fileName: p.fileName ?? undefined,
        layer: p.layer ?? undefined,
        totalLayers: p.totalLayers ?? undefined,
      });
      print.done = !results.length || results.some((r) => r.ok);
    } catch (e) {
      this.logger.error(`First layers of printer ${p.printerId} not sent: ${(e as Error).message}`);
    }
    if (now - print.dueAt >= this.giveUpMs) print.done = true;
  }
}
