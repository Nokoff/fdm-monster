import tls, { type TLSSocket } from "node:tls";
import { BAMBU_CAMERA_PORT, BambuFrameParser, buildBambuCameraAuthPacket } from "./bambu-camera.protocol";
import { Backoff, type FrameSource, type FrameSourceHandlers, type FrameSourceStatus } from "./frame-source.interface";

export interface BambuCameraSourceOptions {
  host: string;
  accessCode: string;
  port?: number;
  /** Reconnect when no frame arrived for this long (printer sends ~0.5-2 fps) */
  idleTimeoutMs?: number;
  backoff?: Backoff;
}

/**
 * Holds a single TLS connection to a Bambu A1/P1 camera. The printer only allows a couple of
 * concurrent camera clients, so the camera hub shares one source between all viewers.
 */
export class BambuCameraSource implements FrameSource {
  private socket?: TLSSocket;
  private handlers?: FrameSourceHandlers;
  private running = false;
  private reconnectTimer?: NodeJS.Timeout;
  private readonly parser = new BambuFrameParser();
  private readonly backoff: Backoff;
  private state: FrameSourceStatus = { connected: false, framesReceived: 0 };

  constructor(private readonly options: BambuCameraSourceOptions) {
    this.backoff = options.backoff ?? new Backoff();
  }

  static hostFromPrinterURL(printerURL: string): string {
    return printerURL
      .trim()
      .replace(/^[a-z]+:\/\//i, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "");
  }

  start(handlers: FrameSourceHandlers) {
    this.handlers = handlers;
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.socket?.destroy();
    this.socket = undefined;
    this.state.connected = false;
  }

  status(): FrameSourceStatus {
    return { ...this.state };
  }

  private connect() {
    this.parser.reset();
    const socket = tls.connect({
      host: this.options.host,
      port: this.options.port ?? BAMBU_CAMERA_PORT,
      // Printers present a certificate signed by Bambu's private CA for their serial, not the IP.
      rejectUnauthorized: false,
    });
    this.socket = socket;
    socket.setTimeout(this.options.idleTimeoutMs ?? 20000);

    socket.once("secureConnect", () => {
      socket.write(buildBambuCameraAuthPacket(this.options.accessCode));
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.parser.push(chunk)) {
          if (!this.state.connected) {
            this.state.connected = true;
            this.state.lastError = undefined;
            this.backoff.reset();
          }
          this.state.framesReceived++;
          this.handlers?.onFrame(frame);
        }
      } catch (e) {
        this.fail(socket, e as Error);
      }
    });
    socket.on("timeout", () => this.fail(socket, new Error("No camera frames received (idle timeout)")));
    socket.on("error", (e) => this.fail(socket, e));
    socket.on("close", () => {
      if (this.socket === socket) this.scheduleReconnect();
    });
  }

  private fail(socket: TLSSocket, error: Error) {
    this.state.lastError = error.message;
    this.state.connected = false;
    this.handlers?.onError?.(error);
    socket.destroy();
  }

  private scheduleReconnect() {
    this.state.connected = false;
    this.socket = undefined;
    if (!this.running || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.running) this.connect();
    }, this.backoff.next());
  }
}
