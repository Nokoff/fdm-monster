import EventEmitter2 from "eventemitter2";
import { OfflineWatchTask } from "@/tasks/offline-watch.task";

describe(OfflineWatchTask.name, () => {
  let task: OfflineWatchTask;
  let events: EventEmitter2;
  let now: number;
  let printers: any[];
  const dispatch = vi.fn();
  const printer = (state: string, over = {}) => ({
    printerId: 1,
    enabled: true,
    online: state !== "offline",
    state,
    fileName: state === "offline" ? null : "a.gcode",
    progress: state === "offline" ? null : 41.6,
    ...over,
  });
  /** Checks every 10 s for this long with the printer in this state */
  async function pass(seconds: number, ...state: any[]) {
    printers = state;
    for (let s = 0; s < seconds; s += 10) {
      now += 10_000;
      await task.run();
    }
  }

  beforeEach(() => {
    now = 1_000_000;
    events = new EventEmitter2();
    dispatch.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    task = new OfflineWatchTask(
      () => ({ log() {}, warn() {}, error() {}, debug() {} }) as any,
      events,
      { listLive: async () => printers } as any,
      { dispatch } as any,
    );
    task.now = () => now;
  });

  it("sends one message per outage, after two minutes", async () => {
    await pass(20, printer("printing"));
    await pass(110, printer("offline"));
    expect(dispatch).not.toHaveBeenCalled();
    await pass(600, printer("offline"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith("printer.offline", 1, {
      fileName: "a.gcode",
      reason: "Lost contact 2 min ago at 42%. It may have lost power or its network connection.",
    });

    await pass(10, printer("paused"));
    await pass(130, printer("offline"));
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("says nothing about a short outage", async () => {
    await pass(10, printer("printing"));
    await pass(100, printer("offline"));
    await pass(10, printer("printing"));
    await pass(100, printer("offline"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("says nothing about a printer that was not printing", async () => {
    await pass(300, printer("offline"));
    await pass(10, printer("printing"));
    await pass(10, printer("complete"));
    await pass(300, printer("offline"));
    // Cancelled and switched off between two checks
    await pass(10, printer("printing"));
    events.emit("printJob.cancelled", { printerId: 1 });
    await pass(300, printer("offline"));
    // Disabled on purpose, then deleted
    await pass(10, printer("printing"));
    await pass(300, printer("offline", { enabled: false }));
    await pass(300, printer("offline"));
    await pass(10, printer("printing"));
    await pass(10);
    await pass(300, printer("offline"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("tries again each minute while no channel can be reached", async () => {
    dispatch.mockResolvedValue([{ channelId: 1, ok: false }]);
    await pass(10, printer("printing"));
    await pass(170, printer("offline"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    dispatch.mockRejectedValueOnce(new Error("database busy"));
    await pass(10, printer("offline"));
    dispatch.mockResolvedValue([
      { channelId: 1, ok: false },
      { channelId: 2, ok: true },
    ]);
    await pass(600, printer("offline"));
    expect(dispatch).toHaveBeenCalledTimes(3);
  });
});
