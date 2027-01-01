import {
  assignNextPrints,
  type NextPrintCandidate,
  type SuggestionPrinter,
} from "@/services/heartfelt/printer-suggestion";

// Made-up orders and printers only
const H = 3600;
const hours = { from: 7, to: 21 };
/** Monday 5 January 2026 */
const at = (h: number, m = 0, day = 5) => new Date(2026, 0, day, h, m);

const printer = (printerId: number, over: Partial<SuggestionPrinter> = {}): SuggestionPrinter => ({
  printerId,
  name: `P${printerId}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: null,
  bedClear: true,
  loaded: [{ label: "T0", color: "#FFFFFF", type: "PLA", loaded: true }],
  ...over,
});
const printing = (printerId: number, left: number) =>
  printer(printerId, { state: "printing", remainingSeconds: left * H });
const unit = (n: number, printHours: number | null, over: Partial<NextPrintCandidate> = {}): NextPrintCandidate => ({
  ref: `ORD-000${n}-1`,
  orderNumber: `000${n}`,
  customerName: "Test",
  itemName: null,
  shipBy: `2026-02-0${n}`,
  operationsUrl: null,
  needsSlicing: false,
  printerModel: null,
  filaments: [],
  printSeconds: printHours === null ? null : printHours * H,
  printSecondsFrom: printHours === null ? null : "file",
  ...over,
});
const next = (printers: SuggestionPrinter[], units: NextPrintCandidate[], now: Date, h = hours) =>
  assignNextPrints(printers, units, [], { now: now.getTime(), hours: h });
const refs = (...args: Parameters<typeof next>) =>
  Object.fromEntries(Object.entries(next(...args)).map(([id, s]) => [id, Number(s.orderNumber)]));

const short = unit(1, 2);
const long = unit(2, 11);

describe("print next at night", () => {
  it("starts the long print in the evening and the short one in the morning", () => {
    expect(refs([printer(1)], [short, long], at(20))).toEqual({ 1: 2 });
    expect(refs([printer(1)], [short, long], at(8))).toEqual({ 1: 1 });
    // 11 h from noon ends at 23:15, so the short one fits better then too
    expect(refs([printer(1)], [unit(1, 11), unit(2, 2)], at(12))).toEqual({ 1: 2 });
  });

  it("changes nothing where someone is always there", () => {
    for (const h of [3, 12, 20, 23]) {
      expect(refs([printer(1)], [short, long], at(h), { from: 0, to: 24 })).toEqual({ 1: 1 });
    }
  });

  it("gives every printer the same print as without nights when it is the only one left", () => {
    // Worth a swap on the free printer rather than waiting for the one that is free in 6 h
    const white = { filaments: [{ slot: 1, color: "#FFFFFF", type: "PLA", grams: 1 }] };
    const black = printer(1, { loaded: [{ label: "T0", color: "#000000", type: "PLA", loaded: true }] });
    expect(refs([black, printing(2, 6)], [unit(1, 2, white)], at(20))).toEqual({ 1: 1 });
    expect(refs([printer(1), printing(2, 3)], [short], at(20))).toEqual({ 1: 1 });
    // Once the long one has gone to another printer, the short one is the best there is
    expect(refs([printer(1), printer(2)], [short, long], at(20))).toEqual({ 1: 2, 2: 1 });
  });

  it("keeps express, late and started orders first", () => {
    for (const over of [{ express: true }, { lateToStart: true }, { orderStarted: true }]) {
      expect(refs([printer(1)], [unit(1, 2, over), long], at(20))).toEqual({ 1: 1 });
    }
    // An express unit does not wait for another printer because a longer print would suit this one better
    expect(refs([printer(1), printing(2, 3)], [unit(1, 2, { express: true }), long], at(20))).toEqual({ 1: 1, 2: 2 });
  });

  it("does not pass over a unit that would then miss its ship-by day", () => {
    // Started tomorrow morning it would run into its ship-by day, yet at 20:00 it is not late to start
    expect(refs([printer(1)], [unit(1, 2, { shipBy: "2026-01-06" }), long], at(20))).toEqual({ 1: 1 });
    expect(refs([printer(1)], [unit(1, 2, { shipBy: "2026-01-07" }), long], at(20))).toEqual({ 1: 2 });
    // Nor one of several units that have to be done by then
    const three = [1, 2, 3].map((n) => unit(1, 10, { ref: `ORD-0001-${n}`, shipBy: "2026-01-08" }));
    expect(refs([printer(1)], [three[0], long], at(20))).toEqual({ 1: 2 });
    expect(refs([printer(1)], [...three, long], at(20))).toEqual({ 1: 1 });
    // Behind a print of 60 h it waits longer
    expect(refs([printer(1)], [unit(1, 2, { shipBy: "2026-01-08" }), unit(2, 60)], at(20))).toEqual({ 1: 1 });
  });

  it("says when the print runs and how long the printer then stands still", () => {
    const run = (p: SuggestionPrinter, u: NextPrintCandidate, now: Date) => next([p], [u], now)[1];
    expect(run(printer(1), long, at(20))).toMatchObject({
      expectedStart: at(20, 15).toISOString(),
      expectedEnd: at(7, 15, 6).toISOString(),
      standsStillSeconds: 0,
      runsThroughNight: true,
      endEstimated: false,
    });
    expect(run(printer(1), short, at(20))).toMatchObject({
      expectedEnd: at(22, 15).toISOString(),
      standsStillSeconds: 8.75 * H,
      runsThroughNight: false,
    });
    // Free at 23:00: nobody starts it before opening
    expect(run(printing(1, 3), short, at(20))).toMatchObject({
      expectedStart: at(7, 0, 6).toISOString(),
      standsStillSeconds: 0,
      runsThroughNight: false,
    });
  });

  it("claims no times it does not know", () => {
    const run = (p: SuggestionPrinter, u: NextPrintCandidate) => next([p], [u], at(20))[1];
    const unknown = { expectedEnd: null, standsStillSeconds: null, runsThroughNight: false };
    expect(run(printer(1), unit(1, null))).toMatchObject({ ...unknown, expectedStart: at(20, 15).toISOString() });
    expect(run(printer(1, { state: "printing" }), long)).toMatchObject({ ...unknown, expectedStart: null });
    expect(run(printer(1, { state: "paused", remainingSeconds: 60 }), long)).toMatchObject({
      ...unknown,
      expectedStart: null,
    });
    expect(run(printer(1), unit(1, 2, { printSecondsFrom: "average" }))).toMatchObject({ endEstimated: true });
    expect(assignNextPrints([printer(1)], [long])[1]).toMatchObject({ ...unknown, expectedStart: null });
  });

  it("does not hand a free printer's only print to a paused one", () => {
    const paused = printer(2, { state: "paused", remainingSeconds: 60 });
    expect(refs([printer(1), paused], [short], at(20))).toEqual({ 1: 1 });
  });
});
