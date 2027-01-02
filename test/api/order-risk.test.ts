import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { HeartfeltOrderRisk } from "@/entities/heartfelt.entity";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import type { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import type { OrderRisk } from "@/services/heartfelt/order-forecast";
import type { LiveStatusService } from "@/services/farm/live-status.service";
import type { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { OrderRiskTask } from "@/tasks/order-risk.task";

// Made-up orders only
const risk = (n: string): OrderRisk => ({
  orderId: `hc_${n}`,
  orderNumber: n,
  express: false,
  shipBy: "2026-01-06",
  expectedAt: "2026-01-07T10:00:00.000Z",
  cause: "queue",
  reason: "waiting behind other prints",
  unitRef: `ORD-${n}-1`,
  unitsLeft: 1,
});

describe("orders at risk", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  let task: OrderRiskTask;
  let rows: Repository<HeartfeltOrderRisk>;
  let now: number;
  let orders: OrderRisk[];
  let workingPrinters: number;
  const announce = vi.fn();
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      now += 60_000;
      await task.run();
    }
  };

  beforeAll(async () => {
    app = await setupTestApp(true);
    task = app.container.resolve(DITokens.orderRiskTask);
    rows = app.container
      .resolve<TypeormService>(DITokens.typeormService)
      .getDataSource()
      .getRepository(HeartfeltOrderRisk);
  });

  describe("task", () => {
    beforeEach(async () => {
      await rows.clear();
      (task as any).pending.clear();
      now = new Date(2026, 0, 5, 10).getTime();
      task.now = () => now;
      orders = [];
      workingPrinters = 2;
      announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
      vi.spyOn(
        app.container.resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService),
        "isConfigured",
      ).mockReturnValue(true);
      vi.spyOn(
        app.container.resolve<OrderForecastService>(DITokens.orderForecastService),
        "forecast",
      ).mockImplementation(async () => ({ at: "", workingPrinters, orders, filesDue: [], reprints: [] }));
      vi.spyOn(app.container.resolve<NotificationService>(DITokens.notificationService), "announce").mockImplementation(
        announce,
      );
    });
    afterEach(() => vi.restoreAllMocks());

    it("sends one message for a lasting risk, names only new orders later, and keeps the history", async () => {
      orders = [risk("0001"), risk("0002")];
      await minutes(29);
      expect(await rows.count()).toBe(0);
      await minutes(60);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0][1].title).toContain("2 orders");
      expect(announce.mock.calls[0][1].body.split("\n")).toHaveLength(2);

      orders = [risk("0002"), risk("0003")];
      await minutes(40);
      expect(announce).toHaveBeenCalledTimes(2);
      expect(announce.mock.calls[1][1].body).toMatch(/^#0003/);
      expect(await rows.findOneBy({ orderNumber: "0001" })).toMatchObject({ clearedAt: expect.any(Date) });

      // Back at risk: the same issue, no new message
      orders = [risk("0001")];
      await minutes(40);
      expect(announce).toHaveBeenCalledTimes(2);
      expect(await rows.findOneBy({ orderNumber: "0001" })).toMatchObject({ clearedAt: null });
      expect(await rows.count()).toBe(3);
    });

    it("tries again until a channel has taken the message", async () => {
      orders = [risk("0001")];
      announce.mockResolvedValue([]);
      await minutes(40);
      expect(await rows.findOneBy({ orderNumber: "0001" })).toMatchObject({ notifiedAt: null });
      announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
      await minutes(5);
      expect(announce).toHaveBeenCalledTimes(1);
    });

    it("stays quiet at night, with the farm off, and for a risk that passes", async () => {
      orders = [risk("0001")];
      await minutes(20);
      orders = [];
      await minutes(1);
      orders = [risk("0001")];
      await minutes(20);
      workingPrinters = 0;
      await minutes(60);
      workingPrinters = 2;
      now = new Date(2026, 0, 5, 22).getTime();
      await minutes(60);
      expect(announce).not.toHaveBeenCalled();
      expect(await rows.count()).toBe(0);
    });
  });

  it("keeps the working hours in the settings, and uses new ones at once", async () => {
    const url = `${AppConstants.apiRoute}/farm/attended-hours`;
    expect((await app.request.get(url).expect(200)).body).toMatchObject({ from: 7, to: 21 });
    const forecast = app.container.resolve<OrderForecastService>(DITokens.orderForecastService);
    const before = await forecast.forecast();
    expect(await forecast.forecast()).toBe(before);

    expect((await app.request.put(url).send({ from: 8, to: 24 }).expect(200)).body).toMatchObject({ from: 8, to: 24 });
    expect((await app.request.get(url).expect(200)).body).toEqual({ from: 8, to: 24, days: {}, daysOff: [] });
    expect(await forecast.forecast()).not.toBe(before);

    for (const bad of [
      { from: 9, to: 9 },
      { from: 18, to: 8 },
      { from: 0, to: 25 },
      { from: 7.5, to: 20 },
      { from: 8 },
      { from: 8, to: 20, days: { 7: null } },
      { from: 8, to: 20, days: { 6: { from: 12, to: 9 } } },
      { from: 8, to: 20, days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, null])) },
      { from: 8, to: 20, daysOff: ["2099-02-30"] },
    ]) {
      await app.request.put(url).send(bad).expect(400);
    }
    expect((await app.request.get(url).expect(200)).body).toMatchObject({ from: 8, to: 24 });

    const days = { 0: null, 6: { from: 9, to: 13 } };
    const off = ["2099-12-25", "2020-01-01", "2099-01-15", "2099-01-15"];
    const saved = (await app.request.put(url).send({ from: 7, to: 21, days, daysOff: off }).expect(200)).body;
    expect(saved).toEqual({ from: 7, to: 21, days, daysOff: ["2099-01-15", "2099-12-25"] });
    // An older page knows the daily hours only: the rest stays
    expect((await app.request.put(url).send({ from: 7, to: 21 }).expect(200)).body).toEqual(saved);
    await app.request.put(url).send({ from: 7, to: 21, days: {}, daysOff: [] }).expect(200);
    (forecast as any).cached = null;
  });

  it("works the forecast out from the live farm and the stored orders", async () => {
    const day = new Date();
    const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    const unit = (ref: string, over = {}) => ({
      ref,
      removed: false,
      stage: "ready_for_print",
      fileState: "ready",
      printStatus: null,
      printSeconds: 3600,
      sentToPrinterId: null,
      printerModel: null,
      printFile: null,
      filaments: [],
      colourCount: 1,
      ...over,
    });
    const order = (n: string, units: any[]) => ({
      id: `hc_${n}`,
      number: n,
      shipBy: today,
      priority: null,
      paidAt: null,
      units,
    });
    vi.spyOn(
      app.container.resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService),
      "listOrders",
    ).mockResolvedValue([
      order("0001", [
        unit("ORD-0001-1"),
        unit("ORD-0001-2", { printStatus: "printed" }),
        unit("ORD-0001-3", { stage: "qa" }),
        unit("ORD-0001-4", { removed: true }),
      ]),
      order("0002", [unit("ORD-0002-1", { printStatus: "printing", stage: "printing" })]),
      // Just finished, not ticked off yet
      order("0003", [unit("ORD-0003-1", { printStatus: "printing", stage: "printing" })]),
      // Printing somewhere the farm cannot see
      order("0004", [unit("ORD-0004-1", { stage: "printing" })]),
      order("0005", [unit("ORD-0005-1", { stage: "print_prep", fileState: "none" })]),
    ] as any);
    const printer = (printerId: number, state: string, ref: string | null, remainingSeconds: number | null = null) => ({
      printerId,
      name: `p${printerId}`,
      enabled: true,
      online: true,
      state,
      remainingSeconds,
      bedClear: false,
      filaments: [],
      order: ref ? { units: [{ ref }] } : null,
    });
    vi.spyOn(app.container.resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockResolvedValue([
      printer(1, "printing", "ORD-0002-1", 1800),
      printer(2, "complete", "ORD-0003-1"),
    ] as any);
    vi.spyOn(app.container.resolve<FarmDispatchService>(DITokens.farmDispatchService), "listStatus").mockResolvedValue(
      [],
    );

    const { body } = await app.request.get(`${AppConstants.apiRoute}/integrations/heartfelt/at-risk`).expect(200);
    expect(body.workingPrinters).toBe(2);
    expect(body.orders.map((o: any) => [o.orderNumber, o.cause, o.unitsLeft])).toEqual([
      ["0001", "too_late", 1],
      ["0002", "printing", 1],
      ["0005", "not_ready", 1],
    ]);
    vi.restoreAllMocks();
  });
});
