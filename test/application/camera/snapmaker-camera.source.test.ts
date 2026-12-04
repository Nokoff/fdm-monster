import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { SnapmakerCameraSource } from "@/services/camera/snapmaker-camera.source";
import { fakeJpeg } from "./camera-test.utils";

interface MockMoonraker {
  baseUrl: string;
  rpcCalls: { method: string; params: any }[];
  apiKeysSeen: (string | undefined)[];
  setFrame(frame: Buffer | null): void;
  close(): Promise<void>;
}

/** Mimics the Snapmaker U1: monitor.jpg only updates after camera.start_monitor was called. */
async function startMockMoonraker(): Promise<MockMoonraker> {
  let frame: Buffer | null = null;
  let monitoring = false;
  const rpcCalls: { method: string; params: any }[] = [];
  const apiKeysSeen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    apiKeysSeen.push(req.headers["x-api-key"] as string | undefined);
    if (req.url?.startsWith("/server/files/camera/monitor.jpg") && monitoring && frame) {
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      return res.end(frame);
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: "/websocket" });
  wss.on("connection", (ws, req) => {
    apiKeysSeen.push(req.headers["x-api-key"] as string | undefined);
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      rpcCalls.push({ method: msg.method, params: msg.params });
      if (msg.method === "camera.start_monitor") {
        monitoring = true;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { state: "success", url: "/files/camera/monitor.jpg" },
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    rpcCalls,
    apiKeysSeen,
    setFrame: (f) => (frame = f),
    close: () =>
      new Promise<void>((r) => {
        wss.clients.forEach((c) => c.terminate());
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

describe(SnapmakerCameraSource.name, () => {
  it("keeps the monitor alive and emits only changed frames", async () => {
    const mock = await startMockMoonraker();
    mock.setFrame(fakeJpeg(1, 100));
    const source = new SnapmakerCameraSource({
      baseUrl: mock.baseUrl + "/",
      apiKey: "k3y",
      pollMs: 30,
      keepaliveMs: 50,
    });
    const frames: Buffer[] = [];
    try {
      source.start({ onFrame: (f) => frames.push(f) });
      await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 4000 });
      expect(frames[0]).toEqual(fakeJpeg(1, 100));

      // Unchanged image is not re-emitted
      await new Promise((r) => setTimeout(r, 150));
      expect(frames).toHaveLength(1);

      mock.setFrame(fakeJpeg(2, 100));
      await vi.waitFor(() => expect(frames).toHaveLength(2), { timeout: 4000 });

      const starts = mock.rpcCalls.filter((c) => c.method === "camera.start_monitor");
      expect(starts.length).toBeGreaterThanOrEqual(2);
      expect(starts[0].params).toEqual({ domain: "lan", interval: 0 });
      expect(mock.apiKeysSeen.every((k) => k === "k3y")).toBe(true);
      expect(source.status()).toMatchObject({ connected: true, framesReceived: 2 });
    } finally {
      source.stop();
      await mock.close();
    }
  });

  it("reports errors while the snapshot is unavailable", async () => {
    const mock = await startMockMoonraker();
    const errors: string[] = [];
    const source = new SnapmakerCameraSource({ baseUrl: mock.baseUrl, pollMs: 30 });
    try {
      source.start({ onFrame: () => {}, onError: (e) => errors.push(e.message) });
      await vi.waitFor(() => expect(errors.some((e) => e.includes("HTTP 404"))).toBe(true), { timeout: 4000 });
      expect(source.status().connected).toBe(false);
    } finally {
      source.stop();
      await mock.close();
    }
  });

  it("derives websocket and snapshot URLs", () => {
    const s = new SnapmakerCameraSource({ baseUrl: "https://u1.lan:7125/" });
    expect(s.websocketUrl).toBe("wss://u1.lan:7125/websocket");
    expect(s.snapshotUrl).toBe("https://u1.lan:7125/server/files/camera/monitor.jpg");
  });
});
