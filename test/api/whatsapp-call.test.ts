import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmCall } from "@/entities/farm-call.entity";
import type { FarmSummaryService } from "@/services/farm/farm-summary.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { WhatsappCallService } from "@/services/notifications/whatsapp-call.service";
import type { CameraHubService } from "@/services/camera/camera-hub.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

// A stand-in for ElevenLabs; made-up numbers, keys and printers only
describe("WhatsApp calls", () => {
  const channels = `${AppConstants.apiRoute}/notifications/channels`;
  const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();
  const requests: { url: string; key: unknown; body: any }[] = [];
  let answer: { status: number; body: object } | "hang";
  let server: http.Server;
  let request: TestAgent<Test>;
  let notifications: NotificationService;
  let calls: WhatsappCallService;
  let summary: FarmSummaryService;
  let hub: CameraHubService;
  let rows: Repository<FarmCall>;
  let now: number;
  let channelId: number;
  let config: Record<string, unknown>;

  const create = (over: object = {}) =>
    request.post(channels).send({ name: "Call me", type: "whatsapp", config: { ...config, ...over } });
  const pause = (fileName = "a.gcode") =>
    notifications.dispatch("print.paused", 1, { fileName, reason: "Filament runout" });
  const atRisk = () => notifications.announce("orders.at_risk", { title: "⏰ An order is late", body: "#0001" });

  beforeAll(async () => {
    const app = await setupTestApp(true);
    request = app.request;
    notifications = app.container.resolve(DITokens.notificationService);
    calls = app.container.resolve(DITokens.whatsappCallService);
    summary = app.container.resolve(DITokens.farmSummaryService);
    hub = app.container.resolve(DITokens.cameraHubService);
    rows = app.container.resolve<TypeormService>(DITokens.typeormService).getDataSource().getRepository(FarmCall);
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        requests.push({ url: req.url!, key: req.headers["xi-api-key"], body: JSON.parse(chunks.join("")) });
        if (answer === "hang") return;
        res.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(async () => {
    await rows.clear();
    requests.length = 0;
    answer = { status: 200, body: { success: true, message: "ok", conversation_id: "conv_1" } };
    now = at(5, 10);
    calls.now = () => now;
    calls.requestTimeoutMs = 5000;
    config = {
      apiKey: "sk_made_up_1234",
      agentId: "agent_1",
      phoneNumberId: "1000001",
      userNumber: "+27 82 000-0000",
      templateName: "call_permission",
      apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    };
    channelId = (await create()).body.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await request.delete(`${channels}/${channelId}`);
  });

  it("fills in the defaults, hides the key and wants a country code", async () => {
    const dto = (await request.get(channels)).body[0];
    expect(dto.events).toEqual(["print.paused", "printer.offline", "orders.at_risk"]);
    expect(dto.config).toMatchObject({
      apiKey: "••••1234",
      userNumber: "27820000000",
      maxCallsPerDay: "3",
      templateLanguage: "en",
    });
    // Saving the form again keeps the key
    await request.put(`${channels}/${channelId}`).send({ ...dto, name: "Renamed" });
    expect((await notifications.get(channelId)).config.apiKey).toBe("sk_made_up_1234");
    expect((await create({ userNumber: "082 000 0000" })).statusCode).toBe(400);
    expect((await create({ maxCallsPerDay: 0 })).statusCode).toBe(400);
  });

  it("calls with the alert and the farm's state, without the file name or a picture", async () => {
    vi.spyOn(summary, "message").mockResolvedValue({ title: "The farm now: 1 of 2 printing", body: "Needs you:" });
    const snapshot = vi.spyOn(hub, "snapshot");
    expect(await pause("jobs/0001-thabo.gcode")).toEqual([{ channelId, ok: true }]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "/v1/convai/whatsapp/outbound-call",
      key: "sk_made_up_1234",
      body: {
        whatsapp_phone_number_id: "1000001",
        whatsapp_user_id: "27820000000",
        whatsapp_call_permission_request_template_name: "call_permission",
        whatsapp_call_permission_request_template_language_code: "en",
        agent_id: "agent_1",
      },
    });
    const variables = requests[0].body.conversation_initiation_client_data.dynamic_variables;
    expect(variables.alert_title).toMatch(/^\S.* is waiting for you$/);
    expect(variables.alert_details).toBe("Paused: Filament runout");
    expect(variables.farm_summary).toBe("The farm now: 1 of 2 printing\nNeeds you:");
    expect(JSON.stringify(requests[0].body)).not.toContain("thabo");
    expect(snapshot).not.toHaveBeenCalled();
    expect(await rows.find()).toMatchObject([{ event: "print.paused", accepted: true, conversationId: "conv_1" }]);
  });

  it("still calls when the summary fails", async () => {
    vi.spyOn(summary, "message").mockRejectedValue(new Error("boom"));
    expect((await pause())[0].ok).toBe(true);
  });

  it("works out a real summary at any time of the day", async () => {
    expect((await pause())[0].ok).toBe(true);
    const { farm_summary } = requests[0].body.conversation_initiation_client_data.dynamic_variables;
    expect(farm_summary).toMatch(/^(The farm now: \d+ of \d+ printing|Nothing is printing)/);
  });

  it("makes one call for alerts that come together", async () => {
    const results = (await Promise.all([pause(), atRisk()])).flat();
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(requests).toHaveLength(1);
    now += 11 * 60_000;
    expect((await atRisk())[0].ok).toBe(true);
  });

  it("does not call outside working hours", async () => {
    now = at(5, 23);
    expect(await pause()).toEqual([{ channelId, ok: false, error: "No calls outside working hours" }]);
    expect(requests).toHaveLength(0);
    expect(await rows.count()).toBe(0);
  });

  it("stops at the daily limit and starts again the next day", async () => {
    for (const h of [8, 9, 10]) {
      now = at(5, h);
      expect((await pause())[0].ok).toBe(true);
    }
    now = at(5, 11);
    expect((await pause())[0]).toMatchObject({ ok: false, error: expect.stringContaining("limit of 3") });
    now = at(6, 8);
    expect((await pause())[0].ok).toBe(true);
  });

  it("does not count refused calls, and waits before trying again", async () => {
    answer = { status: 200, body: { success: false, message: "Permission declined" } };
    for (const h of [7, 8, 9]) {
      now = at(5, h);
      expect((await pause())[0].error).toContain("Permission declined");
    }
    now += 60_000;
    expect((await pause())[0].error).toContain("Already called");
    expect(requests).toHaveLength(3);
    answer = { status: 401, body: { detail: "bad key" } };
    now = at(5, 10);
    expect((await pause())[0].error).toContain("HTTP 401");
    answer = { status: 200, body: { success: true, message: "ok" } };
    now = at(5, 11);
    expect((await pause())[0].ok).toBe(true);
  });

  it("counts a call that was never answered for, as the phone may have rung", async () => {
    answer = "hang";
    calls.requestTimeoutMs = 100;
    expect((await pause())[0].ok).toBe(false);
    expect(await rows.find()).toMatchObject([{ accepted: null, error: expect.any(String) }]);
  });

  it("tests at any hour, without using up a call", async () => {
    now = at(5, 23);
    const test = () => request.post(`${channels}/${channelId}/test`);
    for (let i = 0; i < 4; i++) expect((await test()).body).toEqual({ channelId, ok: true });
    now = at(6, 7);
    expect((await pause())[0].ok).toBe(true);
  });
});
