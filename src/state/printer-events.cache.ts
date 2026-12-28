import { KeyDiffCache } from "@/utils/cache/key-diff.cache";
import { printerEvents, PrintersDeletedEvent } from "@/constants/event.constants";
import EventEmitter2 from "eventemitter2";
import { WsMessage, messages, type OctoPrintEventDto } from "@/services/octoprint/dto/octoprint-event.dto";
import { MR_WsMessage, type MoonrakerEventDto } from "@/services/moonraker/constants/moonraker-event.dto";
import type { PrinterObjectsQueryDto } from "@/services/moonraker/dto/objects/printer-objects-query.dto";
import { SubscriptionType } from "@/services/moonraker/moonraker-websocket.adapter";
import { octoPrintEvent } from "@/services/octoprint/octoprint-websocket.adapter";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";
import { prusaLinkEvent } from "@/services/prusa-link/constants/prusalink.constants";
import type { PrusaLinkEventDto } from "@/services/prusa-link/constants/prusalink-event.dto";
import { bambuEvent, type BambuEventDto } from "@/services/bambu/bambu-mqtt.adapter";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { LoggerService } from "@/handlers/logger";
import { PrintJobService } from "@/services/orm/print-job.service";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterThumbnailCache } from "@/state/printer-thumbnail.cache";
import { describeBambuError, isBambuCancel, klipperDownMessage } from "@/services/farm/live-status.mapper";
import type { CurrentMessageDto } from "@/services/octoprint/dto/websocket/current-message.dto";

export type WsMessageWithoutEventAndPlugin = Exclude<WsMessage, "event" | "plugin">;
export type PrinterEventsCacheDto = Record<WsMessageWithoutEventAndPlugin, any>;

export const printerStateChanged = "printerState.changed";

/** The printer went from one state to another, e.g. printing to paused */
export interface PrinterStateChangedEvent {
  printerId: number;
  state: string;
  previous?: string;
  fileName?: string;
  /** Why, in the printer's own words */
  reason?: string;
}

const baseName = (path?: string | null) => (path ?? "").split("/").pop() ?? "";

export type PrinterEventLogEntry = {
  id: string;
  timestamp: number;
  type: "paused" | "resumed" | "started" | "completed" | "error" | "stopped" | "status";
  title: string;
  detail?: string;
};

export class PrinterEventsCache extends KeyDiffCache<PrinterEventsCacheDto> {
  private readonly logger: LoggerService;
  private readonly eventLogs = new Map<number, PrinterEventLogEntry[]>();
  private readonly lastObservedStates = new Map<number, string>();
  /** Printers whose connection is lost, so each loss and return is logged once however often it retries */
  private readonly lostConnections = new Set<number>();
  /** Last Klipper print_stats.state and progress per printer, so job tracking acts on transitions only */
  private readonly klipperPrintStates = new Map<number, string>();
  private readonly klipperProgress = new Map<number, number>();
  private readonly klipperFiles = new Map<number, string>();
  private readonly createdAt = Date.now();
  private static readonly EVENT_LOG_LIMIT = 200;

  constructor(
    private readonly eventEmitter2: EventEmitter2,
    loggerFactory: ILoggerFactory,
    private readonly printJobService: PrintJobService,
    private readonly printerCache: PrinterCache,
    private readonly printerThumbnailCache: PrinterThumbnailCache,
  ) {
    super();

    this.logger = loggerFactory(PrinterEventsCache.name);
    this.subscribeToEvents();
  }

  async deletePrinterSocketEvents(id: number) {
    await this.deleteKeyValue(id, true);
  }

  async getPrinterSocketEvents(id: number) {
    return this.keyValueStore.get(id);
  }

  getPrinterEventLog(id: number) {
    return [...(this.eventLogs.get(id) ?? [])].reverse();
  }

  async getOrCreateEvents(printerId: number) {
    let ref = await this.getValue(printerId);
    if (!ref) {
      ref = {
        connected: null,
        reauthRequired: null,
        // slicingProgress: null,
        notify_status_update: null,
        current: null,
        history: null,
        // timelapse: null,
        // event: {},
        // plugin: {},
        API_STATE_UPDATED: null,
        WS_CLOSED: null,
        WS_ERROR: null,
        WS_OPENED: null,
        WS_STATE_UPDATED: null,
      };
      await this.setKeyValue(printerId, ref);
    }
    return ref;
  }

  async setEvent(printerId: number, label: WsMessageWithoutEventAndPlugin, payload: any) {
    const ref = await this.getOrCreateEvents(printerId);
    ref[label] = {
      payload,
      receivedAt: Date.now(),
    };
    await this.setKeyValue(printerId, ref);
    this.recordImportantTransition(printerId, payload);
  }

  private recordConnection(printerId: number, connected: boolean, detail?: unknown) {
    if (connected) {
      if (this.lostConnections.delete(printerId)) this.addLog(printerId, "status", "Printer connection restored");
    } else if (!this.lostConnections.has(printerId)) {
      this.lostConnections.add(printerId);
      this.addLog(printerId, "error", "Printer connection lost", typeof detail === "string" ? detail : undefined);
    }
  }

  async setEventPartial(
    printerId: number,
    label: WsMessageWithoutEventAndPlugin,
    payload: any,
    keysToUpdate: string[],
  ) {
    const ref = await this.getOrCreateEvents(printerId);
    if (!ref[label]) {
      ref[label] = {
        payload: {},
        receivedAt: Date.now(),
      };
    }

    for (const key of keysToUpdate) {
      ref[label].payload[key] = payload[key];
    }

    ref[label].receivedAt = Date.now();
    await this.setKeyValue(printerId, ref);
    this.recordImportantTransition(printerId, ref[label].payload);
  }

  private recordImportantTransition(printerId: number, payload: any) {
    // The printer's own state first: the OctoPrint-style summary beside it holds whatever text is on its display
    const klippy = payload?.webhooks?.state;
    const klipperDown = klippy === "shutdown" || klippy === "error";
    const native: string | undefined = klipperDown
      ? "error"
      : payload?.print && isBambuCancel(payload.print)
        ? "cancelled"
        : (payload?.print_stats?.state ?? payload?.print?.gcode_state);
    // Moonraker's summary: its notify_status_update, sent just before it, has the real state
    if (!native && payload?.state?.flags && this.klipperPrintStates.has(printerId)) return;
    const rawState =
      native ??
      payload?.state?.text ??
      payload?.status?.print_stats?.state ??
      payload?.result?.status?.print_stats?.state ??
      payload?.print?.state ??
      (typeof payload?.state === "string" ? payload.state : undefined);
    const flags = native ? {} : (payload?.state?.flags ?? payload?.flags ?? {});
    const paused =
      flags.paused === true ||
      payload?.status?.pause_resume?.is_paused === true ||
      payload?.result?.status?.pause_resume?.is_paused === true ||
      payload?.pause_resume?.is_paused === true;
    const stateText = String(rawState ?? "").toLowerCase();
    const normalized =
      paused === true || stateText.includes("pause")
        ? "paused"
        : flags.error === true || /error|fail/.test(stateText)
          ? "error"
          : flags.finishing === true || /complete|finish|done/.test(stateText)
            ? "completed"
            : /cancel|stopp/.test(stateText)
              ? "stopped"
              : flags.printing === true || /print|running|prepare|slicing/.test(stateText)
                ? "printing"
                : /idle|standby|ready/.test(stateText)
                  ? "idle"
                  : "";
    if (!normalized) return;

    const previous = this.lastObservedStates.get(printerId);
    if (previous === normalized) return;
    this.lastObservedStates.set(printerId, normalized);

    const fileName =
      payload?.job?.file?.path ??
      payload?.print_stats?.filename ??
      payload?.status?.print_stats?.filename ??
      payload?.result?.status?.print_stats?.filename ??
      payload?.print?.subtask_name ??
      payload?.print?.gcode_file ??
      payload?.print?.filename;
    const reason: string | undefined =
      (klipperDown ? klipperDownMessage(payload.webhooks.state_message) : undefined) ??
      (payload?.print_stats?.message || undefined) ??
      (payload?.print?.print_error ? describeBambuError(payload.print.print_error) : undefined);
    this.eventEmitter2.emit(printerStateChanged, {
      printerId,
      state: normalized,
      previous,
      fileName: fileName || undefined,
      reason,
    } satisfies PrinterStateChangedEvent);

    let type: PrinterEventLogEntry["type"] | undefined;
    if (normalized === "paused") type = "paused";
    else if (normalized === "error") type = "error";
    // The first state seen after a server start is not an event: that print started or ended earlier
    else if (!previous) return;
    else if (normalized === "printing") type = previous === "paused" ? "resumed" : "started";
    else if (normalized === "completed") type = "completed";
    else if (normalized === "stopped") type = "stopped";
    else if (normalized === "idle" && previous && ["printing", "paused"].includes(previous)) type = "stopped";
    if (!type) return;

    const message = reason ?? payload?.error ?? payload?.message ?? payload?.state?.text;
    const detail = [
      rawState ? `Printer state: ${rawState}` : undefined,
      fileName ? `File: ${fileName}` : undefined,
      type === "error" && message ? `Details: ${message}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    const titles: Record<PrinterEventLogEntry["type"], string> = {
      paused: "Print paused",
      resumed: "Print resumed",
      started: "Print started",
      completed: "Print completed",
      error: "Printer error",
      stopped: "Print stopped",
      status: "Status changed",
    };
    this.addLog(printerId, type, titles[type], detail || undefined);
  }

  private addLog(printerId: number, type: PrinterEventLogEntry["type"], title: string, detail?: string) {
    const entries = this.eventLogs.get(printerId) ?? [];
    entries.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      timestamp: Date.now(),
      type,
      title,
      detail,
    });
    if (entries.length > PrinterEventsCache.EVENT_LOG_LIMIT)
      entries.splice(0, entries.length - PrinterEventsCache.EVENT_LOG_LIMIT);
    this.eventLogs.set(printerId, entries);
  }

  private async handlePrintersDeleted(event: PrintersDeletedEvent) {
    await this.deleteKeysBatch(event.printerIds);
    for (const id of event.printerIds) {
      this.eventLogs.delete(id);
      this.lastObservedStates.delete(id);
      this.lostConnections.delete(id);
      this.klipperPrintStates.delete(id);
      this.klipperProgress.delete(id);
      this.klipperFiles.delete(id);
    }
  }

  private subscribeToEvents() {
    this.eventEmitter2.on(octoPrintEvent("*"), (e) => this.onOctoPrintSocketMessage(e));
    this.eventEmitter2.on(moonrakerEvent("*"), (e) => this.onMoonrakerSocketMessage(e));
    this.eventEmitter2.on(prusaLinkEvent("*"), (e) => this.onPrusaLinkPollMessage(e));
    this.eventEmitter2.on(bambuEvent("*"), (e) => this.onBambuSocketMessage(e));
    this.eventEmitter2.on(printerEvents.printersDeleted, this.handlePrintersDeleted.bind(this));
  }

  private async getPrinterName(printerId: number): Promise<string | undefined> {
    try {
      const printer = await this.printerCache.getValue(printerId);
      return printer?.name;
    } catch (error) {
      this.logger.debug(`Could not get printer name for ${printerId}: ${error}`);
      return undefined;
    }
  }

  private async onOctoPrintSocketMessage(e: OctoPrintEventDto) {
    const printerId = e.printerId;
    if (e.event === messages.current && e.payload) {
      const payload = e.payload as CurrentMessageDto;

      const keysToUpdate = ["state", "job", "progress", "currentZ", "offsets", "resends"];

      if (Array.isArray(payload.temps) && payload.temps.length > 0) {
        keysToUpdate.push("temps");
      }

      await this.setEventPartial(printerId, messages.current, payload, keysToUpdate);

      const flags = payload?.state?.flags;
      const filePath = payload?.job?.file?.path;
      const completion = payload?.progress?.completion;

      if (flags?.printing && filePath) {
        const printerName = await this.getPrinterName(printerId);
        const job = await this.printJobService.markStarted(printerId, filePath, printerName);

        if (job) {
          await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
        }

        if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
          this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
          await this.printJobService.triggerFileAnalysis(job.id);
        }

        // Update metadata from OctoPrint job data if available (as fallback)
        if (job && !job.metadata?.gcodePrintTimeSeconds) {
          const estimatedTime = payload?.job?.estimatedPrintTime;
          const filament = payload?.job?.filament?.tool0;

          await this.printJobService.updateJobMetadata(printerId, filePath, {
            gcodePrintTimeSeconds: estimatedTime ? Math.round(estimatedTime) : null,
            nozzleDiameterMm: null,
            filamentDiameterMm: null,
            filamentDensityGramsCm3: null,
            filamentUsedMm: filament?.length ? Math.round(filament.length) : null,
            filamentUsedCm3: filament?.volume ? Math.round(filament.volume * 100) / 100 : null,
            filamentUsedGrams: null,
            totalFilamentUsedGrams: null,
          });
        }
      }
      if (typeof completion === "number" && filePath) {
        await this.printJobService.markProgress(printerId, filePath, completion);
      }
      if ((flags?.finishing || flags?.error || flags?.cancelling) && filePath) {
        if (flags?.finishing) {
          const job = await this.printJobService.markFinished(printerId, filePath);
          if (job) {
            await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
          }
        } else if (flags?.cancelling) {
          await this.printJobService.handlePrintCancelled(printerId, "Print cancelled");
        } else {
          await this.printJobService.markFailed(printerId, filePath, "Error");
        }
      }
    }
  }

  private async onMoonrakerSocketMessage(
    e: MoonrakerEventDto<MR_WsMessage, PrinterObjectsQueryDto<SubscriptionType | null>>,
  ) {
    const printerId = e.printerId;
    const eventType = e.event;
    if (eventType === messages.WS_CLOSED || eventType === messages.WS_ERROR) {
      this.recordConnection(printerId, false, e.payload);
      return;
    }
    // https://github.com/mainsail-crew/mainsail/blob/fa61d4ef92 97426a404dd845a1a4d5e4525c43dc/src/components/panels/StatusPanel.vue#L199
    if ([messages.notify_status_update, messages.current].includes(eventType as any)) {
      await this.setEvent(printerId, eventType as "notify_status_update" | "current", e.payload);
      const payload = e.payload as any;
      // notify_status_update carries the Klipper objects themselves ({ print_stats, display_status, ... });
      // "current" is the OctoPrint-style summary and has no print_stats
      const status = payload?.print_stats
        ? payload
        : (payload?.status ?? payload?.result?.status ?? payload?.result ?? {});
      const state: string | undefined = status?.print_stats?.state;
      if (!state) return;
      this.recordConnection(printerId, true);
      const filename: string | undefined = status?.print_stats?.filename || undefined;
      const progress = status?.display_status?.progress ?? status?.print_stats?.progress;

      // Every update repeats the current state (temperatures change constantly), so act on changes only: a print
      // that stays "complete" or "cancelled" must not end the next job the farm dispatches to this printer
      const previous = this.klipperPrintStates.get(printerId);
      this.klipperPrintStates.set(printerId, state);
      const wasPrinting = previous === "printing" || previous === "paused";
      if (!previous && !["printing", "paused"].includes(state)) {
        await this.settleOldKlipperJob(printerId, state, filename, status?.print_stats?.message);
      }

      // Another file under the same state: that print ended and the next one started while we were not connected
      const nextPrint = !!filename && filename !== this.klipperFiles.get(printerId);
      if (filename) this.klipperFiles.set(printerId, filename);
      if (state === "printing" && filename && (previous !== "printing" || nextPrint)) {
        this.klipperProgress.delete(printerId);
        const printerName = await this.getPrinterName(printerId);
        const job = await this.printJobService.markStarted(printerId, filename, printerName);

        if (job) {
          await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
        }

        if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
          this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
          await this.printJobService.triggerFileAnalysis(job.id);
        }
      }
      if (state === "printing" && typeof progress === "number" && filename) {
        const percent = Math.round(progress * 100);
        if (this.klipperProgress.get(printerId) !== percent) {
          this.klipperProgress.set(printerId, percent);
          await this.printJobService.markProgress(printerId, filename, percent);
        }
      }
      if (!wasPrinting || state === previous) return;
      if (state === "complete") {
        const job = await this.printJobService.markFinished(printerId, filename ?? "");
        // Update printer thumbnail from completed job
        if (job) {
          await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
        }
      } else if (state === "cancelled" || state === "standby") {
        // A cancel that also resets the file (SDCARD_RESET_FILE) goes straight to standby with the filename cleared
        await this.printJobService.handlePrintCancelled(printerId, "Print cancelled on the printer");
      } else if (state === "error") {
        const message = status?.print_stats?.message || status?.display_status?.message || "Printer error";
        await this.printJobService.markFailed(printerId, filename ?? "", message);
      }
    }
  }

  /**
   * The first report after a server start, from a printer that is not printing: a job still open from before then
   * ended while the server was down. Left open, the printer would count as busy for good, so its bed could not be
   * marked clear and nothing would be dispatched to it.
   */
  private async settleOldKlipperJob(printerId: number, state: string, filename?: string, message?: string) {
    const job = await this.printJobService.getActivePrintJob(printerId);
    if (!job?.startedAt || new Date(job.startedAt).getTime() >= this.createdAt) return;
    const sameFile = baseName(job.fileName) === baseName(filename);
    if (state === "complete" && sameFile) {
      const finished = await this.printJobService.markFinished(printerId, filename!);
      if (finished) await this.printerThumbnailCache.handleJobCompleted(printerId, finished.id);
    } else if (state === "cancelled" && sameFile) {
      await this.printJobService.handlePrintCancelled(printerId, "Print cancelled on the printer");
    } else if (state === "error") {
      await this.printJobService.markFailed(printerId, filename ?? "", message || "Printer error");
    } else {
      await this.printJobService.markAsUnknown(job.id, "The print ended while the farm server was not running");
    }
  }

  private async onPrusaLinkPollMessage(e: PrusaLinkEventDto) {
    const printerId = e.printerId;
    if (e.event === messages.current) {
      await this.setEvent(printerId, messages.current, e.payload);
      const payload = e.payload as any;
      const state = payload?.state;
      const filename = payload?.job?.file?.path ?? payload?.job?.file?.display;
      const completion = payload?.progress?.completion;
      if (state === "Printing" && filename) {
        const printerName = await this.getPrinterName(printerId);
        const job = await this.printJobService.markStarted(printerId, filename, printerName);

        if (job) {
          await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
        }

        // Trigger file download and analysis if needed
        if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
          this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
          await this.printJobService.triggerFileAnalysis(job.id);
        }
      }
      if (typeof completion === "number" && filename) {
        await this.printJobService.markProgress(printerId, filename, completion);
      }
      // PrusaLink states: "Printing", "Finished", "Stopped", "Error", "Operational", "Ready"
      if (state === "Finished" && filename) {
        const job = await this.printJobService.markFinished(printerId, filename);
        // Update printer thumbnail from completed job
        if (job) {
          await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
        }
      } else if (["Stopped", "Error"].includes(state) && filename) {
        await this.printJobService.markFailed(printerId, filename, state);
      }
    }
  }

  private async onBambuSocketMessage(e: BambuEventDto) {
    const printerId = e.printerId;
    if (!printerId) {
      this.logger.warn("Received Bambu event without printerId", e);
      return;
    }

    if (e.event === messages.WS_CLOSED) {
      this.recordConnection(printerId, false, e.payload);
      return;
    }
    if (e.event === messages.current) {
      await this.setEvent(printerId, messages.current, e.payload);
      const payload = e.payload as any;
      // The adapter repeats its last report, marked offline, when the connection drops
      if (payload?.state?.text === "Offline") return;
      this.recordConnection(printerId, true);
      const print = payload?.print;
      const percent = print?.mc_percent;
      const filename = print?.gcode_file || print?.subtask_name;
      const stage = print?.mc_print_stage;
      const state = print?.gcode_state;

      // Bambu reports gcode_state as RUNNING / FINISH / FAILED / IDLE (older code expected PRINTING / FINISHED)
      if ((state === "RUNNING" || state === "PRINTING") && filename) {
        const printerName = await this.getPrinterName(printerId);
        const job = await this.printJobService.markStarted(printerId, filename, printerName);

        // Update printer thumbnail from this job
        if (job) {
          await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
        }

        // Trigger file download and analysis if needed
        if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
          this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
          await this.printJobService.triggerFileAnalysis(job.id);
        }

        // Update metadata from Bambu MQTT data if job was just created and has no metadata (as fallback)
        if (job && !job.metadata?.gcodePrintTimeSeconds) {
          const remainingMinutes = print?.mc_remaining_time;
          const totalLayers = print?.total_layer_num;
          // mc_remaining_time is in minutes, convert to seconds
          const estimatedSeconds = remainingMinutes ? remainingMinutes * 60 : null;

          // Try to get filament diameter from AMS tray data
          const tray = print?.ams?.tray_now ? print?.vt_tray : print?.ams?.ams?.[0]?.tray?.[0];
          const filamentDiameter = tray?.tray_diameter ? parseFloat(tray.tray_diameter) : null;

          await this.printJobService.updateJobMetadata(printerId, filename, {
            gcodePrintTimeSeconds: estimatedSeconds,
            nozzleDiameterMm: null, // Not available in MQTT
            filamentDiameterMm: filamentDiameter,
            filamentDensityGramsCm3: null,
            filamentUsedMm: null,
            filamentUsedCm3: null,
            filamentUsedGrams: null,
            totalFilamentUsedGrams: null,
          });
        }
      }
      if (typeof percent === "number" && filename) {
        await this.printJobService.markProgress(printerId, filename, percent);
      }
      // The state stays FINISH / FAILED on every report until the plate is cleared: act once, while a job is active
      const hasActiveJob = ["FINISH", "FINISHED", "FAILED", "ERROR"].includes(state)
        ? !!(await this.printJobService.getActivePrintJob(printerId))
        : false;
      if ((state === "FINISH" || state === "FINISHED") && filename && hasActiveJob) {
        const job = await this.printJobService.markFinished(printerId, filename);
        // Update printer thumbnail from completed job
        if (job) {
          await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
        }
      } else if (state === "IDLE") {
        // Bambu printers go to IDLE when print is cancelled/stopped (they don't send "CANCELLED" state)
        // Check if there's an active print job - if so, it was cancelled
        const activeJob = await this.printJobService.getActivePrintJob(printerId);
        if (activeJob && activeJob.status === "PRINTING") {
          this.logger.log(`Print job ${activeJob.id} transitioned to IDLE - marking as cancelled`);
          await this.printJobService.handlePrintCancelled(printerId, "Print stopped");
        }
      } else if ((state === "FAILED" || state === "ERROR") && filename && hasActiveJob) {
        if (isBambuCancel(print)) {
          await this.printJobService.handlePrintCancelled(printerId, "Print stopped");
        } else {
          const reason = print.print_error ? describeBambuError(print.print_error) : "Error";
          await this.printJobService.markFailed(printerId, filename, reason);
        }
      }
    }
  }
}
