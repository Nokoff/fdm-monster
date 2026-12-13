import { EventEmitter } from "node:events";
import EventEmitter2 from "eventemitter2";
import { CameraHubService, MJPEG_BOUNDARY } from "@/services/camera/camera-hub.service";
import type { FrameSource, FrameSourceHandlers } from "@/services/camera/frame-source.interface";
import { CameraTicketService } from "@/services/camera/camera-ticket.service";
import { fakeJpeg } from "./camera-test.utils";

class FakeSource implements FrameSource {
  handlers?: FrameSourceHandlers;
  started = 0;
  stopped = 0;
  start(h: FrameSourceHandlers) {
    this.handlers = h;
    this.started++;
  }
  stop() {
    this.stopped++;
  }
  status() {
    return { connected: true, framesReceived: 0 };
  }
  emit(frame: Buffer) {
    this.handlers?.onFrame(frame);
  }
}

class FakeResponse extends EventEmitter {
  chunks: Buffer[] = [];
  headers?: Record<string, string>;
  writableLength = 0;
  ended = false;
  writeHead(_status: number, headers: Record<string, string>) {
    this.headers = headers;
  }
  write(chunk: string | Buffer) {
    this.chunks.push(Buffer.from(chunk));
    return true;
  }
  end() {
    this.ended = true;
  }
  get body() {
    return Buffer.concat(this.chunks);
  }
}

function makeHub(sourceType = "bambu") {
  const sources: FakeSource[] = [];
  const emitter = new EventEmitter2();
  const stream = { id: 1, printerId: 7, sourceType, streamURL: "" };
  const hub = new CameraHubService(
    () => ({ log() {}, warn() {}, error() {}, debug() {} }) as any,
    { get: async () => stream } as any,
    { getLoginDtoAsync: async () => ({ printerURL: "http://10.0.0.5", password: "12345678", apiKey: "" }) } as any,
    emitter,
  );
  hub.idleStopMs = 20;
  hub.createSource = () => {
    const s = new FakeSource();
    sources.push(s);
    return s;
  };
  return { hub, sources, emitter, stream };
}

describe(CameraHubService.name, () => {
  it("shares one upstream source between viewers and writes multipart frames", async () => {
    const { hub, sources } = makeHub();
    const a = new FakeResponse();
    const b = new FakeResponse();
    await hub.addViewer(1, a as any);
    await hub.addViewer(1, b as any);
    expect(sources).toHaveLength(1);
    expect(a.headers!["Content-Type"]).toBe(`multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`);

    const frame = fakeJpeg(9, 64);
    sources[0].emit(frame);
    for (const res of [a, b]) {
      const body = res.body.toString("latin1");
      expect(body).toContain(
        `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`,
      );
      expect(res.body.includes(frame)).toBe(true);
    }
    expect(hub.getStatus(1)).toMatchObject({ viewers: 2 });
  });

  it("sends the last frame immediately to late viewers", async () => {
    const { hub, sources } = makeHub();
    await hub.addViewer(1, new FakeResponse() as any);
    sources[0].emit(fakeJpeg(1, 10));
    const late = new FakeResponse();
    await hub.addViewer(1, late as any);
    expect(late.body.includes(fakeJpeg(1, 10))).toBe(true);
  });

  it("stops the source after the last viewer leaves", async () => {
    const { hub, sources } = makeHub();
    const a = new FakeResponse();
    await hub.addViewer(1, a as any);
    a.emit("close");
    await vi.waitFor(() => expect(sources[0].stopped).toBe(1));
    expect(hub.getStatus(1)).toBeNull();
  });

  it("drops frames for slow viewers instead of buffering", async () => {
    const { hub, sources } = makeHub();
    const slow = new FakeResponse();
    slow.writableLength = 10 * 1024 * 1024;
    await hub.addViewer(1, slow as any);
    sources[0].emit(fakeJpeg(1, 10));
    expect(slow.chunks).toHaveLength(0);
  });

  it("snapshot waits for the next frame, then releases the source", async () => {
    const { hub, sources } = makeHub();
    const pending = hub.snapshot(1, 1000);
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    sources[0].emit(fakeJpeg(4, 10));
    await expect(pending).resolves.toEqual(fakeJpeg(4, 10));
    await vi.waitFor(() => expect(sources[0].stopped).toBe(1));
  });

  it("keeps the source running while it is polled for snapshots", async () => {
    const { hub, sources } = makeHub();
    hub.idleStopMs = 60;
    const first = hub.snapshot(1, 1000);
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    sources[0].emit(fakeJpeg(4, 10));
    await first;
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await hub.snapshot(1, 1000);
    }
    expect(sources).toHaveLength(1);
    expect(sources[0].stopped).toBe(0);
    await vi.waitFor(() => expect(sources[0].stopped).toBe(1));
  });

  it("snapshot times out with a helpful error", async () => {
    const { hub } = makeHub();
    await expect(hub.snapshot(1, 30)).rejects.toThrow(/No camera frame within 30ms/);
  });

  it("rejects plain url cameras", async () => {
    const { hub } = makeHub("url");
    await expect(hub.snapshot(1, 30)).rejects.toThrow(/not proxied/);
  });

  it("restarts sources when the linked printer is updated", async () => {
    const { hub, sources, emitter } = makeHub();
    await hub.addViewer(1, new FakeResponse() as any);
    emitter.emit("printerUpdated", { printer: { id: 7 } });
    expect(sources[0].stopped).toBe(1);
    await hub.addViewer(1, new FakeResponse() as any);
    expect(sources).toHaveLength(2);
  });
});

describe(CameraTicketService.name, () => {
  it("issues camera-scoped tickets that expire", () => {
    const tickets = new CameraTicketService();
    const { ticket } = tickets.issue(3);
    expect(tickets.isValid(ticket, 3)).toBe(true);
    expect(tickets.isValid(ticket, 4)).toBe(false);
    expect(tickets.isValid("nope", 3)).toBe(false);
    expect(tickets.isValid(undefined, 3)).toBe(false);

    tickets.ttlMs = -1;
    const expired = tickets.issue(3).ticket;
    expect(tickets.isValid(expired, 3)).toBe(false);
  });
});
