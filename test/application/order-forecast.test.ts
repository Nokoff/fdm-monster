import {
  fileDeadlines,
  type ForecastOrder,
  type ForecastUnit,
  forecastRisks,
  nextAttended,
  riskLine,
} from "@/services/heartfelt/order-forecast";
import type { SuggestionPrinter } from "@/services/heartfelt/printer-suggestion";

// Made-up orders and printers only
const H = 3600;
const hours = { from: 7, to: 21 };
/** Monday 5 January 2026, 08:00 */
const now = new Date(2026, 0, 5, 8).getTime();
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).toISOString();

const printer = (printerId: number, over: Partial<SuggestionPrinter> = {}): SuggestionPrinter => ({
  printerId,
  name: `p${printerId}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: "Snapmaker U1",
  bedClear: true,
  loaded: [],
  ...over,
});
const unit = (ref: string, printHours: number, over: Partial<ForecastUnit> = {}): ForecastUnit => ({
  ref,
  ready: true,
  stageLabel: "Ready to Print",
  printSeconds: printHours * H,
  sentToPrinterId: null,
  printing: null,
  printerModel: "Snapmaker U1",
  filaments: [],
  ...over,
});
const order = (n: string, shipBy: string | null, units: ForecastUnit[], over: Partial<ForecastOrder> = {}) =>
  ({
    orderId: `hc_${n}`,
    orderNumber: n,
    shipBy,
    express: false,
    paidAt: `2026-01-01T0${n.slice(-1)}:00:00Z`,
    units,
    ...over,
  }) as ForecastOrder;
const forecast = (orders: ForecastOrder[], printers: SuggestionPrinter[]) =>
  forecastRisks(orders, printers, hours, now);

describe("attended hours", () => {
  it("waits for the morning at night", () => {
    const t = (iso: string) => new Date(iso).getTime();
    expect(nextAttended(t(at(5, 12)), hours)).toBe(t(at(5, 12)));
    expect(nextAttended(t(at(5, 21)), hours)).toBe(t(at(6, 7)));
    expect(nextAttended(t(at(5, 3, 30)), hours)).toBe(t(at(5, 7)));
    expect(nextAttended(t(at(5, 23)), { from: 0, to: 24 })).toBe(t(at(5, 23)));
  });
});

describe("orders at risk", () => {
  it("says nothing about orders that will make it, or have no date", () => {
    expect(
      forecast(
        [order("0001", "2026-01-06", [unit("a", 10)]), order("0002", null, [unit("b", 99)])],
        [printer(1), printer(2)],
      ),
    ).toEqual([]);
  });

  it("counts the prints ahead in the queue, which one unit's own print time does not show", () => {
    const orders = [order("0001", "2026-01-06", [unit("a", 10)]), order("0002", "2026-01-06", [unit("b", 10)])];
    expect(forecast(orders, [printer(1)])).toEqual([
      expect.objectContaining({ orderNumber: "0002", cause: "queue", unitRef: "b", expectedAt: at(6, 4, 30) }),
    ]);
    // A second printer solves it
    expect(forecast(orders, [printer(1), printer(2)])).toEqual([]);
  });

  it("starts nothing at night", () => {
    // Free at 23:00, so the next print starts at 7:00
    const busy = printer(1, { state: "printing", remainingSeconds: 15 * H });
    expect(forecast([order("0001", "2026-01-06", [unit("a", 2)])], [busy])[0]).toMatchObject({ expectedAt: at(6, 9) });
  });

  it("puts express orders first and sent units on their own printer", () => {
    const orders = [
      order("0001", "2026-01-06", [unit("a", 10)]),
      order("0002", "2026-01-06", [unit("b", 10)], { express: true }),
    ];
    expect(forecast(orders, [printer(1)]).map((r) => r.orderNumber)).toEqual(["0001"]);
    orders[0].units[0].sentToPrinterId = 1;
    expect(forecast(orders, [printer(1)]).map((r) => r.orderNumber)).toEqual(["0002"]);
  });

  it("tells a print that is too late whatever is done from one waiting its turn", () => {
    expect(forecast([order("0001", "2026-01-06", [unit("a", 17)])], [printer(1)])[0].cause).toBe("too_late");
    expect(forecast([order("0001", "2026-01-02", [unit("a", 1)])], [printer(1)])[0].cause).toBe("too_late");
  });

  it("reports a unit that is not ready only when even its file today is too late, and never at others' expense", () => {
    const waiting = unit("a", 10, { ready: false, stageLabel: "Preparing Print File" });
    const ready = order("0002", "2026-01-06", [unit("b", 10)]);
    expect(forecast([order("0001", "2026-01-06", [waiting]), ready], [printer(1)])).toEqual([]);
    expect(forecast([order("0001", "2026-01-05", [waiting]), ready], [printer(1)])).toEqual([
      expect.objectContaining({
        orderNumber: "0001",
        cause: "not_ready",
        reason: "not ready to print: Preparing Print File",
      }),
    ]);
  });

  it("goes by the printer for a unit that is printing, and says nothing when the printer does not", () => {
    const printing = (endsAt: number | null) => [order("0001", "2026-01-06", [unit("a", 5, { printing: { endsAt } })])];
    expect(forecast(printing(now + 5 * H * 1000), [printer(1)])).toEqual([]);
    expect(forecast(printing(now + 20 * H * 1000), [printer(1)])[0]).toMatchObject({
      cause: "printing",
      expectedAt: at(6, 4),
    });
    expect(forecast(printing(null), [printer(1)])).toEqual([]);
  });

  it("reports an order no working printer can take, once it has to start soon", () => {
    const h3c = (shipBy: string) => [order("0001", shipBy, [unit("a", 5, { printerModel: "Bambu Lab H3C" })])];
    expect(forecast(h3c("2026-01-20"), [printer(1)])).toEqual([]);
    expect(forecast(h3c("2026-01-07"), [printer(1)])[0]).toMatchObject({ cause: "no_printer", expectedAt: null });
    // Offline and faulty printers do not count
    const down = [printer(1, { online: false, state: "offline" }), printer(2, { state: "error" })];
    expect(forecast([order("0001", "2026-01-07", [unit("a", 5)])], down)[0].cause).toBe("no_printer");
  });

  it("writes one line per order", () => {
    const [r] = forecast([order("0001", "2026-01-06", [unit("a", 17)], { express: true })], [printer(1)]);
    expect(riskLine(r)).toMatch(
      /^#0001 \(express\): ship by Tue,? 6 Jan, printed about Tue,? 6 Jan,? 01:15 \(too late even if started now\)$/,
    );
  });
});

describe("orders whose file must be ready soon", () => {
  const waiting = (ref: string, printHours: number, over: Partial<ForecastUnit> = {}) =>
    unit(ref, printHours, { ready: false, stageLabel: "Awaiting approval", ...over });
  const due = (orders: ForecastOrder[], printers: SuggestionPrinter[], late: string[] = []) =>
    fileDeadlines(orders, printers, hours, now, new Set(late)).map((d) => [d.orderNumber, d.readyBy]);

  it("says until when a file can come", () => {
    // 10 h before midnight at the start of Tuesday 6 January; it must end before then, so the last half hour that works is 13:30
    const orders = [order("0001", "2026-01-06", [waiting("a", 10)])];
    expect(fileDeadlines(orders, [printer(1)], hours, now, new Set())).toEqual([
      {
        orderId: "hc_0001",
        orderNumber: "0001",
        express: false,
        shipBy: "2026-01-06",
        readyBy: at(5, 13, 30),
        units: [{ ref: "a", stageLabel: "Awaiting approval" }],
      },
    ]);
  });

  it("keeps to the same time as the clock moves on", () => {
    const orders = [order("0001", "2026-01-06", [waiting("a", 10)])];
    const later = now + 17 * 60_000;
    expect(fileDeadlines(orders, [printer(1)], hours, later, new Set())[0].readyBy).toBe(at(5, 13, 30));
  });

  it("stays quiet with more than a day left, for ready orders, and for orders already late", () => {
    const soon = order("0001", "2026-01-06", [waiting("a", 10)]);
    expect(due([order("0001", "2026-01-09", [waiting("a", 10)])], [printer(1)])).toEqual([]);
    expect(due([order("0001", "2026-01-06", [unit("a", 10)])], [printer(1)])).toEqual([]);
    expect(due([soon], [printer(1)], ["hc_0001"])).toEqual([]);
    expect(due([order("0001", null, [waiting("a", 10)])], [printer(1)])).toEqual([]);
    expect(due([order("0001", "2026-01-06", [waiting("a", 10, { printerModel: "P1S" })])], [printer(1)])).toEqual([]);
  });

  it("knows a file that comes late finds the printer busy with another print", () => {
    // The other order is less urgent, so it starts only once this one's file did not come
    const other = order("0002", "2026-02-01", [unit("b", 12)]);
    const orders = [order("0001", "2026-01-06", [waiting("a", 5)]), other];
    expect(due(orders, [printer(1)])).toEqual([["0001", at(5, 8)]]);
    expect(due(orders, [printer(1), printer(2)])).toEqual([["0001", at(5, 18, 30)]]);
  });

  it("counts an order's units one after the other on a single printer", () => {
    const orders = [order("0001", "2026-01-06", [waiting("a", 4), waiting("b", 4)])];
    expect(due(orders, [printer(1)])).toEqual([["0001", at(5, 15, 30)]]);
  });
});
