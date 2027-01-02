import type { Repository } from "typeorm";
import EventEmitter2 from "eventemitter2";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { NotificationChannel } from "@/entities/notification-channel.entity";
import { CameraStream } from "@/entities";
import { NotFoundException } from "@/exceptions/runtime.exceptions";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { CameraHubService } from "@/services/camera/camera-hub.service";
import { isProxiedSource } from "@/services/camera/camera-source.constants";
import type {
  PrintJobCancelledEvent,
  PrintJobCompletedEvent,
  PrintJobFailedEvent,
  PrintJobStartedEvent,
} from "@/services/orm/print-job.service";
import { printerStateChanged, type PrinterStateChangedEvent } from "@/state/printer-events.cache";
import { PowerLossResumeService } from "@/services/farm/power-loss-resume.service";
import {
  MASK_PREFIX,
  NotificationChannelType,
  NotificationEvent,
  type NotificationChannelInput,
  type FarmEventKey,
  type PrinterEventKey,
  secretConfigKeys,
} from "./notification.constants";
import { CallSkippedError, WhatsappCallService } from "./whatsapp-call.service";
import { defaultSenders, linkFor, type NotificationMessage, type NotificationSender } from "./notification-senders";

/** Goes with printer.offline: not an event to pick by itself. A webhook can tell the two apart. */
const PRINTER_BACK = "printer.back";

export interface NotificationChannelDto {
  id: number;
  name: string;
  type: string;
  enabled: boolean;
  config: Record<string, string>;
  events: string[];
  attachSnapshot: boolean;
  createdAt: Date;
}

export interface DeliveryResult {
  channelId: number;
  ok: boolean;
  error?: string;
}

interface PrintDetails {
  jobId?: number;
  fileName?: string;
  durationSeconds?: number;
  reason?: string;
  stopped?: boolean;
  layer?: number;
  totalLayers?: number;
}

function formatDuration(seconds?: number): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  // Rounded before splitting, so 1:59:40 reads "2h 0m" and not "1h 60m"
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Farm fork: stores notification channels and turns print job lifecycle events (emitted for every
 * printer type by PrintJobService) into Telegram / ntfy / webhook messages or a WhatsApp call, with a camera snapshot
 * from the printer's proxied camera when available.
 */
export class NotificationService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<NotificationChannel>;
  private readonly cameraRepository: Repository<CameraStream>;
  senders: Record<string, NotificationSender> = defaultSenders;
  snapshotTimeoutMs = 8000;
  /** A pause shorter than this is not worth a message */
  pauseHoldMs = 60_000;
  private readonly pendingPauses = new Map<number, NodeJS.Timeout>();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    eventEmitter2: EventEmitter2,
    private readonly printerCache: PrinterCache,
    private readonly cameraHubService: CameraHubService,
    private readonly powerLossResumeService: PowerLossResumeService,
    private readonly whatsappCallService: WhatsappCallService,
  ) {
    this.logger = loggerFactory(NotificationService.name);
    this.repository = typeormService.getDataSource().getRepository(NotificationChannel);
    this.cameraRepository = typeormService.getDataSource().getRepository(CameraStream);

    eventEmitter2.on("printJob.started", (e: PrintJobStartedEvent) =>
      this.dispatchSafe(NotificationEvent.PrintStarted, e.printerId, { jobId: e.jobId, fileName: e.fileName }),
    );
    eventEmitter2.on("printJob.completed", (e: PrintJobCompletedEvent) =>
      this.dispatchSafe(NotificationEvent.PrintCompleted, e.printerId, {
        jobId: e.jobId,
        fileName: e.fileName,
        durationSeconds: e.actualTimeSeconds,
      }),
    );
    eventEmitter2.on("printJob.failed", (e: PrintJobFailedEvent) =>
      this.dispatchSafe(NotificationEvent.PrintFailed, e.printerId, {
        jobId: e.jobId,
        fileName: e.fileName,
        reason: e.reason,
      }),
    );
    eventEmitter2.on("printJob.cancelled", (e: PrintJobCancelledEvent) =>
      this.dispatchSafe(NotificationEvent.PrintCancelled, e.printerId, { jobId: e.jobId, fileName: e.fileName }),
    );
    eventEmitter2.on(printerStateChanged, (e: PrinterStateChangedEvent) => {
      this.onPrinterState(e).catch((err) =>
        this.logger.error(`Pause notification for printer ${e.printerId} failed: ${(err as Error).message}`),
      );
    });
  }

  /**
   * A paused print, or one whose Klipper shut down, waits for someone. The message is held back a little, so a pause
   * that auto-resume (or someone at the printer) clears sends nothing.
   */
  private async onPrinterState(e: PrinterStateChangedEvent) {
    clearTimeout(this.pendingPauses.get(e.printerId));
    this.pendingPauses.delete(e.printerId);
    const stopped = e.state === "error" && (e.previous === "printing" || e.previous === "paused");
    if (e.state !== "paused" && !stopped) return;
    const send = () => {
      this.pendingPauses.delete(e.printerId);
      this.dispatchSafe(NotificationEvent.PrintPaused, e.printerId, {
        fileName: e.fileName,
        reason: e.reason,
        // One whose Klipper shut down has nothing to resume
        stopped,
      });
    };
    const timer = setTimeout(send, this.pauseHoldMs);
    timer.unref();
    this.pendingPauses.set(e.printerId, timer);

    const s = await this.powerLossResumeService.getSettings();
    const waits = [s.tangleAutoResume ? s.tangleDelaySeconds : 0, s.feederAutoResume ? s.feederDelaySeconds : 0];
    const hold = Math.max(...waits) * 1000 + 30_000;
    // Still the same pause, and auto-resume needs longer than the usual hold
    if (hold > this.pauseHoldMs && Math.max(...waits) > 0 && this.pendingPauses.get(e.printerId) === timer) {
      clearTimeout(timer);
      const later = setTimeout(send, hold);
      later.unref();
      this.pendingPauses.set(e.printerId, later);
    }
  }

  // ---- CRUD -------------------------------------------------------------------------------------

  async list(): Promise<NotificationChannel[]> {
    return this.repository.find({ order: { id: "ASC" } });
  }

  async get(id: number): Promise<NotificationChannel> {
    const channel = await this.repository.findOneBy({ id });
    if (!channel) throw new NotFoundException(`Notification channel ${id} not found`);
    return channel;
  }

  async create(input: NotificationChannelInput): Promise<NotificationChannel> {
    const entity = this.repository.create({ ...input, config: this.cleanConfig(input.config) });
    return this.repository.save(entity);
  }

  async update(id: number, input: NotificationChannelInput): Promise<NotificationChannel> {
    const existing = await this.get(id);
    const config = this.cleanConfig(input.config);
    // A masked secret coming back from the UI means "unchanged"
    if (existing.type === input.type) {
      for (const key of secretConfigKeys[input.type] ?? []) {
        if (typeof config[key] === "string" && config[key].startsWith(MASK_PREFIX)) {
          config[key] = existing.config?.[key] ?? "";
        }
      }
    }
    Object.assign(existing, { ...input, config });
    return this.repository.save(existing);
  }

  async delete(id: number): Promise<void> {
    await this.get(id);
    await this.repository.delete(id);
  }

  toDto(channel: NotificationChannel): NotificationChannelDto {
    const config = { ...channel.config };
    for (const key of secretConfigKeys[channel.type] ?? []) {
      const value = config[key];
      if (value) config[key] = MASK_PREFIX + value.slice(-4);
    }
    return {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      enabled: channel.enabled,
      config,
      events: channel.events ?? [],
      attachSnapshot: channel.attachSnapshot,
      createdAt: channel.createdAt,
    };
  }

  // ---- Delivery ---------------------------------------------------------------------------------

  async sendTest(id: number): Promise<DeliveryResult> {
    const channel = await this.get(id);
    const message: NotificationMessage = {
      event: "test",
      title: "Printfarm test notification",
      body: `Channel "${channel.name}" is set up correctly.`,
      tags: ["white_check_mark"],
    };
    if (channel.attachSnapshot && channel.type !== NotificationChannelType.Whatsapp) {
      message.image = await this.anySnapshot();
    }
    return this.deliver(channel, message);
  }

  async dispatch(event: PrinterEventKey, printerId: number, details: PrintDetails): Promise<DeliveryResult[]> {
    const channels = (await this.repository.findBy({ enabled: true })).filter((c) => (c.events ?? []).includes(event));
    if (!channels.length) return [];

    const printerName = await this.printerCache.getNameAsync(printerId).catch(() => `Printer ${printerId}`);
    const message = this.buildMessage(event, printerId, printerName, details);
    // An offline printer's camera is offline too: waiting for a picture would only delay the message
    const wantsSnapshot =
      event !== NotificationEvent.PrinterOffline &&
      channels.some((c) => c.attachSnapshot && c.type !== NotificationChannelType.Whatsapp);
    if (wantsSnapshot) {
      message.image = await this.snapshotForPrinter(printerId);
      if (event === NotificationEvent.FirstLayers && !message.image) {
        // Here the picture is the message: one more try
        message.image = await this.snapshotForPrinter(printerId);
        if (!message.image) message.body += "\nNo camera picture: have a look at the printer.";
      }
    }

    return Promise.all(
      channels.map((c) => this.deliver(c, c.attachSnapshot ? message : { ...message, image: undefined })),
    );
  }

  /** Whether any channel would get this event */
  async isWanted(event: FarmEventKey): Promise<boolean> {
    return (await this.repository.findBy({ enabled: true })).some((c) => (c.events ?? []).includes(event));
  }

  /** A printer that went offline during a print is back: to the channels that were told it was away */
  async dispatchBack(
    printerId: number,
    message: Pick<NotificationMessage, "title" | "body" | "quiet" | "offer">,
  ): Promise<DeliveryResult[]> {
    const channels = (await this.repository.findBy({ enabled: true })).filter(
      // Not worth a phone call
      (c) => c.type !== NotificationChannelType.Whatsapp && (c.events ?? []).includes(NotificationEvent.PrinterOffline),
    );
    const printerName = await this.printerCache.getNameAsync(printerId).catch(() => `Printer ${printerId}`);
    const full = { ...message, event: PRINTER_BACK, tags: ["satellite"], printerId, printerName };
    return Promise.all(channels.map((c) => this.deliver(c, full)));
  }

  /** A message about the farm's work, without a printer or picture. Empty when no channel wants the event. */
  async announce(event: FarmEventKey, message: Omit<NotificationMessage, "event">): Promise<DeliveryResult[]> {
    const channels = (await this.repository.findBy({ enabled: true })).filter((c) => (c.events ?? []).includes(event));
    return Promise.all(channels.map((c) => this.deliver(c, { ...message, event })));
  }

  buildMessage(
    event: PrinterEventKey,
    printerId: number,
    printerName: string,
    details: PrintDetails,
  ): NotificationMessage {
    const file = details.fileName ? details.fileName.split("/").pop() : "unknown file";
    const duration = formatDuration(details.durationSeconds);
    const common = { event, printerId, printerName, jobId: details.jobId, fileName: details.fileName };
    switch (event) {
      case NotificationEvent.PrintStarted:
        return { ...common, title: `▶️ ${printerName} started printing`, body: file!, tags: ["arrow_forward"] };
      case NotificationEvent.FirstLayers: {
        const of = details.totalLayers ? ` of ${details.totalLayers}` : "";
        const now = details.layer
          ? `Now on layer ${details.layer}${of}.`
          : "The printer does not say which layer it is on.";
        return {
          ...common,
          title: `👀 ${printerName}: check the first layers`,
          body: `${file}\n${now} Does it look right? If not, stop it now.`,
          tags: ["eyes"],
          offer: "check",
        };
      }
      case NotificationEvent.PrintCompleted:
        return {
          ...common,
          title: `✅ ${printerName} finished`,
          body: `${file}${duration ? `\nPrint time: ${duration}` : ""}\nClear the bed to start the next job.`,
          tags: ["white_check_mark"],
          offer: "bed",
        };
      case NotificationEvent.PrintFailed:
        return {
          ...common,
          title: `❌ ${printerName} print failed`,
          body: `${file}\nReason: ${details.reason ?? "unknown"}`,
          tags: ["x", "warning"],
          urgent: true,
          offer: "bed",
        };
      case NotificationEvent.PrintCancelled:
        return {
          ...common,
          title: `⏹️ ${printerName} print cancelled`,
          body: file!,
          tags: ["stop_button"],
          offer: "bed",
        };
      case NotificationEvent.PrintPaused:
        return {
          ...common,
          title: `⏸️ ${printerName} is waiting for you`,
          body: `${file}\nPaused${details.reason ? `: ${details.reason}` : ""}`,
          tags: ["pause_button", "warning"],
          urgent: true,
          offer: details.stopped ? undefined : "resume",
        };
      case NotificationEvent.PrinterOffline:
        return {
          ...common,
          title: `📡 ${printerName} went offline during a print`,
          body: `${file}${details.reason ? `\n${details.reason}` : ""}`,
          tags: ["satellite", "warning"],
          urgent: true,
        };
    }
  }

  private async deliver(channel: NotificationChannel, message: NotificationMessage): Promise<DeliveryResult> {
    const call = channel.type === NotificationChannelType.Whatsapp;
    const sender = this.senders[channel.type];
    if (!sender && !call) return { channelId: channel.id, ok: false, error: `Unknown channel type ${channel.type}` };
    try {
      if (call) await this.whatsappCallService.call(channel, message);
      else await sender.send(channel.config ?? {}, { ...message, link: linkFor(channel.config?.appUrl, message) });
      return { channelId: channel.id, ok: true };
    } catch (e) {
      const error = (e as Error).message;
      // Not a failure, but nobody was told either: an event only this channel gets stays due
      if (e instanceof CallSkippedError) {
        this.logger.debug(`No call via '${channel.name}' about ${message.event}: ${error}`);
        return { channelId: channel.id, ok: false, error };
      }
      this.logger.warn(`Notification via ${channel.type} channel '${channel.name}' failed: ${error}`);
      return { channelId: channel.id, ok: false, error };
    }
  }

  private dispatchSafe(event: PrinterEventKey, printerId: number, details: PrintDetails) {
    this.dispatch(event, printerId, details).catch((e) =>
      this.logger.error(`Notification dispatch for ${event} failed: ${(e as Error).message}`),
    );
  }

  private async snapshotForPrinter(printerId: number): Promise<Buffer | undefined> {
    const camera = await this.cameraRepository.findOneBy({ printerId });
    if (!camera || !isProxiedSource(camera.sourceType)) return undefined;
    try {
      return await this.cameraHubService.snapshot(camera.id, this.snapshotTimeoutMs);
    } catch (e) {
      this.logger.warn(`No snapshot for printer ${printerId}: ${(e as Error).message}`);
      return undefined;
    }
  }

  private async anySnapshot(): Promise<Buffer | undefined> {
    const cameras = await this.cameraRepository.find();
    const camera = cameras.find((c) => isProxiedSource(c.sourceType) && c.printerId !== null);
    return camera ? this.snapshotForPrinter(camera.printerId!) : undefined;
  }

  private cleanConfig(config: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(config ?? {})) {
      if (v !== undefined && v !== null && v !== "") out[k] = String(v);
    }
    return out;
  }
}
