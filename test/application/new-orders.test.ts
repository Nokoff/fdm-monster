import { checkNewOrders, type ForecastOrder, newOrderText } from "@/services/heartfelt/order-forecast";

// Made-up orders and printers only
const now = new Date(2026, 0, 5, 10).getTime();
const hours = { from: 7, to: 21 };
const at = (d: number, h: number, m = 0) => new Date(2026, 0, d, h, m).toISOString();
const printer = {
  printerId: 1,
  name: "P1",
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: "U1",
  bedClear: true,
  minColours: null,
  maxColours: null,
  loaded: [],
};
const order = (n: string, shipBy: string | null, unit: object = {}, over: object = {}) =>
  ({
    orderId: n,
    orderNumber: n,
    shipBy,
    express: false,
    paidAt: at(5, 9),
    units: [
      {
        ref: `ORD-${n}-1`,
        ready: true,
        stageLabel: "Design",
        printSeconds: 8 * 3600,
        sentToPrinterId: null,
        printing: null,
        printerModel: "U1",
        filaments: [],
        colourCount: null,
        ...unit,
      },
    ],
    ...over,
  }) as unknown as ForecastOrder;
const check = (orders: ForecastOrder[], ids: string[]) => checkNewOrders(orders, ids, [printer] as never, hours, now);
const text = (...args: Parameters<typeof check>) => check(...args).map((c) => newOrderText(c, now));

describe("a new order's ship-by date", () => {
  it("is in reach, with when it could be printed and until when its files can come", () => {
    expect(text([order("0001", "2026-01-07")], ["0001"])[0]).toMatch(
      /^#0001 can make its ship-by date, Wed 7 Jan: could be printed by Mon,? 5 Jan,? 18:15$/,
    );
    const [waiting] = check([order("0001", "2026-01-07", { ready: false })], ["0001"]);
    // The last start that someone is there for and that ends before the ship-by day: an 8 hour print on Tuesday
    expect(waiting).toMatchObject({ inTime: true, readyBy: at(6, 15, 30) });
    expect(newOrderText(waiting, now)).toMatch(/\. Its files must be ready by Tue,? 6 Jan,? 15:30$/);
  });

  it("is out of reach behind other work, or without a printer for it", () => {
    expect(text([order("0001", "2026-01-06", { printSeconds: 15 * 3600 })], ["0001"])[0]).toMatch(
      /^#0001: ship by Tue,? 6 Jan, printed about .* \(too late even if started now\)$/,
    );
    expect(check([order("0001", "2026-01-20", { printerModel: "P1S" })], ["0001"])).toMatchObject([
      { inTime: false, reason: "no working printer can take it", expectedAt: null },
    ]);
  });

  it("names the orders it makes late, once", () => {
    const old = order("0001", "2026-01-06");
    const express = [
      order("0002", "2026-01-09", {}, { express: true }),
      order("0003", "2026-01-09", {}, { express: true }),
    ];
    const answers = check([old, ...express], ["0002", "0003"]);
    expect(answers.map((a) => [a.orderNumber, a.inTime, a.makesLate])).toEqual([
      ["0002", true, ["0001"]],
      ["0003", true, []],
    ]);
    expect(newOrderText(answers[0], now)).toMatch(/Because of the new work #0001 will be late$/);
  });

  it("leaves out orders without a date or anything to print", () => {
    expect(check([order("0001", null), order("0002", "2026-01-09", {}, { units: [] })], ["0001", "0002"])).toEqual([]);
  });
});
