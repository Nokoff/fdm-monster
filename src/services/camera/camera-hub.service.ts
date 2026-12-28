import type { Response } from "express";
import EventEmitter2 from "eventemitter2";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { ICameraStreamService } from "@/services/interfaces/camera-stream.service.interface";
import { PrinterCache } from "@/state/printer.cache";
import { BadRequestException } from "@/exceptions/runtime.exceptions";
import { printerEvents, type PrintersDeletedEvent, type PrinterUpdatedEvent } from "@/constants/event.constants";
import { CameraSourceType, isProxiedSource } from "./camera-source.constants";
import type { FrameSource, FrameSourceStatus } from "./frame-source.interface";
import { BambuCameraSource } from "./bambu-camera.source";
import { SnapmakerCameraSource } from "./snapmaker-camera.source";
import { BAMBU_CAMERA_PORT } from "./bambu-camera.protocol";

export const MJPEG_BOUNDARY = "farmframe";

interface SourceConfig {
  sourceType: string;
  printerId: number;
  printerURL: string;
  secret: string;
}

interface Channel {
  cameraId: number;
  printerId: number;
  signature: string;
  source: FrameSource;
  viewers: Set<Response>;
  /** Pending snapshot requests waiting for the next frame */
  waiters: Set<(frame: Buffer) => void>;
  holds: number;
  lastFrame?: Buffer;
  lastFrameAt?: number;
  /** Last error logged, so a camera that stays off is logged once, not every few seconds */
  loggedError?: string;
  stopTimer?: NodeJS.Timeout;
}

export interface CameraChannelStatus extends FrameSourceStatus {
  cameraId: number;
  viewers: number;
  lastFrameAt: number | null;
}

/**
 * Fans out printer-native camera feeds to any number of browser viewers over a single upstream
 * connection per camera. Sources start on first demand and stop shortly after the last viewer leaves.
 */
export class CameraHubService {
  private readonly logger: LoggerService;
  private readonly channels = new Map<number, Channel>();
  /** Overridable for tests / non-standard setups */
  bambuCameraPort = BAMBU_CAMERA_PORT;
  idleStopMs = 15000;
  maxViewerBufferBytes = 2 * 1024 * 1024;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly cameraStreamService: ICameraStreamService,
    private readonly printerCache: PrinterCache,
    eventEmitter2: EventEmitter2,
  ) {
    this.logger = loggerFactory(CameraHubService.name);
    eventEmitter2.on(printerEvents.printerUpdated, (e: PrinterUpdatedEvent) => this.stopForPrinter(e.printer?.id));
    eventEmitter2.on(printerEvents.printersDeleted, (e: PrintersDeletedEvent) =>
      e.printerIds?.forEach((id) => this.stopForPrinter(id)),
    );
  }

  /** Streams multipart MJPEG to an HTTP response until the client disconnects. */
  async addViewer(cameraId: number, res: Response) {
    const channel = await this.ensureChannel(cameraId);
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      "Cache-Control": "no-cache, no-store, must-revalidate, private",
      Pragma: "no-cache",
      Connection: "close",
      "X-Accel-Buffering": "no",
    });
    channel.viewers.add(res);
    clearTimeout(channel.stopTimer);
    channel.stopTimer = undefined;
    if (channel.lastFrame) this.writeFrame(res, channel.lastFrame);
    res.on("close", () => {
      channel.viewers.delete(res);
      this.releaseIfIdle(channel);
    });
  }

  /** Returns the latest frame, waiting for a fresh one if none is recent. */
  async snapshot(cameraId: number, timeoutMs = 12000, maxAgeMs = 5000): Promise<Buffer> {
    const channel = await this.ensureChannel(cameraId);
    // Each snapshot restarts the idle countdown, so a camera polled for stills stays connected
    clearTimeout(channel.stopTimer);
    channel.stopTimer = undefined;
    if (channel.lastFrame && channel.lastFrameAt && Date.now() - channel.lastFrameAt <= maxAgeMs) {
      this.releaseIfIdle(channel);
      return channel.lastFrame;
    }
    channel.holds++;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => {
          channel.waiters.delete(waiter);
          const status = channel.source.status();
          reject(new Error(`No camera frame within ${timeoutMs}ms${status.lastError ? `: ${status.lastError}` : ""}`));
        }, timeoutMs);
        const waiter = (frame: Buffer) => {
          clearTimeout(timer);
          resolve(frame);
        };
        channel.waiters.add(waiter);
      });
    } finally {
      channel.holds--;
      this.releaseIfIdle(channel);
    }
  }

  getStatus(cameraId: number): CameraChannelStatus | null {
    const channel = this.channels.get(cameraId);
    if (!channel) return null;
    return {
      cameraId,
      viewers: channel.viewers.size,
      lastFrameAt: channel.lastFrameAt ?? null,
      ...channel.source.status(),
    };
  }

  stopAll() {
    for (const id of [...this.channels.keys()]) this.stopChannel(id);
  }

  stopForPrinter(printerId?: number) {
    if (printerId === undefined) return;
    for (const channel of [...this.channels.values()]) {
      if (channel.printerId === printerId) this.stopChannel(channel.cameraId);
    }
  }

  stopChannel(cameraId: number) {
    const channel = this.channels.get(cameraId);
    if (!channel) return;
    this.channels.delete(cameraId);
    clearTimeout(channel.stopTimer);
    channel.source.stop();
    for (const viewer of channel.viewers) viewer.end();
    channel.viewers.clear();
  }

  private async resolveConfig(cameraId: number): Promise<SourceConfig> {
    const stream = await this.cameraStreamService.get(cameraId);
    if (!isProxiedSource(stream.sourceType)) {
      throw new BadRequestException(`Camera ${cameraId} is a plain URL camera and is not proxied`);
    }
    if (stream.printerId === null || stream.printerId === undefined) {
      throw new BadRequestException(`Camera ${cameraId} has no linked printer`);
    }
    const login = await this.printerCache.getLoginDtoAsync(stream.printerId);
    const secret = stream.sourceType === CameraSourceType.Bambu ? login.password : login.apiKey;
    if (stream.sourceType === CameraSourceType.Bambu && !secret) {
      throw new BadRequestException("Linked Bambu printer has no access code configured");
    }
    return {
      sourceType: stream.sourceType,
      printerId: stream.printerId,
      printerURL: login.printerURL,
      secret: secret ?? "",
    };
  }

  createSource(config: SourceConfig): FrameSource {
    if (config.sourceType === CameraSourceType.Bambu) {
      return new BambuCameraSource({
        host: BambuCameraSource.hostFromPrinterURL(config.printerURL),
        accessCode: config.secret,
        port: this.bambuCameraPort,
      });
    }
    return new SnapmakerCameraSource({ baseUrl: config.printerURL, apiKey: config.secret || undefined });
  }

  private async ensureChannel(cameraId: number): Promise<Channel> {
    const config = await this.resolveConfig(cameraId);
    const signature = JSON.stringify(config);
    const existing = this.channels.get(cameraId);
    if (existing && existing.signature === signature) return existing;
    if (existing) this.stopChannel(cameraId);

    const channel: Channel = {
      cameraId,
      printerId: config.printerId,
      signature,
      source: this.createSource(config),
      viewers: new Set(),
      waiters: new Set(),
      holds: 0,
    };
    this.channels.set(cameraId, channel);
    this.logger.log(`Starting ${config.sourceType} camera source for camera ${cameraId} (printer ${config.printerId})`);
    channel.source.start({
      onFrame: (frame) => this.onFrame(channel, frame),
      onError: (e) => {
        if (channel.loggedError === e.message) return;
        channel.loggedError = e.message;
        this.logger.warn(`Camera ${cameraId} source error: ${e.message}`);
      },
    });
    return channel;
  }

  private onFrame(channel: Channel, frame: Buffer) {
    channel.lastFrame = frame;
    channel.loggedError = undefined;
    channel.lastFrameAt = Date.now();
    for (const viewer of channel.viewers) this.writeFrame(viewer, frame);
    const waiters = [...channel.waiters];
    channel.waiters.clear();
    waiters.forEach((w) => w(frame));
  }

  private writeFrame(res: Response, frame: Buffer) {
    // Slow viewers skip frames instead of buffering unbounded memory
    if (res.writableLength > this.maxViewerBufferBytes) return;
    res.write(`--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
    res.write(frame);
    res.write("\r\n");
  }

  private releaseIfIdle(channel: Channel) {
    if (channel.viewers.size > 0 || channel.holds > 0 || channel.stopTimer) return;
    channel.stopTimer = setTimeout(() => {
      channel.stopTimer = undefined;
      if (channel.viewers.size === 0 && channel.holds === 0 && this.channels.get(channel.cameraId) === channel) {
        this.logger.log(`Stopping idle camera source for camera ${channel.cameraId}`);
        this.stopChannel(channel.cameraId);
      }
    }, this.idleStopMs);
  }
}
