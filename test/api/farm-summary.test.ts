import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { DITokens } from "@/container.tokens";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { PrintJob } from "@/entities/print-job.entity";
import type { FarmAiService } from "@/services/farm-ai/farm-ai.service";
import type { LivePrinterDto, LiveStatusService } from "@/services/farm/live-status.service";
import type { NotificationService } from "@/services/notifications/notification.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { FarmSummaryTask } from "@/tasks/farm-summary.task";

// Made-up printers only
const printer = (printerId: number, over: object = {}) =>
  ({
    printerId,
    name: `Printer ${printerId}`,
    enabled: true,
    online: true,
    state: "printing",
    remainingSeconds: null,
    filaments: [],
    order: null,
    lastPrint: null,
    ...over,
  }) as unknown as LivePrinterDto;

describe("farm summary", () => {
  let task: FarmSummaryTask;
  let rows: Repository<FarmSummary>;
  let jobs: Repository<PrintJob>;
  let now: number;
  let live: LivePrinterDto[];
  let resolve: <T>(token: string) => T;
  const announce = vi.fn();
  const advice = vi.fn();
  const isWanted = vi.fn();
  const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

  beforeAll(async () => {
    const app = await setupTestApp(true);
    resolve = (token) => app.container.resolve(token);
    task = resolve(DITokens.farmSummaryTask);
    const source = resolve<TypeormService>(DITokens.typeormService).getDataSource();
    rows = source.getRepository(FarmSummary);
    jobs = source.getRepository(PrintJob);
  });
  beforeEach(async () => {
    await rows.clear();
    await jobs.clear();
    task.now = () => now;
    now = at(5, 7);
    live = [printer(1), printer(2, { state: "complete", fileName: "a.gcode" })];
    announce.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    vi.spyOn(resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockImplementation(async () => live);
    vi.spyOn(resolve<NotificationService>(DITokens.notificationService), "announce").mockImplementation(announce);
    vi.spyOn(resolve<NotificationService>(DITokens.notificationService), "isWanted").mockImplementation(isWanted);
    vi.spyOn(resolve<FarmAiService>(DITokens.farmAiService), "advice").mockImplementation(advice);
    // The weekly report and the best round have tests of their own (farm-week.test.ts)
    isWanted.mockReset().mockImplementation(async (event) => event !== "farm.weekly" && event !== "farm.round");
    advice.mockReset().mockResolvedValue(null);
  });
  afterEach(() => vi.restoreAllMocks());

  const ended = (status: string, endedAt: number) =>
    jobs.save(
      jobs.create({ fileName: "a.gcode", printerName: "Printer 2", status: status as any, endedAt: new Date(endedAt) }),
    );

  it("sends each summary once, counting prints since the one before", async () => {
    await ended("COMPLETED", at(5, 3));
    await task.run();
    now += 60_000;
    await task.run();
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce.mock.calls[0][0]).toBe("farm.morning");
    expect(announce.mock.calls[0][1]).toMatchObject({
      title: "☀️ Morning: 1 of 2 printing, 1 thing to do",
      body: expect.stringMatching(/Clear the bed: Printer 2[^]*1 finished$/),
    });

    await ended("FAILED", at(5, 12));
    now = at(5, 20);
    await task.run();
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce.mock.calls[1][0]).toBe("farm.evening");
    expect(announce.mock.calls[1][1].body).toMatch(/Since 07:00: 1 failed \(Printer 2\)$/);
    expect(await rows.count()).toBe(2);
  });

  it("tells in the evening how the night goes, and not in the morning", async () => {
    live = [printer(1, { remainingSeconds: 10.5 * 3600 })];
    await task.run();
    now = at(5, 20);
    await task.run();
    expect(announce.mock.calls[0][1].body).not.toContain("Tonight");
    expect(announce.mock.calls[1][1].body).toBe("Tonight:\n• Printer 1: prints until 06:30");
  });

  it("tries again until someone got it", async () => {
    announce.mockResolvedValue([{ channelId: 1, ok: false }]);
    await task.run();
    expect(await rows.count()).toBe(0);
    announce.mockResolvedValue([{ channelId: 1, ok: true }]);
    now += 60_000;
    await task.run();
    expect(await rows.find()).toMatchObject([{ kind: "morning", dueAt: new Date(at(5, 7)), sentAt: new Date(now) }]);
  });

  it("puts Claude's advice last, asking once however often it is sent again", async () => {
    // Each planned moment gets its own advice, so not one another test used
    now = at(6, 7);
    advice.mockResolvedValue("Claude's advice:\n- Clear Printer 2 first");
    announce.mockResolvedValue([{ channelId: 1, ok: false }]);
    await task.run();
    now += 60_000;
    await task.run();
    expect(advice.mock.calls).toEqual([["morning"]]);
    expect(announce.mock.calls[1][1].body).toMatch(
      /Clear the bed: Printer 2[^]*\n\nClaude's advice:\n- Clear Printer 2 first$/,
    );

    // By now it may be about a bed that is long clear
    now += 30 * 60_000;
    announce.mockResolvedValue([{ channelId: 1, ok: true }]);
    await task.run();
    expect(advice).toHaveBeenCalledTimes(1);
    expect(announce.mock.calls[2][1].body).not.toContain("Claude");
  });

  it("does not ask for advice nobody would get, or twice while waiting for it", async () => {
    now = at(7, 7);
    isWanted.mockResolvedValue(false);
    await task.run();
    expect(advice).not.toHaveBeenCalled();
    expect(await rows.count()).toBe(0);

    isWanted.mockResolvedValue(true);
    let finish!: (text: string | null) => void;
    advice.mockReturnValue(new Promise((r) => (finish = r)));
    const first = task.run();
    await vi.waitFor(() => expect(advice).toHaveBeenCalled());
    await task.run();
    finish(null);
    await first;
    expect(advice).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("sends nothing on a quiet day, also when a print starts just after", async () => {
    live = [printer(1, { state: "idle" })];
    await task.run();
    live = [printer(1)];
    now += 60_000;
    await task.run();
    expect(announce).not.toHaveBeenCalled();
    expect(await rows.find()).toMatchObject([{ sentAt: null }]);
  });
});
