import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmAlertService } from "@/services/farm/farm-alert.service";
import type { LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import type { PrintQueueService } from "@/services/print-queue.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { FarmAlertTask } from "@/tasks/farm-alert.task";

// Made-up printers only
const printer = (printerId: number, over: object = {}) =>
  ({
    printerId,
    name: `Printer ${printerId}`,
    enabled: true,
    online: true,
    state: "printing",
    stateText: null,
    stateMessage: null,
    error: null,
    order: null,
    lastPrint: null,
    fileName: "a.gcode",
    ...over,
  }) as unknown as LivePrinterDto;
const PAUSED = { state: "paused", stateMessage: "Runout" };
const OFFLINE = { online: false, state: "offline" };

describe("farm alerts", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  let task: FarmAlertTask;
  let rows: Repository<FarmAlert>;
  let now: number;
  let live: LivePrinterDto[];
  let queued: number;
  const announce = vi.fn();
  const url = `${AppConstants.apiRoute}/farm/live/alerts`;

  const resolve = <T>(token: string) => app.container.resolve<T>(token);
  /** A service with nothing in memory, as after a server restart */
  const restart = () => {
    const service = new FarmAlertService(
      resolve(DITokens.typeormService),
      resolve(DITokens.liveStatusService),
      resolve(DITokens.heartfeltSyncService),
      resolve(DITokens.printQueueService),
      resolve(DITokens.powerLossResumeService),
    );
    service.now = () => now;
    (task as any).farmAlertService = service;
    return service;
  };
  const seconds = async (n: number) => {
    for (let i = 0; i < n; i += 15) {
      now += 15_000;
      await task.run();
    }
  };

  beforeAll(async () => {
    app = await setupTestApp(true);
    task = resolve(DITokens.farmAlertTask);
    rows = resolve<TypeormService>(DITokens.typeormService).getDataSource().getRepository(FarmAlert);
  });

  beforeEach(async () => {
    await rows.clear();
    now = new Date(2026, 0, 5, 10).getTime();
    task.now = () => now;
    (task as any).retryAt = 0;
    live = [printer(1), printer(2)];
    queued = 0;
    announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    vi.spyOn(resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockImplementation(async () => live);
    vi.spyOn(resolve<PrintQueueService>(DITokens.printQueueService), "getGlobalQueuePaged").mockImplementation(
      async () => [[], queued],
    );
    vi.spyOn(resolve<NotificationService>(DITokens.notificationService), "announce").mockImplementation(announce);
    restart();
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps when an issue started and ended, as one row through a flicker", async () => {
    live = [printer(1, PAUSED), printer(2)];
    const started = now + 15_000;
    await seconds(60);
    live = [printer(1), printer(2)];
    await seconds(30);
    live = [printer(1, PAUSED), printer(2)];
    await seconds(30);
    expect(await rows.find()).toMatchObject([{ key: "1:pause-printer:Runout", detail: "Runout", endedAt: null }]);
    const lastSeen = now;
    live = [printer(1), printer(2)];
    await seconds(120);
    const [row] = await rows.find();
    expect([row.startedAt.getTime(), row.endedAt!.getTime()]).toEqual([started, lastSeen]);

    // Again later: a new occurrence
    live = [printer(1, PAUSED), printer(2)];
    await seconds(15);
    expect(await rows.count()).toBe(2);
  });

  it("goes on after a restart, and holds a pause while its printer is offline", async () => {
    live = [printer(1, PAUSED), printer(2)];
    await seconds(30);
    restart();
    live = [printer(1, OFFLINE), printer(2)];
    await seconds(300);
    live = [printer(1, PAUSED), printer(2)];
    await seconds(120);
    const all = await rows.find({ order: { id: "ASC" } });
    expect(all.map((r) => [r.key, !!r.endedAt])).toEqual([
      ["1:pause-printer:Runout", false],
      ["1:offline", true],
    ]);
  });

  it("does not record a printer that drops off for a moment", async () => {
    live = [printer(1, OFFLINE), printer(2)];
    await seconds(15);
    live = [printer(1), printer(2)];
    await seconds(120);
    expect(await rows.count()).toBe(0);
  });

  describe("low utilisation", () => {
    const IDLE = { state: "complete" };
    beforeEach(() => {
      live = [printer(1), printer(2, IDLE), printer(3, OFFLINE)];
      queued = 4;
    });
    const row = () => rows.findOneByOrFail({ key: "farm:low-utilisation" });

    it("reports idle printers once they stood still for 10 minutes, then leaves it for a while", async () => {
      const since = now + 15_000;
      await seconds(600);
      expect(announce).not.toHaveBeenCalled();
      await seconds(60);
      expect(announce).toHaveBeenCalledTimes(1);
      const [event, message] = announce.mock.calls[0];
      expect(event).toBe("farm.low_use");
      expect(message.title).toContain("1 of 3 printers printing, 4 waiting");
      expect(message.body).toBe("Printer 2: clear the bed\nPrinter 3: offline");
      expect((await row()).startedAt.getTime()).toBe(since);

      live = [printer(1), printer(2), printer(3)];
      await seconds(120);
      live = [printer(1), printer(2, IDLE), printer(3, OFFLINE)];
      await seconds(1800);
      expect(announce).toHaveBeenCalledTimes(1);
    });

    it("stays quiet with nothing waiting, and with the whole farm off", async () => {
      queued = 0;
      await seconds(900);
      expect(await rows.countBy({ key: "farm:low-utilisation" })).toBe(0);
      queued = 4;
      live = live.map((p) => ({ ...p, ...OFFLINE }) as LivePrinterDto);
      await seconds(900);
      expect(announce).not.toHaveBeenCalled();
    });

    it("waits for the morning, and tries again until someone got it", async () => {
      now = new Date(2026, 0, 5, 23).getTime();
      await seconds(900);
      expect(announce).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ notifiedAt: null });
      now = new Date(2026, 0, 6, 8).getTime();
      announce.mockResolvedValue([{ channelId: 1, ok: false }]);
      await seconds(15);
      expect(announce).toHaveBeenCalledTimes(1);
      announce.mockResolvedValue([{ channelId: 1, ok: true }]);
      await seconds(120);
      expect(announce).toHaveBeenCalledTimes(2);
      expect((await row()).notifiedAt).not.toBeNull();
    });
  });

  it("serves the alerts with since when, per printer and all together, and the settings", async () => {
    const service = resolve<FarmAlertService>(DITokens.farmAlertService);
    vi.spyOn(service, "now").mockImplementation(() => now);
    live = [printer(1, PAUSED), printer(2)];
    const since = new Date(now).toISOString();
    const page = await app.request.get(`${AppConstants.apiRoute}/farm/live`);
    expect(page.body.map((p: any) => p.alerts.map((a: any) => [a.id, a.since]))).toEqual([
      [["1:pause-printer:Runout", since]],
      [],
    ]);
    now += 5000;
    const all = await app.request.get(url);
    expect(all.body).toMatchObject({
      alerts: [{ title: "Paused by the printer", since }],
      settings: { lowUseBelow: 50, lowUseMinutes: 10 },
    });

    expect((await app.request.put(url).send({ lowUseBelow: 25 })).body.settings).toEqual({
      lowUseBelow: 25,
      lowUseMinutes: 10,
    });
    expect((await app.request.put(url).send({ lowUseBelow: 101 })).statusCode).toBe(400);
    expect((await app.request.put(url).send({})).statusCode).toBe(400);
    await app.request.put(url).send({ lowUseBelow: 50 });
  });
});
