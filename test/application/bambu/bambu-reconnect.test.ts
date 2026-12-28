import { EventEmitter } from "node:events";
import mqtt from "mqtt";
import { BambuMqttAdapter } from "@/services/bambu/bambu-mqtt.adapter";
import { PrinterSocketStore } from "@/state/printer-socket.store";

class FakeMqtt extends EventEmitter {
  connected = false;
  ended = false;
  subscribe = vi.fn();
  publish = vi.fn();
  end = vi.fn((_force?: boolean, _opts?: object, done?: () => void) => {
    this.ended = true;
    this.connected = false;
    done?.();
    return this;
  });
}

describe("Bambu reconnecting", () => {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let clients: FakeMqtt[];
  let adapter: BambuMqttAdapter;
  let store: PrinterSocketStore;
  const printer = (password: string) =>
    ({ id: 1, enabled: true, printerType: 3, printerURL: "http://10.0.0.5", username: "SN", password }) as any;

  beforeEach(() => {
    vi.useFakeTimers();
    clients = [];
    vi.spyOn(mqtt, "connect").mockImplementation((() => {
      const c = new FakeMqtt();
      clients.push(c);
      return c;
    }) as any);
    adapter = new BambuMqttAdapter(
      { getTimeoutSettings: () => ({ apiTimeout: 10_000 }) } as any,
      (() => logger) as any,
      { emit: vi.fn(), emitAsync: vi.fn(async () => []) } as any,
    );
    (adapter as any).printerType = 3;
    store = new PrinterSocketStore(
      (() => logger) as any,
      { createInstance: () => adapter } as any,
      { on: vi.fn() } as any,
      {} as any,
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses corrected details for a printer that could not be reached", async () => {
    store.createOrUpdateSocket(printer("wrong"));
    await store.reconnectPrinterSockets();
    clients[0].emit("error", new Error("Not authorized"));
    clients[0].emit("close");

    store.createOrUpdateSocket(printer("right"));
    await store.reconnectPrinterSockets();
    expect(clients).toHaveLength(2);
    expect(vi.mocked(mqtt.connect).mock.calls[1][1]).toMatchObject({ password: "right" });
    // The old client must stop retrying with the wrong code, and a late error must not crash the server
    expect(clients[0].ended).toBe(true);
    expect(() => clients[0].emit("error", new Error("late"))).not.toThrow();
  });

  it("does not open a second connection while the first is still trying", async () => {
    store.createOrUpdateSocket(printer("code"));
    await store.reconnectPrinterSockets();
    await vi.advanceTimersByTimeAsync(11_000);
    await store.reconnectPrinterSockets();
    expect(clients).toHaveLength(1);
  });

  it("opens a new connection when a connected printer is changed", async () => {
    store.createOrUpdateSocket(printer("code"));
    await store.reconnectPrinterSockets();
    clients[0].connected = true;
    clients[0].emit("connect");
    // A real client confirms the end only later
    let done: (() => void) | undefined;
    clients[0].end.mockImplementation(((_f: any, _o: any, cb: () => void) => (done = cb)) as any);

    store.createOrUpdateSocket(printer("new"));
    await store.reconnectPrinterSockets();
    expect(clients).toHaveLength(2);
    done?.();
    clients[1].connected = true;
    clients[1].emit("connect");
    expect(adapter.socketState).toBe("authenticated");
    expect((adapter as any).mqttClient).toBe(clients[1]);
  });
});
