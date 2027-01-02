import type { ForecastOrder, ForecastUnit } from "@/services/heartfelt/order-forecast";
import type { SuggestionPrinter } from "@/services/heartfelt/printer-suggestion";
import { weekAhead, weekAheadLine, whatIf } from "@/services/heartfelt/week-ahead";

// Made-up orders and printers only
const H = 3600;
const hours = { from: 7, to: 21 };
/** Monday 5 January 2026, 08:00 */
const now = new Date(2026, 0, 5, 8).getTime();
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).toISOString();
const printer = (printerId: number, over: Partial<SuggestionPrinter> = {}): SuggestionPrinter => ({
  printerId,
  name: `P${printerId}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: "U1",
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
  printerModel: "U1",
  filaments: [],
  ...over,
});
const order = (n: string, shipBy: string, ...units: ForecastUnit[]) =>
  ({
    orderId: `hc_${n}`,
    orderNumber: n,
    shipBy,
    express: false,
    paidAt: `2026-01-01T0${n.slice(-1)}:00:00Z`,
    units,
  }) as ForecastOrder;

describe("the coming week", () => {
  it("says per model what is planned and how much more fits in", () => {
    const week = weekAhead(
      [
        order("0001", "2026-01-09", unit("a", 12), unit("b", 12, { ready: false })),
        order("0002", "2026-01-09", unit("c", 5, { printerModel: "P1S" })),
      ],
      [printer(1), printer(2, { online: false, state: "offline" }), printer(3, { printerModel: null })],
      hours,
      now,
    );
    expect(week.models).toEqual([
      {
        printerModel: "U1",
        working: 1,
        out: ["P2"],
        units: 2,
        unitsNotReady: 1,
        // 08:15 to 20:15, then 20:30 to 08:30
        busyUntil: at(6, 8, 30),
        unitsLater: 0,
        printSeconds: 12 * H,
        room: expect.any(Number),
      },
      expect.objectContaining({ printerModel: null, working: 1, units: 0, busyUntil: null, printSeconds: 3 * H }),
    ]);
    expect(week.models[0].room).toBeGreaterThanOrEqual(10);
    expect(week.models[0].room).toBeLessThanOrEqual(12);
    expect(week.unitsWithoutPrinter).toBe(1);
  });

  it("counts a night as lost when no print runs into it, and work that does not fit", () => {
    // 5 h prints start at 08:15, 13:30 and 18:45, then the printer waits until 07:00
    const empty = weekAhead([order("0001", "2026-01-09", unit("a", 5))], [printer(1)], hours, now);
    expect(empty.models[0].room).toBe(7 * 3 - 1);
    expect(weekAheadLine(empty)).toBe("Coming 7 days: U1: room for 20 more prints of about 5 h");

    const units = Array.from({ length: 5 }, (_, i) => unit(`u${i}`, 47));
    const full = weekAhead([order("0001", "2026-01-09", ...units)], [printer(1)], hours, now);
    expect(full.models[0]).toMatchObject({ room: 0, unitsLater: 2 });
    expect(weekAheadLine(full)).toBe("Coming 7 days: U1: full, 2 units will not be done");
    expect(weekAheadLine(weekAhead([], [], hours, now))).toBeNull();
  });
});

describe("what if a printer is out", () => {
  const orders = [
    order("0001", "2026-01-07", unit("a", 10)),
    order("0002", "2026-01-07", unit("b", 10)),
    order("0003", "2026-01-07", unit("c", 10)),
    order("0004", "2026-01-12", unit("d", 10)),
  ];
  const ask = (printers: SuggestionPrinter[], over = {}, list = orders) =>
    whatIf(list, printers, { printerId: 2, days: 2, finishPrint: false, ...over }, hours, now)!;

  it("names the orders it makes late", () => {
    const answer = ask([printer(1), printer(2)]);
    expect(answer).toMatchObject({ name: "P2", until: at(7, 8), outNow: false, later: [], rescued: [], lateAnyway: 0 });
    // P1 alone: 08:15 to 18:15, 18:30 to 04:30, 07:00 to 17:00, which is still in time
    expect(answer.late).toEqual([]);

    const more = [...orders, order("0005", "2026-01-07", unit("e", 10)), order("0006", "2026-01-07", unit("f", 10))];
    const busy = ask([printer(1), printer(2)], {}, more);
    expect(busy.late.map((r) => r.orderNumber)).toEqual(["0005", "0006"]);
    expect(busy.late[0].text).toMatch(/^#0005: ship by Wed,? 7 Jan, printed about .* \(waiting behind other prints\)$/);
  });

  it("prints a lost print again, unless it may end first", () => {
    const busy = printer(2, { state: "printing", remainingSeconds: 2 * H });
    const running = unit("a", 15, { ready: false, printing: { endsAt: now + 2 * H * 1000, printerId: 2 } });
    const list = [order("0001", "2026-01-06", running)];
    expect(ask([printer(1), busy], {}, list)).toMatchObject({ until: at(7, 8), late: [] });
    // Nothing else can take it: lost for two days
    expect(ask([busy], {}, list).late).toMatchObject([{ orderNumber: "0001", expectedAt: at(7, 23, 15) }]);
    expect(ask([busy], { finishPrint: true }, list)).toMatchObject({ until: at(7, 10), late: [] });
  });

  it("says what having a broken printer back would save, and what gets later still", () => {
    const broken = printer(2, { state: "error" });
    const list = [1, 2, 3, 4, 5, 6].map((i) => order(`000${i}`, "2026-01-08", unit(`u${i}`, 14)));
    const answer = ask([printer(1), broken], { days: 1 }, list);
    expect(answer).toMatchObject({ outNow: true, late: [], rescued: ["0004", "0005"], lateAnyway: 1 });

    const late = ask([printer(1), printer(2)], { days: 5 }, [
      order("0001", "2026-01-06", unit("a", 30)),
      order("0002", "2026-01-06", unit("b", 30)),
    ]);
    expect(late).toMatchObject({ late: [], lateAnyway: 2, later: [{ orderNumber: "0002" }] });
  });

  it("knows only the farm's printers", () => {
    expect(whatIf([], [], { printerId: 9, days: 1, finishPrint: false }, hours, now)).toBeNull();
  });
});
