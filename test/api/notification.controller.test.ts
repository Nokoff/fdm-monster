import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import EventEmitter2 from "eventemitter2";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { NotificationController } from "@/controllers/notification.controller";
import type { NotificationService } from "@/services/notifications/notification.service";
import { encodeHeaderValue } from "@/services/notifications/notification-senders";
import type { CameraHubService } from "@/services/camera/camera-hub.service";
import { fakeJpeg } from "../application/camera/camera-test.utils";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function startCapture(status = 200) {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: status === 200 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const base = `${AppConstants.apiRoute}/notifications`;
let request: TestAgent<Test>;
let notificationService: NotificationService;
let eventEmitter: EventEmitter2;
let capture: Awaited<ReturnType<typeof startCapture>>;
let hub: CameraHubService;

beforeAll(async () => {
  const app = await setupTestApp(true);
  request = app.request;
  notificationService = app.container.resolve(DITokens.notificationService);
  eventEmitter = app.container.resolve(DITokens.eventEmitter2);
  hub = app.container.resolve(DITokens.cameraHubService);
  capture = await startCapture();
});

afterAll(async () => {
  await capture.close();
});

beforeEach(() => {
  capture.requests.length = 0;
});

describe(NotificationController.name, () => {
  it("lists the supported events", async () => {
    const res = await request.get(`${base}/events`);
    expect(res.body).toEqual([
      "print.started",
      "print.first_layers",
      "print.completed",
      "print.failed",
      "print.cancelled",
      "print.paused",
      "printer.offline",
      "orders.at_risk",
      "orders.file_due",
      "orders.reprint",
      "orders.file_check",
      "orders.new",
      "farm.reminder",
      "farm.low_use",
      "farm.silent_failure",
      "farm.morning",
      "farm.evening",
      "farm.weekly",
      "farm.round",
    ]);
  });

  it("tells about a pause only when it lasts", async () => {
    const created = await request.post(`${base}/channels`).send({
      name: "pauses",
      type: "webhook",
      events: ["print.paused"],
      attachSnapshot: false,
      config: { url: capture.url },
    });
    notificationService.pauseHoldMs = 80;
    const state = (s: string, previous: string) =>
      eventEmitter.emit("printerState.changed", { printerId: 1, state: s, previous, reason: "Filament runout" });
    state("paused", "printing");
    state("printing", "paused");
    await new Promise((r) => setTimeout(r, 200));
    expect(capture.requests).toHaveLength(0);
    state("paused", "printing");
    await vi.waitFor(() => expect(capture.requests).toHaveLength(1));
    expect(capture.requests[0].body.toString()).toContain("Filament runout");
    await request.delete(`${base}/channels/${created.body.id}`);
  });

  it("tells about a printer that went offline mid-print, without waiting for its camera", async () => {
    const created = await request.post(`${base}/channels`).send({
      name: "offline",
      type: "webhook",
      events: ["printer.offline"],
      attachSnapshot: true,
      config: { url: capture.url },
    });
    const snapshot = vi.spyOn(hub, "snapshot");
    const results = await notificationService.dispatch("printer.offline", 1, {
      fileName: "a.gcode",
      reason: "Lost contact 2 min ago at 40%.",
    });
    expect(results).toEqual([{ channelId: created.body.id, ok: true }]);
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.parse(capture.requests[0].body.toString())).toMatchObject({ event: "printer.offline" });
    expect(capture.requests[0].body.toString()).toContain("Lost contact 2 min ago at 40%");
    snapshot.mockRestore();
    await request.delete(`${base}/channels/${created.body.id}`);
  });

  it("validates channel input per type", async () => {
    const res = await request.post(`${base}/channels`).send({ name: "tg", type: "telegram", config: { chatId: "1" } });
    expect(res.statusCode).toBe(400);
    const badTopic = await request
      .post(`${base}/channels`)
      .send({ name: "n", type: "ntfy", config: { topic: "has spaces!" } });
    expect(badTopic.statusCode).toBe(400);
    const badType = await request.post(`${base}/channels`).send({ name: "x", type: "sms", config: {} });
    expect(badType.statusCode).toBe(400);
  });

  it("masks secrets in responses and keeps them when a masked value is sent back", async () => {
    const created = await request.post(`${base}/channels`).send({
      name: "Farm chat",
      type: "telegram",
      config: { botToken: "123456:ABCDEFsecretTOKEN", chatId: "42", apiBase: capture.url },
      attachSnapshot: false,
    });
    expect(created.statusCode).toBe(200);
    expect(created.body.config.botToken).toBe("••••OKEN");
    expect(created.body.events).toEqual([
      "print.first_layers",
      "print.completed",
      "print.failed",
      "print.cancelled",
      "print.paused",
      "printer.offline",
      "orders.at_risk",
      "orders.file_due",
      "orders.reprint",
      "orders.file_check",
      "orders.new",
      "farm.reminder",
      "farm.low_use",
      "farm.silent_failure",
      "farm.morning",
      "farm.evening",
      "farm.weekly",
      "farm.round",
    ]);

    const updated = await request
      .put(`${base}/channels/${created.body.id}`)
      .send({ ...created.body, name: "Renamed", id: undefined, createdAt: undefined });
    expect(updated.statusCode).toBe(200);
    expect(updated.body.name).toBe("Renamed");
    const stored = await notificationService.get(created.body.id);
    expect(stored.config.botToken).toBe("123456:ABCDEFsecretTOKEN");

    const test = await request.post(`${base}/channels/${created.body.id}/test`);
    expect(test.body).toEqual({ channelId: created.body.id, ok: true });
    expect(capture.requests[0].url).toBe("/bot123456:ABCDEFsecretTOKEN/sendMessage");
    expect(JSON.parse(capture.requests[0].body.toString())).toMatchObject({ chat_id: "42" });

    expect((await request.delete(`${base}/channels/${created.body.id}`)).statusCode).toBe(204);
  });

  it("reports delivery errors from the test endpoint", async () => {
    const failing = await startCapture(500);
    try {
      const created = await request.post(`${base}/channels`).send({
        name: "broken",
        type: "webhook",
        config: { url: failing.url + "/hook" },
        attachSnapshot: false,
      });
      const test = await request.post(`${base}/channels/${created.body.id}/test`);
      expect(test.body.ok).toBe(false);
      expect(test.body.error).toContain("HTTP 500");
      await request.delete(`${base}/channels/${created.body.id}`);
    } finally {
      await failing.close();
    }
  });

  it("sends print events to subscribed channels only, with snapshots and signatures", async () => {
    const ntfy = await request.post(`${base}/channels`).send({
      name: "phone",
      type: "ntfy",
      config: { serverUrl: capture.url, topic: "farm_alerts", accessToken: "tk_abc" },
      events: ["print.failed"],
      attachSnapshot: true,
    });
    const hook = await request.post(`${base}/channels`).send({
      name: "hook",
      type: "webhook",
      config: { url: capture.url + "/hook", secret: "s3cret" },
      events: ["print.completed", "print.failed"],
      attachSnapshot: false,
    });
    const muted = await request.post(`${base}/channels`).send({
      name: "muted",
      type: "webhook",
      enabled: false,
      config: { url: capture.url + "/muted" },
      events: ["print.failed"],
    });

    // No proxied camera exists for this printer id: fall back to text, but force a snapshot via the hub
    const snapshotSpy = vi.spyOn(hub, "snapshot").mockResolvedValue(fakeJpeg(7, 100));
    const cameraRepo = (notificationService as any).cameraRepository;
    const findSpy = vi.spyOn(cameraRepo, "findOneBy").mockResolvedValue({ id: 99, printerId: 5, sourceType: "bambu" });
    try {
      eventEmitter.emit("printJob.completed", {
        jobId: 1,
        printerId: 5,
        fileName: "/cube.gcode.3mf",
        actualTimeSeconds: 3900,
      });
      await vi.waitFor(() => expect(capture.requests).toHaveLength(1));
      const completed = capture.requests[0];
      expect(completed.url).toBe("/hook");
      const payload = JSON.parse(completed.body.toString());
      expect(payload).toMatchObject({ event: "print.completed", jobId: 1, fileName: "/cube.gcode.3mf" });
      expect(payload.message).toContain("Print time: 1h 5m");
      expect(completed.headers["x-farm-signature"]).toBe(
        "sha256=" + createHmac("sha256", "s3cret").update(completed.body).digest("hex"),
      );

      capture.requests.length = 0;
      eventEmitter.emit("printJob.failed", { jobId: 2, printerId: 5, fileName: "benchy.gcode", reason: "Error" });
      await vi.waitFor(() => expect(capture.requests).toHaveLength(2));
      const ntfyReq = capture.requests.find((r) => r.url === "/farm_alerts")!;
      expect(ntfyReq.method).toBe("PUT");
      expect(ntfyReq.headers.authorization).toBe("Bearer tk_abc");
      expect(ntfyReq.headers.priority).toBe("4");
      expect(ntfyReq.headers.filename).toBe("snapshot.jpg");
      expect(ntfyReq.body).toEqual(fakeJpeg(7, 100));
      const hookReq = capture.requests.find((r) => r.url === "/hook")!;
      expect(JSON.parse(hookReq.body.toString()).snapshotJpegBase64).toBeNull();
      expect(capture.requests.some((r) => r.url === "/muted")).toBe(false);
    } finally {
      snapshotSpy.mockRestore();
      findSpy.mockRestore();
      for (const c of [ntfy, hook, muted]) await request.delete(`${base}/channels/${c.body.id}`);
    }
  });

  it("sends the first layers with a picture, tries the camera twice, and says so without one", async () => {
    const { body } = await request.post(`${base}/channels`).send({
      name: "hook",
      type: "webhook",
      config: { url: capture.url + "/hook", appUrl: "http://192.168.0.5:4000" },
    });
    expect(body.events).toContain("print.first_layers");
    const snapshot = vi
      .spyOn(hub, "snapshot")
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(fakeJpeg(7, 100))
      .mockRejectedValue(new Error("busy"));
    const find = vi
      .spyOn((notificationService as any).cameraRepository, "findOneBy")
      .mockResolvedValue({ id: 99, printerId: 5, sourceType: "bambu" });
    try {
      capture.requests.length = 0;
      const send = () =>
        notificationService.dispatch("print.first_layers", 5, { fileName: "cube.gcode", layer: 3, totalLayers: 80 });
      await send();
      await send();
      const [withPicture, without] = capture.requests.map((r) => JSON.parse(r.body.toString()));
      expect(withPicture).toMatchObject({
        event: "print.first_layers",
        message: "cube.gcode\nNow on layer 3 of 80. Does it look right? If not, stop it now.",
        link: { label: "Check or stop", url: "http://192.168.0.5:4000/live/printer/5" },
        snapshotJpegBase64: fakeJpeg(7, 100).toString("base64"),
      });
      expect(without.snapshotJpegBase64).toBeNull();
      expect(without.message).toContain("No camera picture");
      expect(snapshot).toHaveBeenCalledTimes(4);
    } finally {
      snapshot.mockRestore();
      find.mockRestore();
      await request.delete(`${base}/channels/${body.id}`);
    }
  });
});

describe("notification senders", () => {
  it("RFC 2047 encodes non-ASCII header values", () => {
    expect(encodeHeaderValue("plain")).toBe("plain");
    expect(encodeHeaderValue("✅ done")).toBe(`=?UTF-8?B?${Buffer.from("✅ done").toString("base64")}?=`);
  });
});
