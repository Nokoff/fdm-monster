import { nightOutlook, type OutlookNext, type OutlookPrinter, sentNext } from "@/services/farm/night-outlook";

// Made-up printers and units only
const H = 3600;
const hours = { from: 7, to: 21 };
const at = (h: number, m = 0, day = 5) => new Date(2026, 0, day, h, m).getTime();
const printer = (printerId: number, over: Partial<OutlookPrinter> = {}): OutlookPrinter => ({
  printerId,
  name: `P${printerId}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  ...over,
});
const printing = (id: number, remainingSeconds: number | null) => printer(id, { state: "printing", remainingSeconds });
const next = (start: number, end: number | null, idleHours = 0, over: Partial<OutlookNext> = {}): OutlookNext => ({
  ref: "ORD-0001-1",
  needsSlicing: false,
  expectedStart: new Date(start).toISOString(),
  expectedEnd: end === null ? null : new Date(end).toISOString(),
  standsStillSeconds: end === null ? null : idleHours * H,
  runsThroughNight: end !== null && !idleHours,
  endEstimated: false,
  ...over,
});
const lines = (printers: OutlookPrinter[], n: Record<number, OutlookNext> = {}, now = at(20), h = hours) =>
  nightOutlook(printers, n, h, now).map((l) => l.text);

describe("night outlook", () => {
  it("says what to start before closing", () => {
    const start = at(20, 15);
    expect(lines([printer(1)], { 1: next(start, at(8, 10, 6)) })).toEqual(["P1: start ORD-0001-1 (until ~08:10)"]);
    expect(lines([printer(1)], { 1: next(start, at(22, 40), 8, { needsSlicing: true }) })).toEqual([
      "P1: slice and start ORD-0001-1 (until ~22:40), then stands still",
    ]);
    expect(lines([printer(1)], { 1: next(start, null) })).toEqual(["P1: start ORD-0001-1 (print time not known)"]);
    expect(lines([printer(1)], { 1: next(start, at(8, 10, 6), 0, { endEstimated: true }) })).toEqual([
      "P1: start ORD-0001-1 (until ~08:10, a rough estimate)",
    ]);
    expect(lines([printer(1)], { 1: next(start, at(9, 0, 7)) })).toEqual(["P1: start ORD-0001-1 (until ~Wed 09:00)"]);
    // Done before closing, in time for another
    expect(lines([printing(1, 1200)], { 1: next(at(20, 35), at(8, 10, 6)) })).toEqual([
      "P1: start ORD-0001-1 at 20:35 (until ~08:10)",
    ]);
  });

  it("says who prints on and who stands still, after what to start", () => {
    expect(
      lines(
        [
          printing(1, 10.5 * H),
          printing(2, 2 * H),
          printing(3, 600),
          printing(4, 2700),
          printer(5),
          printer(6),
          printer(7),
        ],
        { 7: next(at(20, 15), at(8, 0, 6)) },
      ),
    ).toEqual([
      "P7: start ORD-0001-1 (until ~08:00)",
      "P2: prints until 22:00, then stands still",
      "P3: stands still from 20:10, nothing is ready for it",
      // Too late to turn it around before closing
      "P4: prints until 20:45, then stands still",
      "P5, P6: nothing is ready to start",
      "P1: prints until 06:30",
    ]);
  });

  it("leaves out printers it cannot tell anything about", () => {
    expect(
      lines([
        printing(1, null),
        printer(2, { state: "paused", remainingSeconds: 60 }),
        printer(3, { state: "error" }),
        printer(4, { online: false }),
        printer(5, { enabled: false }),
      ]),
    ).toEqual([]);
  });

  it("still asks for a print minutes before closing, without times", () => {
    const morning = next(at(7, 0, 6), at(18, 0, 6));
    expect(lines([printer(1)], { 1: morning }, at(20, 50))).toEqual(["P1: start ORD-0001-1 before 21:00"]);
  });

  it("has nothing to say where there is no night, or after closing", () => {
    expect(lines([printer(1)], {}, at(23), { from: 0, to: 24 })).toEqual([]);
    expect(lines([printer(1)], {}, at(22))).toEqual([]);
  });

  it("goes by the units sent from the slicer, the best one for the night first", () => {
    const unit = (ref: string, printHours: number, over: object = {}) => ({
      ref,
      sentToPrinterId: 1,
      removed: false,
      printStatus: null,
      printSeconds: printHours * H,
      printSecondsFrom: "file",
      ...over,
    });
    const units = [unit("ORD-0001-1", 2), unit("ORD-0002-1", 12), unit("ORD-0003-1", 11, { printStatus: "printed" })];
    const sent = sentNext([{ units }] as any, [printer(1)], hours, at(20));
    expect(lines([printer(1)], sent)).toEqual(["P1: start ORD-0002-1 (until ~08:15)"]);
  });
});
