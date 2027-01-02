import { FirstLayersTask } from "@/tasks/first-layers.task";

// Made-up printers and files only
describe(FirstLayersTask.name, () => {
  let task: FirstLayersTask;
  let now: number;
  let printers: any[];
  const dispatch = vi.fn();
  const printer = (layer: number | null, over = {}) => ({
    printerId: 1,
    enabled: true,
    online: true,
    state: "printing",
    fileName: "a.gcode",
    layer,
    totalLayers: 80,
    elapsedSeconds: null,
    ...over,
  });
  async function see(...layers: (number | null | object)[]) {
    for (const l of layers) {
      printers = [l !== null && typeof l === "object" ? printer(50, l) : printer(l)];
      now += 10_000;
      await task.run();
    }
  }

  beforeEach(() => {
    now = 1_000_000;
    dispatch.mockReset().mockResolvedValue([{ channelId: 1, ok: true }]);
    task = new FirstLayersTask(
      () => ({ log() {}, warn() {}, error() {}, debug() {} }) as any,
      { listLive: async () => printers } as any,
      { dispatch } as any,
    );
    task.now = () => now;
  });

  it("sends once per print, when two layers are down", async () => {
    await see(null, 0, 1, 2);
    expect(dispatch).not.toHaveBeenCalled();
    await see(3, 4, { state: "paused", layer: 4 }, { online: false, state: "offline", layer: null }, null, 5, 50);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith("print.first_layers", 1, {
      fileName: "a.gcode",
      layer: 3,
      totalLayers: 80,
    });

    // The same file again, with and without the end being seen
    await see({ state: "complete" }, 1, 3);
    expect(dispatch).toHaveBeenCalledTimes(2);
    await see(80, 1, 9);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("is not fooled by the last print's layer, and leaves a print alone that is further along", async () => {
    await see({ state: "idle" }, 80, 80);
    expect(dispatch).not.toHaveBeenCalled();
    await see(0, 3);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await see({ state: "idle" }, 5);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("goes by time when the printer does not name its layers", async () => {
    const at = (minutes: number) => ({ layer: null, elapsedSeconds: minutes * 60 });
    await see(at(0), at(14));
    expect(dispatch).not.toHaveBeenCalled();
    await see(at(15), at(16), at(90));
    expect(dispatch).toHaveBeenCalledTimes(1);
    await see({ state: "idle" }, at(90));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("tries again every minute for a while when nobody could be reached", async () => {
    dispatch.mockRejectedValueOnce(new Error("busy")).mockResolvedValue([{ channelId: 1, ok: false }]);
    await see(2, ...Array(200).fill(4));
    expect(dispatch).toHaveBeenCalledTimes(11);
  });

  it("is done when no channel wants it", async () => {
    dispatch.mockResolvedValue([]);
    await see(2, ...Array(20).fill(3));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
