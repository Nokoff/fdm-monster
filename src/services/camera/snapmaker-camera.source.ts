import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { Backoff, type FrameSource, type FrameSourceHandlers, type FrameSourceStatus } from "./frame-source.interface";
import { isCompleteJpeg } from "./bambu-camera.protocol";

export interface SnapmakerCameraSourceOptions {
  /** Moonraker base URL as stored on the printer, e.g. http://192.168.1.51:7125 */
  baseUrl: string;
  apiKey?: string;
  keepaliveMs?: number;
  pollMs?: number;
  backoff?: Backoff;
}

/**
 * Snapmaker U1 stock firmware camera.
 *
 * The U1 only refreshes `/server/files/camera/monitor.jpg` while a client keeps calling the
 * Snapmaker-specific Moonraker JSON-RPC method `camera.start_monitor {domain:"lan"}`. This source
 * keeps that monitor alive over its own websocket and polls the snapshot, emitting changed frames.
 */
export class SnapmakerCameraSource implements FrameSource {
  private ws?: WebSocket;
  private handlers?: FrameSourceHandlers;
  private running = false;
  private keepaliveTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private lastHash = "";
  private nextPollAt = Infinity;
  private polling = false;
  private rpcId = 1000;
  private readonly backoff: Backoff;
  private state: FrameSourceStatus = { connected: false, framesReceived: 0 };

  constructor(private readonly options: SnapmakerCameraSourceOptions) {
    this.backoff = options.backoff ?? new Backoff();
  }

  get base(): string {
    return this.options.baseUrl.trim().replace(/\/+$/, "");
  }

  get snapshotUrl(): string {
    return `${this.base}/server/files/camera/monitor.jpg`;
  }

  get websocketUrl(): string {
    return this.base.replace(/^http/i, "ws") + "/websocket";
  }

  start(handlers: FrameSourceHandlers) {
    this.handlers = handlers;
    if (this.running) return;
    this.running = true;
    this.lastHash = "";
    this.openWebsocket();
    this.schedulePoll(0);
  }

  stop() {
    this.running = false;
    clearInterval(this.keepaliveTimer);
    clearTimeout(this.pollTimer);
    clearTimeout(this.reconnectTimer);
    this.keepaliveTimer = this.pollTimer = this.reconnectTimer = undefined;
    this.nextPollAt = Infinity;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) this.sendRpc(ws, "camera.stop_monitor", { domain: "lan" });
      } catch {
        /* best effort */
      }
      ws.removeAllListeners();
      ws.on("error", () => {});
      ws.terminate();
    }
    this.state.connected = false;
  }

  status(): FrameSourceStatus {
    return { ...this.state };
  }

  private get headers(): Record<string, string> {
    return this.options.apiKey ? { "X-Api-Key": this.options.apiKey } : {};
  }

  private sendRpc(ws: WebSocket, method: string, params: object) {
    ws.send(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++this.rpcId }));
  }

  private openWebsocket() {
    const ws = new WebSocket(this.websocketUrl, { headers: this.headers, handshakeTimeout: 8000 });
    this.ws = ws;
    ws.on("open", () => {
      this.backoff.reset();
      const keepalive = () => this.sendRpc(ws, "camera.start_monitor", { domain: "lan", interval: 0 });
      keepalive();
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = setInterval(keepalive, this.options.keepaliveMs ?? 10000);
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.error && msg.id > 1000) {
          this.reportError(new Error(`camera.start_monitor failed: ${msg.error.message ?? JSON.stringify(msg.error)}`));
        } else if (msg.result && msg.id > 1000 && !this.state.connected) {
          // Monitor just (re)started: fetch soon instead of waiting out the error backoff
          this.schedulePoll(200);
        }
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on("error", (e) => this.reportError(e));
    ws.on("close", () => {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
      if (this.ws !== ws || !this.running) return;
      this.ws = undefined;
      this.reconnectTimer = setTimeout(() => this.running && this.openWebsocket(), this.backoff.next());
    });
  }

  /** Keeps exactly one poll loop alive; a request for an earlier poll moves the timer forward. */
  private schedulePoll(delay: number) {
    if (!this.running) return;
    const at = Date.now() + delay;
    if (this.pollTimer && at >= this.nextPollAt) return;
    clearTimeout(this.pollTimer);
    this.nextPollAt = at;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.nextPollAt = Infinity;
      void this.poll();
    }, delay);
  }

  private async poll() {
    // An in-flight poll reschedules itself when done
    if (this.polling) return;
    this.polling = true;
    try {
      const res = await fetch(`${this.snapshotUrl}?t=${Date.now()}`, {
        headers: this.headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`monitor.jpg returned HTTP ${res.status}`);
      const jpeg = Buffer.from(await res.arrayBuffer());
      if (!isCompleteJpeg(jpeg)) throw new Error("monitor.jpg is not a complete JPEG");
      this.state.connected = true;
      this.state.lastError = undefined;
      const hash = createHash("sha1").update(jpeg).digest("hex");
      if (hash !== this.lastHash) {
        this.lastHash = hash;
        this.state.framesReceived++;
        if (this.running) this.handlers?.onFrame(jpeg);
      }
    } catch (e) {
      this.state.connected = false;
      this.reportError(e as Error);
    } finally {
      this.polling = false;
      const pollMs = this.options.pollMs ?? 1000;
      this.schedulePoll(this.state.connected ? pollMs : Math.max(pollMs * 3, 3000));
    }
  }

  private reportError(error: Error) {
    this.state.lastError = error.message;
    this.handlers?.onError?.(error);
  }
}
