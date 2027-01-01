import { dayKey, timeCause } from "@/services/farm/farm-time";
import { weekFigures, type WeekInput, weeklyDue, weeklyMessage, weekStart } from "@/services/farm/weekly-report";
import type { LivePrinterDto } from "@/services/farm/live-status.service";

// Made-up printers and orders only
const at = (day: number, h = 0, m = 0) => new Date(2026, 0, day, h, m).getTime();
const hours = { from: 7, to: 21 };

describe("timeCause", () => {
  const cause = (over: object, ctx: object = {}) =>
    timeCause(
      { enabled: true, online: true, state: "idle", bedClear: true, lastPrint: null, ...over } as LivePrinterDto,
      { attended: true, stalled: false, idle: "no_file", ...ctx },
    );

  it("says what a printer's time goes to", () => {
    expect(cause({ state: "printing" })).toBe("printing");
    expect(cause({ state: "printing" }, { stalled: true })).toBe("paused");
    expect(cause({ state: "paused" })).toBe("paused");
    expect(cause({ state: "paused", printerState: "error" })).toBe("fault");
    expect(cause({ state: "error" })).toBe("fault");
    expect(cause({ state: "complete", bedClear: false })).toBe("bed");
    expect(cause({ state: "cancelled", bedClear: false })).toBe("bed");
    expect(cause({ state: "complete" })).toBe("no_file");
    expect(cause({ enabled: false })).toBeNull();
    expect(cause({ state: "unknown" })).toBeNull();
  });

  it("does not blame anyone for the night, but does count faults then", () => {
    const night = { attended: false };
    expect(cause({ state: "complete", bedClear: false }, night)).toBe("night");
    expect(cause({}, night)).toBe("night");
    expect(cause({ state: "printing" }, night)).toBe("printing");
    expect(cause({ state: "paused" }, night)).toBe("paused");
    expect(cause({ online: false }, night)).toBe("night");
    expect(cause({ online: false, lastPrint: {} }, night)).toBe("offline");
    expect(cause({ online: false })).toBe("offline");
  });
});

describe("weeks", () => {
  it("start on Monday", () => {
    // 5 January 2026 is a Monday
    expect(weekStart(at(5))).toBe(at(5));
    expect(weekStart(at(11, 23))).toBe(at(5));
    expect(weekStart(at(12, 9), 1)).toBe(at(5));
    expect(dayKey(at(5, 23))).toBe("2026-01-05");
  });

  it("are reported on Monday during working hours", () => {
    expect(weeklyDue(at(12, 7), hours)).toBeNull();
    expect(weeklyDue(at(12, 7, 1), hours)).toBe(at(12, 7, 1));
    expect(weeklyDue(at(12, 20), hours)).toBe(at(12, 7, 1));
    expect(weeklyDue(at(12, 21), hours)).toBeNull();
    expect(weeklyDue(at(13, 9), hours)).toBeNull();
  });
});

describe("week figures", () => {
  const order = (number: string, shipBy: string, units: object[], over: object = {}) =>
    ({ number, shipBy, status: "paid", units, ...over }) as WeekInput["orders"][number];
  const printed = (day: number) => ({ printedAt: new Date(at(day, 12)), stage: "qa", removed: false });
  const waiting = { printedAt: null, stage: "ready_for_print", removed: false };
  const time = (day: string, printerId: number, cause: string, h: number) => ({
    day,
    printerId,
    printerName: `P${printerId}`,
    cause,
    seconds: h * 3600,
  });
  const figures = (over: Partial<WeekInput> = {}) =>
    weekFigures({ from: at(5), to: at(12), jobs: [], orders: [], time: [], printedStages: ["qa"], ...over });

  it("says which orders due that week were printed before their ship-by day", () => {
    const orders = [
      order("0001", "2026-01-07", [printed(6)]),
      // On the day itself is too late
      order("0002", "2026-01-07", [printed(6), printed(7)]),
      order("0003", "2026-01-08", [waiting]),
      // Printed without the farm seeing when
      order("0004", "2026-01-08", [{ printedAt: null, stage: "qa", removed: false }]),
      order("0005", "2026-01-12", [waiting]),
      order("0006", "2026-01-08", [waiting], { status: "cancelled" }),
      order("0007", "2026-01-08", [printed(6), { ...waiting, removed: true }]),
      // Shipped: the website calls these completed
      order("0008", "2026-01-08", [printed(6)], { status: "completed" }),
      order("0009", "2026-01-08", [printed(9)], { status: "completed" }),
      order("0010", "2026-01-08", [waiting], { status: "completed" }),
    ];
    expect(figures({ orders }).orders).toEqual({ due: 8, inTime: 5, late: ["0002", "0003", "0009"] });
  });

  it("adds up the hours lost by cause, worst first, with the printers they cost most", () => {
    const rows = [
      time("2026-01-05", 1, "printing", 10),
      time("2026-01-05", 1, "bed", 2),
      time("2026-01-06", 2, "bed", 3),
      time("2026-01-06", 2, "offline", 1),
      time("2026-01-06", 2, "night", 4),
      time("2026-01-04", 2, "bed", 50),
      time("2026-01-12", 2, "bed", 50),
    ];
    expect(figures({ time: rows }).time).toMatchObject({
      since: null,
      printingSeconds: 36_000,
      printingPercent: 50,
      nightSeconds: 4 * 3600,
      lost: [
        { cause: "bed", seconds: 5 * 3600, printers: [{ name: "P2" }, { name: "P1" }] },
        { cause: "offline", seconds: 3600 },
      ],
    });
    expect(figures().time).toBeNull();
    expect(figures({ time: [time("2026-01-07", 1, "printing", 1)] }).time!.since).toBe("2026-01-07");
  });

  it("makes one message of it, against the week before", () => {
    const job = (status: string, day: number) => ({ status, endedAt: new Date(at(day, 12)) });
    const week = figures({
      jobs: [job("COMPLETED", 5), job("COMPLETED", 11), job("FAILED", 6), job("COMPLETED", 12)],
      orders: [order("0001", "2026-01-07", [printed(6)]), order("0003", "2026-01-08", [waiting])],
      time: [time("2026-01-05", 1, "printing", 30), time("2026-01-05", 2, "bed", 10)],
    });
    const before = weekFigures({
      from: new Date(2025, 11, 29).getTime(),
      to: at(5),
      jobs: [job("COMPLETED", 2)],
      orders: [],
      time: [time("2025-12-29", 1, "printing", 10), time("2025-12-29", 1, "bed", 10)],
      printedStages: [],
    });
    expect(weeklyMessage(week, before)).toEqual({
      title: "📊 Last week (5 Jan to 11 Jan)",
      body: [
        "Orders due: 1 of 2 printed before their ship-by day. Not in time: #0003",
        "Finished: 2 (week before: 1)",
        "Failed: 1 (week before: 0)",
        "Printing: 30 h, 75% of the time (week before: 50%)",
        "",
        "Time lost in working hours or by faults:",
        "• Bed not cleared: 10 h (week before: 10 h), most on P2",
      ].join("\n"),
    });
    expect(weeklyMessage(figures(), before)).toBeNull();
  });
});
