import {
  type ForecastOrder,
  type ForecastUnit,
  forecastRisks,
  nextAttended,
  parseAttendedHours,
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
  it("reads the setting, and falls back when it makes no sense", () => {
    expect(parseAttendedHours("8-17")).toEqual({ from: 8, to: 17 });
    expect(parseAttendedHours(" 0 - 24 ")).toEqual({ from: 0, to: 24 });
    for (const bad of [undefined, "", "late", "21-7", "7-25", "7"]) expect(parseAttendedHours(bad)).toEqual(hours);
  });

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
