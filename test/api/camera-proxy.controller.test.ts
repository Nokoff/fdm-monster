import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { BambuType } from "@/services/printer-api.interface";
import { CameraProxyController } from "@/controllers/camera-proxy.controller";
import type { CameraHubService } from "@/services/camera/camera-hub.service";
import type { SettingsStore } from "@/state/settings.store";
import { startMockBambuCamera, type MockBambuCamera } from "../application/camera/camera-test.utils";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

const cameraRoute = `${AppConstants.apiRoute}/camera-stream`;
const proxyRoute = (id: number, sub: string) => `${AppConstants.apiRoute}/camera-proxy/${id}/${sub}`;

let request: TestAgent<Test>;
let hub: CameraHubService;
let settingsStore: SettingsStore;
let mock: MockBambuCamera;

beforeAll(async () => {
  const app = await setupTestApp(true);
  request = app.request;
  hub = app.container.resolve(DITokens.cameraHubService);
  settingsStore = app.container.resolve(DITokens.settingsStore);
  await settingsStore.setExperimentalBambuSupport(true);
  mock = await startMockBambuCamera("12345678");
  hub.bambuCameraPort = mock.port;
});

afterAll(async () => {
  hub.stopAll();
  await mock.close();
  await settingsStore.setLoginRequired(false);
});

async function createBambuPrinterAndCamera() {
  const printer = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
    printerURL: "http://127.0.0.1",
    printerType: BambuType,
    username: "01P00A000000001",
    password: "12345678",
    enabled: false,
    name: "P1S camera test",
  });
  expect(printer.statusCode).toBe(200);
  const camera = await request.post(cameraRoute).send({
    name: "P1S",
    sourceType: "bambu",
    printerId: printer.body.id,
  });
  expect(camera.statusCode).toBe(200);
  expect(camera.body).toMatchObject({ sourceType: "bambu", streamURL: "", printerId: printer.body.id });
  return camera.body.id as number;
}

describe(CameraProxyController.name, () => {
  it("rejects printer-native camera sources without a printer", async () => {
    const res = await request.post(cameraRoute).send({ name: "x", sourceType: "bambu" });
    expect(res.statusCode).toBe(400);
  });

  it("rejects unknown source types", async () => {
    const res = await request.post(cameraRoute).send({ name: "x", streamURL: "http://a", sourceType: "rtsp" });
    expect(res.statusCode).toBe(400);
  });

  it("serves a snapshot from the Bambu LAN camera via a ticket", async () => {
    const id = await createBambuPrinterAndCamera();
    const ticketRes = await request.get(proxyRoute(id, "ticket"));
    expect(ticketRes.statusCode).toBe(200);
    expect(ticketRes.body.mjpegUrl).toContain(`/camera-proxy/${id}/mjpeg?ticket=`);

    const snap = await request.get(proxyRoute(id, "snapshot")).query({ ticket: ticketRes.body.ticket });
    expect(snap.statusCode).toBe(200);
    expect(snap.headers["content-type"]).toBe("image/jpeg");
    expect(snap.body[0]).toBe(0xff);
    expect(snap.body[1]).toBe(0xd8);

    const status = await request.get(proxyRoute(id, "status"));
    expect(status.body).toMatchObject({ cameraId: id, connected: true });
  });

  it("requires a valid ticket when login is required", async () => {
    const id = await createBambuPrinterAndCamera();
    await settingsStore.setLoginRequired(true);
    try {
      const res = await request.get(proxyRoute(id, "snapshot"));
      expect(res.statusCode).toBe(401);
      const bad = await request.get(proxyRoute(id, "snapshot")).query({ ticket: "x".repeat(32) });
      expect(bad.statusCode).toBe(401);
    } finally {
      await settingsStore.setLoginRequired(false);
    }
  });

  it("refuses to proxy plain url cameras", async () => {
    const cam = await request.post(cameraRoute).send({ name: "url cam", streamURL: "http://cam/stream" });
    const res = await request.get(proxyRoute(cam.body.id, "snapshot"));
    expect(res.statusCode).toBe(400);
  });
});
