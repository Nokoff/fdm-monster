import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { FarmTime } from "@/entities/farm-time.entity";
import { PrintJob } from "@/entities/print-job.entity";
import type { FarmAlertService } from "@/services/farm/farm-alert.service";
import type { FarmRoundService } from "@/services/farm/farm-round.service";
import type { LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import type { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import type { NextPrintService } from "@/services/heartfelt/next-print.service";
import type { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { FarmAlertTask } from "@/tasks/farm-alert.task";
import type { FarmSummaryTask } from "@/tasks/farm-summary.task";

// Made-up printers and orders only
const printer = (printerId: number, over: object = {}) =>
  ({
    printerId,
    name: `P${printerId}`,
    enabled: true,
    online: true,
    state: "printing",
    remainingSeconds: null,
    filaments: [],
    order: null,
    lastPrint: null,
    bedClear: false,
    ...over,
  }) as unknown as LivePrinterDto;
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

describe("the farm's week, rounds and files due", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  let now: number;
  let live: LivePrinterDto[];
  let time: Repository<FarmTime>;
  let rows: Repository<FarmAlert>;
  let summaries: Repository<FarmSummary>;
  let jobs: Repository<PrintJob>;
  let alertTask: FarmAlertTask;
  let summaryTask: FarmSummaryTask;
  const announce = vi.fn();
  const resolve = <T>(token: string) => app.container.resolve<T>(token);
  const events = () => announce.mock.calls.map(([event]) => event);
  const minutes = async (n: number, task: { run(): Promise<void> }, step = 15_000) => {
    for (let i = 0; i < (n * 60_000) / step; i++) {
      now += step;
      await task.run();
    }
  };

  beforeAll(async () => {
    app = await setupTestApp(true);
    const source = resolve<TypeormService>(DITokens.typeormService).getDataSource();
    time = source.getRepository(FarmTime);
    rows = source.getRepository(FarmAlert);
    summaries = source.getRepository(FarmSummary);
    jobs = source.getRepository(PrintJob);
    alertTask = resolve(DITokens.farmAlertTask);
    summaryTask = resolve(DITokens.farmSummaryTask);
  });
  beforeEach(async () => {
    for (const r of [time, rows, summaries, jobs]) await r.clear();
    now = at(6, 10);
    alertTask.now = summaryTask.now = resolve<FarmAlertService>(DITokens.farmAlertService).now = () => now;
    (summaryTask as any).roundSentAt = -Infinity;
    (resolve<FarmRoundService>(DITokens.farmRoundService) as any).cached = null;
    announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    const notifications = resolve<NotificationService>(DITokens.notificationService);
    vi.spyOn(notifications, "announce").mockImplementation(announce);
    vi.spyOn(notifications, "isWanted").mockResolvedValue(true);
    vi.spyOn(resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockImplementation(async () => live);
  });
  afterEach(() => vi.restoreAllMocks());

  it("counts each printer's hours by cause, and leaves out the time it did not watch", async () => {
    live = [printer(1), printer(2, { state: "complete" }), printer(3, { state: "idle", bedClear: true })];
    await minutes(1, alertTask);
    now += 3600_000;
    await minutes(10, alertTask);
    const all = await time.find({ order: { printerId: "ASC" } });
    expect(all.map((t) => [t.day, t.printerId, t.cause])).toEqual([
      ["2026-01-06", 1, "printing"],
      ["2026-01-06", 2, "bed"],
      ["2026-01-06", 3, "no_work"],
    ]);
    // One row per day and cause; up to a minute is still to be saved
    for (const t of all) expect(t.seconds).toBeGreaterThanOrEqual(600 - 15);
    for (const t of all) expect(t.seconds).toBeLessThanOrEqual(13 * 60);
  });

  it("gives this week and last week, and sends last week's report once on Monday", async () => {
    const res = await app.request.get(`${AppConstants.apiRoute}/farm/live/week`).expect(200);
    expect(res.body).toMatchObject({ current: { prints: { finished: 0 }, time: null }, last: { orders: { due: 0 } } });

    live = [];
    await jobs.save(jobs.create({ fileName: "a.gcode", status: "COMPLETED", endedAt: new Date(at(7, 12)) }));
    now = at(12, 9);
    await summaryTask.run();
    await summaryTask.run();
    expect(events().filter((e) => e === "farm.weekly")).toHaveLength(1);
    expect(await summaries.findOneBy({ kind: "weekly" })).toMatchObject({
      title: "📊 Last week (5 Jan to 11 Jan)",
      body: expect.stringContaining("Finished: 1"),
    });
  });

  it("says when it is time for a round, once", async () => {
    vi.spyOn(resolve<NextPrintService>(DITokens.nextPrintService), "nextPrints").mockResolvedValue({
      1: {},
      2: {},
    } as never);
    live = [printer(1, { state: "complete" }), printer(2, { remainingSeconds: 3600 })];
    await summaryTask.run();
    expect(events()).not.toContain("farm.round");
    const url = `${AppConstants.apiRoute}/farm/live/round`;
    expect((await app.request.get(url).expect(200)).body).toHaveProperty("round");

    live = [printer(1, { state: "complete" }), printer(2, { state: "complete" })];
    await minutes(30, summaryTask, 60_000);
    expect(announce.mock.calls.filter(([e]) => e === "farm.round")).toMatchObject([
      ["farm.round", { title: "🚶 Good time for a round: 2 printers", body: "If you go once today: now, for P1, P2." }],
    ]);
  });

  it("sends the plan for a failed print once it has settled, and again when the reprint fails", async () => {
    live = [printer(1)];
    const unit = {
      ref: "ORD-0001-1",
      printStatus: "failed" as string,
      stage: "printing",
      fileState: "ready",
      jobStatus: null,
      removed: false,
      sentToPrinterId: null,
      filaments: [],
    };
    const sync = resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService);
    vi.spyOn(sync, "isConfigured").mockReturnValue(true);
    vi.spyOn(sync, "listOrders").mockImplementation(
      async () => [{ id: "hc_0001", number: "0001", status: "paid", shipBy: "2026-01-08", units: [unit] }] as never,
    );
    vi.spyOn(resolve<NextPrintService>(DITokens.nextPrintService), "nextPrints").mockResolvedValue({
      1: { ref: unit.ref, expectedStart: new Date(at(6, 15)).toISOString(), expectedEnd: null },
    } as never);
    // It goes by the real clock
    vi.spyOn(resolve<OrderForecastService>(DITokens.orderForecastService), "forecast").mockResolvedValue({
      at: "",
      workingPrinters: 1,
      orders: [],
      filesDue: [],
      reprints: [],
    });
    const sent = () => announce.mock.calls.filter(([e]) => e === "orders.reprint");
    await minutes(1, alertTask);
    expect(sent()).toEqual([]);
    await minutes(5, alertTask);
    expect(sent()).toHaveLength(1);
    expect(sent()[0][1]).toMatchObject({
      title: "🔁 ORD-0001-1 failed: print it again",
      body: "Next on P1, start about 15:00. Order #0001 still makes its ship-by date, Thu 8 Jan",
    });

    unit.printStatus = "printing";
    await minutes(20, alertTask);
    unit.printStatus = "failed";
    await minutes(5, alertTask);
    expect(sent()).toHaveLength(2);
  });

  it("tells once per order that its file must be ready soon, when that lasts", async () => {
    live = [printer(1)];
    const due = {
      orderId: "hc_0001",
      orderNumber: "0001",
      express: false,
      shipBy: "2026-01-07",
      readyBy: new Date(at(6, 14)).toISOString(),
      units: [{ ref: "ORD-0001-1", stageLabel: "Awaiting approval" }],
    };
    let filesDue = [due];
    vi.spyOn(resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService), "isConfigured").mockReturnValue(true);
    vi.spyOn(resolve<OrderForecastService>(DITokens.orderForecastService), "forecast").mockImplementation(async () => ({
      at: "",
      workingPrinters: 1,
      orders: [],
      filesDue,
      reprints: [],
    }));
    const sent = () => announce.mock.calls.filter(([e]) => e === "orders.file_due");
    await minutes(9, alertTask);
    expect(sent()).toEqual([]);
    await minutes(5, alertTask);
    expect(sent()).toHaveLength(1);
    expect(sent()[0][1]).toMatchObject({
      title: "📄 Order #0001 needs its print file soon",
      body: "Ready to print by 14:00 to make its ship-by date, Wed 7 Jan. Now: ORD-0001-1 Awaiting approval",
    });
    const open = (await app.request.get(`${AppConstants.apiRoute}/farm/live/alerts`).expect(200)).body.alerts;
    expect(open).toContainEqual(expect.objectContaining({ id: "order:hc_0001:file-due:2026-01-07" }));

    // Gone and back: the same thing, already told
    filesDue = [];
    await minutes(5, alertTask);
    filesDue = [due];
    await minutes(15, alertTask);
    expect(await rows.countBy({ key: "order:hc_0001:file-due:2026-01-07" })).toBe(2);
    expect(sent()).toHaveLength(1);
  });
});
