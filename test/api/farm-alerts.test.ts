import { IsNull, type Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmAlertService } from "@/services/farm/farm-alert.service";
import type { LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import type { HeartfeltStatusService } from "@/services/heartfelt/heartfelt-status.service";
import type { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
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
      resolve(DITokens.heartfeltStatusService),
      resolve(DITokens.orderForecastService),
      resolve(DITokens.nextPrintService),
      resolve(DITokens.databaseBackupService),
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
    (task as any).retryAt = (task as any).silentRetryAt = (task as any).remindRetryAt = 0;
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

  describe("a stalled print", () => {
    const at = (progress: number) => [printer(1, { progress, layer: 5 }), printer(2, { state: "idle" })];

    it("is reported once, also at night, and is one row from when it last moved", async () => {
      now = new Date(2026, 0, 5, 23).getTime();
      live = at(41);
      await seconds(60);
      live = at(42);
      const moved = now + 15_000;
      await seconds(1800);
      expect(announce).not.toHaveBeenCalled();
      await seconds(3600);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0]).toMatchObject([
        "farm.silent_failure",
        { title: "🐌 Printer 1: print not moving", urgent: true, printerId: 1 },
      ]);
      expect(announce.mock.calls[0][1].body).toMatch(/^No progress since 23:01, at 42%, layer 5\n/);
      expect(await rows.find()).toMatchObject([{ key: "1:stalled", printerId: 1, startedAt: new Date(moved) }]);

      const [shown] = await (task as any).farmAlertService.listLive();
      expect(shown.alerts).toMatchObject([{ id: "1:stalled", since: new Date(moved).toISOString() }]);
      live = at(43);
      await seconds(120);
      expect((await rows.find())[0].endedAt).not.toBeNull();
    });

    it("is tried again until a channel took it", async () => {
      announce.mockResolvedValue([{ channelId: 1, ok: false }]);
      live = at(42);
      await seconds(1830);
      expect(announce).toHaveBeenCalledTimes(1);
      await seconds(30);
      expect(announce).toHaveBeenCalledTimes(1);
      announce.mockResolvedValue([{ channelId: 1, ok: true }]);
      await seconds(600);
      expect(announce).toHaveBeenCalledTimes(2);
    });

    it("starts its clock again after a restart", async () => {
      live = at(42);
      await seconds(1500);
      restart();
      await seconds(1500);
      expect(await rows.count()).toBe(0);
    });
  });

  describe("the website link", () => {
    let lastSuccessAt: Date | null;
    let lastError: string | null;
    let missing: { ref: string; version: number; error: string | null }[];
    let stuck: { waiting: number; since: number; error: string | null } | null;
    const MINUTES = 60;
    /** Time passes while the orders keep coming */
    const healthy = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        lastSuccessAt = new Date(now);
        await seconds(60);
      }
    };
    const open = async () => (await rows.findBy({ endedAt: IsNull() })).map((r) => r.key).sort();

    beforeEach(() => {
      const sync = resolve<HeartfeltSyncService>(DITokens.heartfeltSyncService);
      const status = resolve<HeartfeltStatusService>(DITokens.heartfeltStatusService);
      lastSuccessAt = new Date(now);
      lastError = null;
      missing = [];
      stuck = null;
      vi.spyOn(sync, "isConfigured").mockReturnValue(true);
      vi.spyOn(sync, "getState").mockImplementation(async () => ({ lastSuccessAt, lastError, palette: [] }) as any);
      vi.spyOn(sync, "missingFiles").mockImplementation(async () => missing);
      vi.spyOn(status, "stuck").mockImplementation(async () => stuck);
    });

    it("sends one alert when nothing gets through, and lets the rest catch up afterwards", async () => {
      await healthy(10);
      const since = lastSuccessAt!;
      lastError = "fetch failed";
      stuck = { waiting: 2, since: now, error: "fetch failed" };
      missing = [{ ref: "ORD-0001-1", version: 1, error: "fetch failed" }];
      await seconds(28 * MINUTES);
      expect(await open()).toEqual([]);
      await seconds(30 * MINUTES);
      expect(await open()).toEqual(["farm:orders-stale"]);
      expect((await rows.find())[0].startedAt).toEqual(since);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0][1]).toMatchObject({ title: "⚠️ Website orders not arriving" });
      expect(announce.mock.calls[0][1].body).toContain("None since 10:09: cannot be reached");

      lastError = null;
      await healthy(20);
      expect(await open()).toEqual([]);
      missing = [];
      await healthy(20);
      expect(await open()).toEqual(["farm:status-stuck"]);
    });

    it("waits for the working hours", async () => {
      await healthy(10);
      now = new Date(2026, 0, 5, 23).getTime();
      await seconds(5 * MINUTES);
      expect(await open()).toEqual(["farm:orders-stale"]);
      expect(announce).not.toHaveBeenCalled();
      now = new Date(2026, 0, 6, 8).getTime();
      await seconds(15);
      expect(announce).toHaveBeenCalledTimes(1);
    });

    it("gives the farm time to catch up after a start", async () => {
      lastSuccessAt = new Date(now - 10 * 3600_000);
      await seconds(4 * MINUTES);
      await healthy(40);
      expect(await rows.count()).toBe(0);
    });

    it("keeps an alert through a restart, without a second message", async () => {
      await seconds(40 * MINUTES);
      expect(announce).toHaveBeenCalledTimes(1);
      restart();
      await seconds(3 * 3600);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(await rows.find()).toMatchObject([{ key: "farm:orders-stale", endedAt: null }]);
    });

    it("names the units whose files fail, through retries and a restart", async () => {
      missing = [{ ref: "ORD-0001-1", version: 1, error: "Download returned HTTP 404" }];
      await healthy(20);
      missing = [{ ref: "ORD-0001-1", version: 1, error: null }];
      await healthy(1);
      missing = [{ ref: "ORD-0001-1", version: 1, error: "Download returned HTTP 404" }];
      await healthy(8);
      expect(await rows.count()).toBe(0);
      await healthy(5);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0][1].body).toContain("ORD-0001-1: not found (HTTP 404)");
      restart();
      await healthy(10);
      expect(await rows.find()).toMatchObject([{ key: "farm:files-failed", endedAt: null }]);
      missing = [];
      await healthy(3);
      expect(await open()).toEqual([]);
      expect(announce).toHaveBeenCalledTimes(1);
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
      settings: { lowUseBelow: 50, lowUseMinutes: 10, remindMinutes: 30 },
    });

    expect((await app.request.put(url).send({ lowUseBelow: 25 })).body.settings).toEqual({
      lowUseBelow: 25,
      lowUseMinutes: 10,
      remindMinutes: 30,
    });
    expect((await app.request.put(url).send({ lowUseBelow: 101 })).statusCode).toBe(400);
    expect((await app.request.put(url).send({})).statusCode).toBe(400);
    await app.request.put(url).send({ lowUseBelow: 50 });
  });

  describe("snoozing", () => {
    const post = (path: string, body: object) => app.request.post(`${url}/${path}`).send(body);
    const KEY = "1:pause-printer:Runout";

    it("puts an alert off everywhere with why, and sends no reminder until the time is over", async () => {
      const service = restart();
      live = [printer(1, PAUSED), printer(2)];
      await seconds(60);
      expect(await service.snooze(KEY, "hour", "Waiting for a part", "someone")).toMatchObject({
        reason: "Waiting for a part",
        by: "someone",
        until: new Date(now + 3600_000).toISOString(),
      });
      expect((await service.listLive())[0].alerts[0].snooze?.reason).toBe("Waiting for a part");
      await seconds(50 * 60);
      expect(announce).not.toHaveBeenCalled();
      // A restart does not forget it
      const again = restart();
      await seconds(60);
      expect((await again.listOpen())[0].snooze).not.toBeNull();
      await seconds(15 * 60);
      expect((await again.listOpen())[0].snooze).toBeNull();
      expect(announce).toHaveBeenCalledTimes(1);
    });

    it("reminds again after a snooze, also of what it reminded of before", async () => {
      const service = restart();
      live = [printer(1, PAUSED)];
      await seconds(31 * 60);
      expect(announce).toHaveBeenCalledTimes(1);
      await service.snooze(KEY, "4hours", "Later", null);
      await seconds(3 * 3600);
      expect(announce).toHaveBeenCalledTimes(1);
      await seconds(3600 + 60);
      expect(announce).toHaveBeenCalledTimes(2);
    });

    it("ends when the alert is over, and can be undone", async () => {
      const service = restart();
      live = [printer(1, { state: "complete", bedClear: false }), printer(2)];
      await seconds(15);
      const [bed] = await service.listOpen();
      await service.snooze(bed.id, "cleared", "Made-up reason", null);
      expect((await service.listOpen())[0].snooze).toMatchObject({ until: null });
      live = [printer(1), printer(2)];
      await seconds(120);
      live = [printer(1, { state: "complete", bedClear: false }), printer(2)];
      await seconds(15);
      expect((await service.listOpen())[0].snooze).toBeNull();

      await service.snooze(bed.id, "opening", "Tomorrow", null);
      expect((await service.listOpen())[0].snooze!.until).toBe(new Date(2026, 0, 6, 7).toISOString());
      await service.endSnooze(bed.id);
      expect((await service.listOpen())[0].snooze).toBeNull();
    });

    it("is there over the API, with limits", async () => {
      const service = resolve<FarmAlertService>(DITokens.farmAlertService);
      live = [printer(1, { state: "error", stateText: "Heater fault" })];
      const [alert] = (await app.request.get(url).expect(200)).body.alerts;
      expect(alert).toMatchObject({ severity: "critical", snooze: null });
      await post("snooze", { id: alert.id, for: "cleared", reason: "x" }).expect(400);
      await post("snooze", { id: alert.id, for: "hour", reason: " " }).expect(400);
      await post("snooze", { id: alert.id, for: "month", reason: "x" }).expect(400);
      await post("snooze", { id: "9:gone", for: "hour", reason: "x" }).expect(404);
      const { snooze } = (await post("snooze", { id: alert.id, for: "week", reason: "Part ordered" }).expect(200)).body;
      expect(snooze.reason).toBe("Part ordered");
      expect((await app.request.get(url).expect(200)).body.alerts[0].snooze).toEqual(snooze);
      await post("unsnooze", { id: alert.id }).expect(200);
      expect((await service.listOpen())[0].snooze).toBeNull();
    });
  });

  describe("reminders", () => {
    const reminders = () => announce.mock.calls.filter(([e]) => e === "farm.reminder").map(([, m]) => m);

    it("come once about a printer that still waits", async () => {
      live = [printer(1, PAUSED), printer(2, { state: "complete", bedClear: false })];
      await seconds(29 * 60);
      expect(reminders()).toEqual([]);
      announce.mockResolvedValueOnce([{ channelId: 1, ok: false }]);
      await seconds(20 * 60);
      expect(reminders()).toHaveLength(2);
      expect(reminders()[1]).toMatchObject({
        title: "⏰ Printer 1 still waits for someone, since 10:00",
        body: "Paused by the printer: Runout\nSort it out at the printer (e.g. load filament), then resume.",
        printerId: 1,
        offer: "resume",
        urgent: true,
      });
      await seconds(3 * 3600);
      restart();
      await seconds(3600);
      expect(reminders()).toHaveLength(2);

      // Solved, and stopped again: a new one
      live = [printer(1)];
      await seconds(120);
      live = [printer(1, PAUSED)];
      await seconds(31 * 60);
      expect(reminders()).toHaveLength(3);
    });

    it("name several printers in one message, never what an offline one was printing", async () => {
      const lastPrint = { seenAt: new Date(now).toISOString(), fileName: "Made-up Name.gcode", progress: 10 };
      live = [printer(1, PAUSED), printer(2, { ...OFFLINE, lastPrint: { ...lastPrint, remainingSeconds: null } })];
      await seconds(31 * 60);
      expect(reminders()).toHaveLength(1);
      expect(reminders()[0].title).toBe("⏰ 2 printers still wait for someone");
      expect(reminders()[0].body).toBe(
        "Printer 1, since 10:00: Paused by the printer: Runout\nPrinter 2, since 10:00: Offline during a print",
      );
    });

    it("wait for working hours, and can be switched off or set", async () => {
      now = new Date(2026, 0, 5, 22).getTime();
      live = [printer(1, PAUSED)];
      await seconds(8 * 3600);
      expect(reminders()).toEqual([]);
      await seconds(2 * 3600);
      expect(reminders()).toHaveLength(1);

      const { settings } = (await app.request.put(url).send({ remindMinutes: 0 }).expect(200)).body;
      expect(settings.remindMinutes).toBe(0);
      live = [printer(1, { state: "error", stateText: "Heater fault" })];
      await seconds(3600);
      expect(reminders()).toHaveLength(1);
      await app.request.put(url).send({ remindMinutes: 30 }).expect(200);
      await seconds(60);
      expect(reminders()).toHaveLength(2);
      await app.request.put(url).send({}).expect(400);
    });
  });
});
