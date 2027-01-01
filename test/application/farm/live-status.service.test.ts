import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { BambuMqttAdapter } from "@/services/bambu/bambu-mqtt.adapter";
import { BambuType, MoonrakerType } from "@/services/printer-api.interface";

const answer = () =>
  new Response(JSON.stringify({ result: { status: { print_stats: { state: "standby", filename: "" } } } }));

function makeService() {
  const printers = [1, 2].map((id) => ({ id, name: `U1 ${id}`, printerType: MoonrakerType, enabled: true }));
  const service = new LiveStatusService(
    () => ({ log() {}, warn() {}, error() {}, debug() {} }) as any,
    { getDataSource: () => ({ getRepository: () => ({ find: async () => [] }) }) } as any,
    {
      listCachedPrinters: async () => printers,
      getLoginDtoAsync: async (id: number) => ({ printerURL: `http://printer-${id}`, apiKey: "" }),
    } as any,
    {} as any,
    { describeFile: async () => null } as any,
    { learned: async () => ({ models: [], figurineSeconds: null }) } as any,
  );
  service.waitBudgetMs = 50;
  return service;
}

/** Printer 2 answers only when the test says so */
function stubPrinters() {
  const silent: { resolve: (r: Response) => void; reject: (e: Error) => void }[] = [];
  const fetchMock = vi.fn((url: string) =>
    url.startsWith("http://printer-2")
      ? new Promise<Response>((resolve, reject) => silent.push({ resolve, reject }))
      : Promise.resolve(answer()),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { silent, fetchMock };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe(LiveStatusService.name, () => {
  afterEach(() => vi.unstubAllGlobals());

  it("answers without waiting for a silent printer, and asks it only once at a time", async () => {
    const { fetchMock } = stubPrinters();
    const service = makeService();

    for (let i = 0; i < 2; i++) {
      const [first, second] = await service.listLive();
      expect(first).toMatchObject({ state: "idle", online: true, error: null });
      expect(second).toMatchObject({ online: false, error: "Printer not responding" });
    }
    expect(fetchMock.mock.calls.filter(([url]) => url.startsWith("http://printer-2"))).toHaveLength(1);
  });

  it("shows the failure, then the printer again once it answers", async () => {
    const { silent } = stubPrinters();
    const service = makeService();
    await service.listLive();

    silent[0].reject(new Error("timed out"));
    await tick();
    expect((await service.listLive())[1]).toMatchObject({ online: false, error: "timed out" });

    silent[1].resolve(answer());
    await tick();
    expect((await service.listLive())[1]).toMatchObject({ state: "idle", online: true, error: null });
  });

  it("remembers what a printer was printing when it drops offline, until it is back", async () => {
    const service = makeService();
    let stats: object | null = { state: "printing", filename: "a.gcode" };
    vi.stubGlobal("fetch", async () => {
      if (!stats) throw new Error("fetch failed");
      return new Response(
        JSON.stringify({ result: { status: { print_stats: stats, virtual_sdcard: { progress: 0.4 } } } }),
      );
    });
    const first = async () => (await service.listLive())[0];
    expect(await first()).toMatchObject({ state: "printing", lastPrint: null });

    stats = null;
    await first();
    expect(await first()).toMatchObject({ online: false, fileName: null, lastPrint: { fileName: "a.gcode" } });

    stats = { state: "complete", filename: "a.gcode" };
    await first();
    await tick();
    expect(await first()).toMatchObject({ state: "complete", lastPrint: null });
    stats = null;
    await first();
    expect(await first()).toMatchObject({ online: false, lastPrint: null });
  });

  it("keeps a printer's last answer through one slow reply, but not for long", async () => {
    const { silent } = stubPrinters();
    const service = makeService();
    const first = service.listLive();
    await tick();
    silent[0].resolve(answer());
    expect((await first)[1]).toMatchObject({ online: true });

    expect((await service.listLive())[1]).toMatchObject({ online: true, error: null });

    service.staleAfterMs = 0;
    await tick();
    expect((await service.listLive())[1]).toMatchObject({ online: false, error: "Printer not responding" });
  });

  it("asks again soon for the slicer data of a file Klipper has not read yet", async () => {
    let scanned = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/metadata")
          ? new Response(JSON.stringify({ result: scanned ? { estimated_time: 3600 } : {} }))
          : new Response(
              JSON.stringify({ result: { status: { print_stats: { state: "printing", filename: "a.gcode" } } } }),
            ),
      ),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const service = makeService();
      expect((await service.listLive())[0].remainingSeconds).toBeNull();
      scanned = true;
      vi.setSystemTime(Date.now() + 30_000);
      expect((await service.listLive())[0].remainingSeconds).toBe(3600);
    } finally {
      vi.useRealTimers();
    }
  });

  it("corrects the time left by what prints on the printer's model really take", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const status = { print_stats: { state: "printing", filename: "a.gcode" }, virtual_sdcard: { progress: 0.5 } };
        const result = url.includes("/metadata") ? { estimated_time: 36_000 } : { status };
        return new Response(JSON.stringify({ result }));
      }),
    );
    const service = makeService();
    Object.assign(service as any, {
      farmStateRepository: { find: async () => [{ printerId: 1, printerModel: "Snapmaker U1" }] },
      printTimeService: {
        learned: async () => ({ models: [{ model: "Snapmaker U1", factor: 1.2, prints: 9 }], figurineSeconds: null }),
      },
    });
    // The second printer's model is not set: the slicer's time stands
    expect((await service.listLive()).map((p) => p.remainingSeconds)).toEqual([21_600, 18_000]);
  });

  it("says why Moonraker refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"message":"Klippy Host not connected"}}', { status: 503 })),
    );
    expect((await makeService().listLive())[0]).toMatchObject({ online: false, error: "Klippy Host not connected" });
  });

  it("frees a failed Bambu printer once its bed is marked clear", async () => {
    const service = makeService();
    const failed = { gcode_state: "FAILED", print_error: 0x03008016, subtask_name: "Benchy" };
    let states: any[] = [];
    Object.assign(service as any, {
      printerCache: { listCachedPrinters: async () => [{ id: 1, name: "P1S", printerType: BambuType, enabled: true }] },
      printerSocketStore: { getPrinterSocket: () => ({ getLiveState: () => failed }) },
      farmStateRepository: { find: async () => states },
    });
    expect((await service.listLive())[0]).toMatchObject({ state: "error", bedClear: false });
    states = [{ printerId: 1, bedClear: true }];
    expect((await service.listLive())[0]).toMatchObject({ state: "idle", stateText: null });
  });
});

describe("a Bambu printer that dropped off the network", () => {
  it("keeps its last report through a short drop only", () => {
    const adapter = new BambuMqttAdapter({} as any, () => ({}) as any, {} as any) as any;
    adapter.lastState = { gcode_state: "RUNNING" };
    expect(adapter.getLiveState()).toEqual({ gcode_state: "RUNNING" });
    adapter.disconnectedAt = Date.now() - 5_000;
    expect(adapter.getLiveState()).not.toBeNull();
    adapter.disconnectedAt = Date.now() - 60_000;
    expect(adapter.getLiveState()).toBeNull();
  });
});
