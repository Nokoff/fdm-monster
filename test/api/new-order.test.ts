import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { DITokens } from "@/container.tokens";
import { HeartfeltOrder, HeartfeltOrderRisk } from "@/entities/heartfelt.entity";
import { HeartfeltOrderCheck } from "@/entities/heartfelt-order-check.entity";
import type { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import type { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { NewOrderTask } from "@/tasks/new-order.task";

// Made-up orders only
describe("new orders", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  let task: NewOrderTask;
  let orders: Repository<HeartfeltOrder>;
  let checks: Repository<HeartfeltOrderCheck>;
  let risks: Repository<HeartfeltOrderRisk>;
  let forecast: OrderForecastService;
  let now: number;
  const announce = vi.fn();
  const add = (n: string, over: object = {}) =>
    orders.save(
      orders.create({
        id: `hc_${n}`,
        number: n,
        version: 1,
        status: "paid",
        customerName: "Demo",
        shipBy: "2026-02-10",
        paidAt: new Date(now).toISOString(),
        payload: {},
        ...over,
      }),
    );
  const answer = (n: string, inTime = true) => ({
    orderId: `hc_${n}`,
    orderNumber: n,
    express: false,
    shipBy: "2026-02-10",
    inTime,
    expectedAt: null,
    reason: inTime ? null : "waiting behind other prints",
    readyBy: null,
    makesLate: [],
  });

  beforeAll(async () => {
    app = await setupTestApp(true);
    task = app.container.resolve(DITokens.newOrderTask);
    forecast = app.container.resolve(DITokens.orderForecastService);
    const source = app.container.resolve<TypeormService>(DITokens.typeormService).getDataSource();
    orders = source.getRepository(HeartfeltOrder);
    checks = source.getRepository(HeartfeltOrderCheck);
    risks = source.getRepository(HeartfeltOrderRisk);
  });
  beforeEach(async () => {
    for (const r of [checks, risks]) await r.clear();
    await orders.createQueryBuilder().delete().execute();
    // Rows get the real clock's time
    now = Date.now();
    task.now = () => now;
    await forecast.setAttendedHours({ from: 0, to: 24 });
    vi.spyOn(
      app.container.resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService),
      "isConfigured",
    ).mockReturnValue(true);
    announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    vi.spyOn(app.container.resolve<NotificationService>(DITokens.notificationService), "announce").mockImplementation(
      announce,
    );
    vi.spyOn(forecast, "forecast").mockResolvedValue({ orders: [] } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("are told once, with whether they make their date", async () => {
    const checkNew = vi
      .spyOn(forecast, "checkNew")
      .mockImplementation(async (ids) => ids.map((id) => answer(id.slice(3), id !== "hc_0002")));
    vi.mocked(forecast.forecast).mockResolvedValue({
      orders: [{ orderId: "hc_0002", shipBy: "2026-02-10", cause: "queue", expectedAt: null }],
    } as never);
    await add("0001");
    await task.run();
    await task.run();
    expect(announce.mock.calls).toEqual([
      [
        "orders.new",
        {
          title: "🆕 New order #0001 can make its date",
          body: "#0001 can make its ship-by date, Tue 10 Feb",
          tags: ["new"],
        },
      ],
    ]);

    await add("0002");
    await add("0003");
    await task.run();
    expect(announce.mock.calls[1][1].title).toBe("🆕 2 new orders: 1 will miss the ship-by date");
    expect(checkNew).toHaveBeenCalledTimes(2);
    // The message about orders at risk does not repeat it
    expect(await risks.find()).toMatchObject([{ orderId: "hc_0002", notifiedAt: expect.any(Date) }]);
  });

  it("are not what an old, cancelled or dateless order is", async () => {
    const checkNew = vi.spyOn(forecast, "checkNew").mockResolvedValue([]);
    await add("0001", { paidAt: new Date(now - 10 * 24 * 3600_000).toISOString() });
    await add("0002", { status: "cancelled" });
    await add("0003", { shipBy: null });
    await task.run();
    expect(checkNew).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
    expect((await checks.find()).map((c) => c.orderId).sort()).toEqual(["hc_0001", "hc_0003"]);
  });

  it("wait for a working printer and for a channel that takes the message", async () => {
    const checkNew = vi
      .spyOn(forecast, "checkNew")
      .mockResolvedValueOnce(null)
      .mockResolvedValue([answer("0001")]);
    await add("0001");
    await task.run();
    expect(await checks.count()).toBe(0);
    announce.mockResolvedValueOnce([{ channelId: 1, ok: false }]);
    await task.run();
    await task.run();
    await task.run();
    expect(checkNew).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenCalledTimes(2);

    await add("0002");
    now = new Date(new Date(now).setHours(3)).getTime();
    await forecast.setAttendedHours({ from: 7, to: 21 });
    await task.run();
    expect(checkNew).toHaveBeenCalledTimes(2);
  });

  it("are answered from the farm's own state", async () => {
    await add("0001");
    vi.mocked(forecast.forecast).mockRestore();
    expect(await forecast.checkNew(["hc_0001"])).toBeNull();
  });
});
