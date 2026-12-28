import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { MoonrakerWebsocketAdapter } from "@/services/moonraker/moonraker-websocket.adapter";
import { PrinterSocketStore } from "@/state/printer-socket.store";

const status = { webhooks: { state: "ready" }, print_stats: { state: "standby", filename: "" } };

/** A Moonraker websocket that answers identify; `silent` sends nothing afterwards */
async function startServer() {
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/websocket" });
  let connections = 0;
  wss.on("connection", (ws) => {
    connections++;
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { connection_id: connections } }));
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notify_proc_stat_update", params: [{}] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    wss,
    connections: () => connections,
    close: async () => {
      wss.clients.forEach((c) => c.terminate());
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("Moonraker reconnecting", () => {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let server: Awaited<ReturnType<typeof startServer>>;
  let adapter: MoonrakerWebsocketAdapter;
  let store: PrinterSocketStore;
  const client = {
    getApiVersion: vi.fn(),
    postSubscribePrinterObjects: vi.fn(),
    getPrinterObjectsQuery: vi.fn(),
  };
  const printer = () => ({ id: 1, enabled: true, printerType: 1, printerURL: server.url, apiKey: "" }) as any;
  const connected = () =>
    vi.waitFor(() => {
      expect(adapter.socketState).toBe("authenticated");
      expect(adapter.isOpened).toBe(true);
    });

  beforeEach(async () => {
    server = await startServer();
    client.getApiVersion.mockReset().mockResolvedValue({});
    client.postSubscribePrinterObjects.mockReset().mockResolvedValue({ data: { result: { eventtime: 1, status } } });
    client.getPrinterObjectsQuery.mockReset().mockResolvedValue({ data: { result: { eventtime: 1, status } } });
    adapter = new MoonrakerWebsocketAdapter(
      (() => logger) as any,
      client as any,
      { emitAsync: vi.fn(async () => []), emit: vi.fn() } as any,
      { get: (_k: string, d: any) => d } as any,
      "test",
    );
    adapter.reopenDelayMs = 0;
    store = new PrinterSocketStore(
      (() => logger) as any,
      { createInstance: () => adapter } as any,
      { on: vi.fn() } as any,
      {} as any,
    );
  });
  afterEach(async () => {
    adapter.close();
    await server.close();
  });

  it("connects once a printer that was off when the server started comes on", async () => {
    client.getApiVersion.mockRejectedValueOnce(new Error("EHOSTUNREACH"));
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    expect(adapter.socketState).toBe("aborted");

    await store.reconnectPrinterSockets();
    await connected();
  });

  it("waits between attempts", async () => {
    adapter.reopenDelayMs = 60_000;
    client.getApiVersion.mockRejectedValue(new Error("EHOSTUNREACH"));
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    await store.reconnectPrinterSockets();
    expect(client.getApiVersion).toHaveBeenCalledTimes(1);
  });

  it("connects again after the connection drops", async () => {
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    await connected();
    server.wss.clients.forEach((c) => c.terminate());
    await vi.waitFor(() => expect(adapter.socketState).toBe("closed"));

    await store.reconnectPrinterSockets();
    await connected();
    expect(server.connections()).toBe(2);
  });

  it("keeps the new connection when the old one closes late", async () => {
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    await connected();

    store.reconnectPrinterAdapter(1);
    await store.reconnectPrinterSockets();
    await vi.waitFor(() => expect(server.wss.clients.size).toBe(1));
    await connected();
    expect(server.connections()).toBe(2);
  });

  it("drops a connection that went silent, as after a power cut", async () => {
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    await connected();
    adapter.lastMessageReceivedTimestamp = Date.now() - 60_000;
    adapter.dropSilentSocket();
    expect(adapter.socketState).toBe("closed");

    await store.reconnectPrinterSockets();
    await connected();
  });

  it("subscribes again once Klipper has restarted", async () => {
    store.createOrUpdateSocket(printer());
    await store.reconnectPrinterSockets();
    await connected();
    await vi.waitFor(() => expect(client.postSubscribePrinterObjects).toHaveBeenCalledTimes(1));
    server.wss.clients.forEach((c) => c.send(JSON.stringify({ jsonrpc: "2.0", method: "notify_klippy_ready" })));
    await vi.waitFor(() => expect(client.postSubscribePrinterObjects).toHaveBeenCalledTimes(2));
    expect(server.connections()).toBe(1);
  });
});
