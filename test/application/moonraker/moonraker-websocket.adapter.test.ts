import { MoonrakerWebsocketAdapter } from "@/services/moonraker/moonraker-websocket.adapter";

describe(MoonrakerWebsocketAdapter.name, () => {
  function makeAdapter() {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const emitted: { event: string; payload: any }[] = [];
    const eventEmitter = { emitAsync: vi.fn(async (_n: string, e: any) => emitted.push(e)), emit: vi.fn() };
    const config = { get: vi.fn((_k: string, d: any) => d) };
    const adapter = new MoonrakerWebsocketAdapter(
      (() => logger) as any,
      {} as any,
      eventEmitter as any,
      config as any,
      "test",
    );
    (adapter as any).eventEmittingAllowed = true;
    adapter.printerId = 1;
    return { adapter, emitted };
  }

  it("keeps the print state when a partial status update arrives", async () => {
    const { adapter, emitted } = makeAdapter();
    adapter.printerObjects = {
      eventtime: 1,
      status: {
        webhooks: { state: "ready" },
        print_stats: { state: "printing", filename: "a.gcode", print_duration: 10 },
        display_status: { progress: 0.1, message: null },
      } as any,
    };

    // Moonraker sends only what changed
    await (adapter as any).onEventMessage({
      method: "notify_status_update",
      params: [{ print_stats: { print_duration: 20 } }, 2],
    });

    const current = emitted.filter((e) => e.event === "current").at(-1)!.payload;
    expect(current.state.flags).toMatchObject({ operational: true, printing: true });
    expect(current.job.file.name).toBe("a.gcode");
    expect(current.progress.printTime).toBe(20);
  });
});
