import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { MoonrakerType } from "@/services/printer-api.interface";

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
});
