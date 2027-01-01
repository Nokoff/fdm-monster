import { farmPatterns, type PatternAlert, type PatternFacts, type PatternJob } from "@/services/farm/farm-patterns";

// Made-up printers, orders and messages only. "Secret" marks what must not be repeated.
const now = new Date(2026, 0, 29, 12).getTime();
const MINUTE = 60_000;
/** `days` ago at this time of the day */
const ago = (days: number, h = 10, m = 0) => new Date(2026, 0, 29 - days, h, m);
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MINUTE);

const alert = (
  printerId: number,
  kind: string,
  detail: string | null,
  startedAt: Date,
  minutes = 10,
): PatternAlert => ({
  key: kind === "offline" ? `${printerId}:offline` : `${printerId}:${kind}:${detail ?? ""}`,
  title: kind === "offline" ? "Offline" : "Printer error",
  detail,
  printerId,
  startedAt,
  endedAt: plus(startedAt, minutes),
});
let id = 0;
const job = (printerId: number, status: string, endedAt: Date, over: Partial<PatternJob> = {}): PatternJob => ({
  id: ++id,
  printerId,
  fileName: `plain ${id}.gcode`,
  status: status as PatternJob["status"],
  statusReason: null,
  startedAt: plus(endedAt, -60),
  endedAt,
  ...over,
});
/** Finished prints, spread over the last days */
const finished = (printerId: number, count: number, over: Partial<PatternJob> = {}, from = 0) =>
  Array.from({ length: count }, (_, i) => job(printerId, "COMPLETED", ago(from + (i % 13), 8), over));
const failed = (printerId: number, endedAt: Date, over: Partial<PatternJob> = {}) =>
  job(printerId, "FAILED", endedAt, { statusReason: "Manually marked as failed by user", ...over });

const unit = (ref: string, over: object = {}) => ({
  ref,
  labelSeq: null,
  removed: false,
  shortName: "Couple",
  sku: "SKU-1",
  engraving: "Secret engraving",
  personalisation: { Pet: "Secretpet" },
  ...over,
});
const order = (number: string, units: object[]) =>
  ({ number, status: "paid", customerName: "Secretfirst Secretlast", units }) as PatternFacts["orders"][number];

const find = (over: Partial<PatternFacts>) =>
  farmPatterns({
    now,
    jobs: [],
    alerts: [],
    printers: [1, 2, 3].map((n) => ({ id: n, name: `P${n}` })),
    orders: [],
    jobsSince: null,
    alertsSince: null,
    ...over,
  });
const titles = (over: Partial<PatternFacts>) => find(over).map((p) => p.title);

const TANGLE = "[filament_entangle_detect] extruder[2] filament has tangled!";
const WHEEL = "The feeder detects an abnormal encoder wheel speed during filament loading.";

describe("the same problem on one printer", () => {
  it("is reported with its toolhead, times and cost", () => {
    const alerts = [alert(1, "pause-printer", TANGLE, ago(6), 60), alert(1, "pause-printer", TANGLE, ago(4), 60)];
    expect(find({ alerts })).toEqual([]);
    alerts.push(alert(1, "pause-printer", TANGLE, ago(2, 14, 5), 60));
    expect(find({ alerts })).toEqual([
      {
        id: "1:tangle:T2",
        kind: "problem",
        printerId: 1,
        printerName: "P1",
        title: "P1: filament tangle on T2",
        detail: "3 times in 14 days, last Tue 14:05, 3 h lost",
        check: "Check the T2 feeder and that the spool unwinds freely",
        times: 3,
        firstAt: ago(6).toISOString(),
        lastAt: ago(2, 14, 5).toISOString(),
        minutesLost: 180,
        trend: null,
      },
    ]);
  });

  it("needs two different days, and drops out after 5 quiet days", () => {
    const at = (days: Date[]) => titles({ alerts: days.map((d) => alert(1, "error", "Heater fault", d)) });
    expect(at([ago(1, 8), ago(1, 12), ago(1, 16)])).toEqual([]);
    expect(at([ago(2, 23), ago(1, 1), ago(1, 16)])).toEqual(["P1: Heater fault"]);
    expect(at([ago(8), ago(7), ago(6)])).toEqual([]);
    expect(at([ago(16), ago(15), ago(1)])).toEqual([]);
  });

  it("is not quiet while it still goes on", () => {
    const alerts = [ago(8), ago(7), ago(6)].map((d) => alert(1, "error", "Heater fault", d));
    alerts[2].endedAt = null;
    expect(titles({ alerts })).toEqual(["P1: Heater fault"]);
  });

  it("knows a toolhead however the message names it, counting from 0 as Live does", () => {
    const messages = [
      `T3: ${WHEEL}`,
      `3: ${WHEEL}`,
      "extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!",
    ];
    const [p, ...rest] = find({ alerts: messages.map((m, i) => alert(1, "pause-error", m, ago(i + 1))) });
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ id: "1:feeder:T3", title: "P1: feeder fault (abnormal wheel speed) on T3", times: 3 });
    const heater = [1, 2, 3].map((d) => alert(1, "error", "Heater extruder2 not heating at expected rate", ago(d)));
    expect(find({ alerts: heater })[0]).toMatchObject({
      title: "P1: Heater extruder2 not heating at expected rate on T2",
      check: "Check the heater and temperature sensor of T2",
    });
  });

  it("joins toolheads only when none stands out, and never for spools that ran empty", () => {
    const on = (tools: number[], text: (t: number) => string) =>
      titles({ alerts: tools.map((t, i) => alert(1, "pause-printer", text(t), ago(i + 1))) });
    const tangle = (t: number) => TANGLE.replace("2", String(t));
    expect(on([0, 1, 2], tangle)).toEqual(["P1: filament tangle on T0, T1, T2"]);
    expect(on([2, 2, 2, 0], tangle)).toEqual(["P1: filament tangle on T2"]);
    expect(on([0, 1, 2], (t) => `T${t}: Filament runout`)).toEqual([]);
    expect(on([1, 1, 1], (t) => `T${t}: Filament runout`)).toEqual(["P1: filament runout on T1"]);
  });

  it("includes a print that keeps standing still, however far it was", () => {
    const alerts = [1, 2, 3].map((d) => ({
      ...alert(1, "stalled", `No progress since 10:00, at ${d * 20}%, layer ${d}`, ago(d), 60),
      key: "1:stalled",
    }));
    expect(titles({ alerts })).toEqual(["P1: print stops moving"]);
  });

  it("counts a failed print and its alerts once, with the print's time", () => {
    const text = "The nozzle is clogged (0300 4006)";
    const days = [1, 2, 3].map((d) => ago(d));
    const p = find({
      jobs: days.map((d) => failed(1, d, { statusReason: text })),
      alerts: days.flatMap((d) => [
        alert(1, "pause-error", text, plus(d, -5), 5),
        alert(1, "error", text, plus(d, 0.25), 30),
      ]),
    });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ id: "1:0300-4006:any", title: `P1: ${text}`, times: 3, minutesLost: 3 * 90 });
  });

  it("takes the reason from the alert when the print only says it failed", () => {
    const days = [1, 2, 3].map((d) => ago(d));
    expect(
      find({
        jobs: days.map((d) => failed(1, d, { statusReason: "Printer error" })),
        alerts: days.map((d) => alert(1, "error", "Heater fault", d)),
      }),
    ).toMatchObject([{ title: "P1: Heater fault", times: 3 }]);
  });

  it("leaves out what is ordinary, and printers that are gone", () => {
    const days = [1, 2, 3, 4];
    const rows = (key: string, title: string, detail: string | null = null) =>
      days.map((d) => ({ ...alert(1, "x", detail, ago(d)), key, title }));
    expect(
      find({
        alerts: [
          ...rows("1:complete:a.gcode", "Finished"),
          ...rows("1:paused", "Paused"),
          ...rows("1:error:", "Printer error", "Job was paused by the user (0300 8001)"),
          ...rows("1:ORD-0001-1:old_file_version", "Old file version"),
          ...days.map((d) => ({ ...alert(0, "x", null, ago(d)), key: "farm:low-utilisation", printerId: null })),
          ...days.map((d) => alert(9, "error", "Heater fault", ago(d))),
        ],
        jobs: days.map((d) => job(1, "CANCELLED", ago(d), { statusReason: "Print cancelled on the printer" })),
      }),
    ).toEqual([]);
  });

  it("says whether it gets worse only with 28 days of history", () => {
    const alerts = [1, 2, 3, 20].map((d) => alert(1, "error", "Heater fault", ago(d)));
    const since = (days: number) => find({ alerts, alertsSince: ago(days).getTime() })[0];
    expect(since(20).trend).toBeNull();
    expect(since(40)).toMatchObject({
      trend: "worse",
      detail: expect.stringMatching(/, worse than the 14 days before \(1\)$/),
    });
    alerts.push(...[21, 22, 23, 24].map((d) => alert(1, "error", "Heater fault", ago(d))));
    expect(since(40).trend).toBe("better");
    alerts.pop();
    alerts.pop();
    expect(since(40)).toMatchObject({ trend: "same", detail: expect.not.stringContaining("before") });
  });
});

describe("a printer that fails more than the rest", () => {
  const others = [...finished(2, 15), ...finished(3, 15)];
  const fails = (count: number, printerId = 1) =>
    Array.from({ length: count }, (_, i) => failed(printerId, ago(i + 1)));

  it("needs enough prints, 3 failures and twice the others' rate", () => {
    const [p] = find({ jobs: [...others, ...finished(1, 6), ...fails(3)] });
    expect(p).toMatchObject({ id: "printer:1", kind: "printer", times: 3, printerName: "P1" });
    expect(p.detail).toBe("3 of 9 prints failed in 14 days, 0% of the others, last Wed 10:00");
    expect(titles({ jobs: [...others, ...finished(1, 4), ...fails(3)] })).toEqual([]);
    expect(titles({ jobs: [...others, ...finished(1, 6), ...fails(2)] })).toEqual([]);
    expect(titles({ jobs: [...others, ...fails(6, 2), ...fails(6, 3), ...finished(1, 6), ...fails(3)] })).toEqual([]);
    expect(titles({ jobs: [...finished(2, 5), ...finished(1, 6), ...fails(3)] })).toEqual([]);
  });

  it("does not take bad luck for a pattern", () => {
    // 3 of 30 against 1 of 30: three times the rate, but it could well be chance
    expect(titles({ jobs: [...others, ...fails(1, 2), ...finished(1, 27), ...fails(3)] })).toEqual([]);
  });

  it("is not reported again for a fault that explains it", () => {
    const tangles = [1, 2, 3].map((d) => failed(1, ago(d), { statusReason: TANGLE }));
    const jobs = [...others, ...finished(1, 6), ...tangles];
    expect(titles({ jobs })).toEqual(["P1: filament tangle on T2"]);
    // Other failures on top of it are
    const more = find({ jobs: [...jobs, ...fails(4)] });
    expect(more.map((p) => p.id).sort()).toEqual(["1:tangle:T2", "printer:1"]);
    expect(more.find((p) => p.kind === "printer")!.detail).toMatch(/^4 of 10 prints failed in 14 days \(3 more listed/);
  });

  it("does not count jobs that never started", () => {
    const unsent = fails(4).map((j) => ({ ...j, startedAt: null }));
    expect(titles({ jobs: [...others, ...finished(1, 6), ...unsent] })).toEqual([]);
  });
});

describe("a product that keeps failing", () => {
  const orders = [order("0001", [unit("ORD-0001-1"), unit("ORD-0001-2", { labelSeq: 2 })])];
  const plain = [...finished(1, 12), ...finished(2, 12), ...finished(3, 12)];
  const couple = (printerId: number, days: number, fileName = "ORD-0001-1 Secret.gcode") =>
    failed(printerId, ago(days), { fileName, statusReason: "Printer error" });

  it("is named by its short name, on whichever printers, and not blamed on them", () => {
    const jobs = [...plain, couple(1, 1), couple(2, 2, "0001 - 2. Secret (2).gcode.3mf"), couple(3, 3)];
    const found = find({ jobs, orders });
    expect(found).toMatchObject([{ id: "product:Couple", kind: "product", printerId: null, printerName: null }]);
    expect(found[0].title).toBe("Couple keeps failing");
    expect(found[0].detail).toBe(
      "3 of 3 prints failed in 14 days, 0% of the others, last Wed 10:00 (on P1, P2, P3), 3 h lost",
    );
  });

  it("is not blamed when its printer is the one that fails", () => {
    const jobs = [
      ...finished(2, 15),
      ...finished(3, 12, { fileName: "ORD-0001-1 x.gcode" }),
      ...finished(1, 4),
      ...[1, 2, 3].map((d) => failed(1, ago(d), { fileName: "ORD-0001-1 x.gcode" })),
      ...[1, 2].map((d) => failed(1, ago(d, 15))),
    ];
    expect(find({ jobs, orders }).map((p) => p.id)).toEqual(["printer:1"]);
  });

  it("never gives the name of a file without a product", () => {
    const jobs = [...plain, ...[1, 2, 3].map((d) => couple(d, d, "folder/Secret.gcode"))];
    const [p, ...rest] = find({ jobs, orders });
    expect(rest).toEqual([]);
    expect(p.title).toBe("The same file keeps failing");
    expect(JSON.stringify(p)).not.toMatch(/secret/i);
  });
});

describe("a printer that keeps dropping off the network", () => {
  const out = (printerId: number, at: Date, minutes: number, printing = false) => ({
    ...alert(printerId, "offline", "Was printing Secret at 40%", at, minutes),
    title: printing ? "Offline during a print" : "Offline",
  });

  it("counts short outages and those during a print, not a printer that was switched off", () => {
    const [p] = find({ alerts: [out(1, ago(1), 5), out(1, ago(2), 300, true), out(1, ago(3), 10)] });
    expect(p).toMatchObject({ id: "1:offline", kind: "offline", title: "P1 keeps going offline", times: 3 });
    expect(p.detail).toBe("3 times in 14 days, last Wed 10:00, offline for 5 h");
    expect(titles({ alerts: [1, 2, 3, 4].map((d) => out(1, ago(d, 22), 540)) })).toEqual([]);
  });

  it("does not blame each printer for what hits several at once", () => {
    const both = (printing: boolean) =>
      [1, 2, 3].flatMap((d) => [out(1, ago(d), 5, printing), out(2, plus(ago(d), 1), 5)]);
    expect(find({ alerts: both(true) })).toMatchObject([
      { id: "farm:offline", printerId: null, title: "Several printers go offline together", times: 3 },
    ]);
    // None was printing: switched off, or the server restarted
    expect(find({ alerts: both(false) })).toEqual([]);
  });
});

it("never repeats names of customers, figurines or files from a printer's message", () => {
  const orders = [order("0001", [unit("ORD-0001-1")])];
  const jobs = [job(1, "CANCELLED", ago(1), { fileName: "0001 - 3. Secretname (2).gcode" })];
  const texts = [
    "Cannot open 0001 - 3. Secretname (2).gcode",
    "Lost secretname",
    "Lost Secretfirst",
    "Lost secret engraving",
    "Lost Secretpet",
    "Lost Secret other.gcode",
    "Lost ORD-0001-1",
  ];
  for (const text of texts) {
    const found = find({ orders, jobs, alerts: [1, 2, 3].map((d) => alert(1, "error", text, ago(d))) });
    expect(found).toHaveLength(1);
    expect(JSON.stringify(found)).not.toMatch(/secret|ORD-/i);
  }
  expect(titles({ orders, jobs, alerts: [1, 2, 3].map((d) => alert(1, "error", texts[0], ago(d))) })).toEqual([
    "P1: Cannot open the file",
  ]);
});

it("puts what costs most first", () => {
  const alerts = [1, 2, 3].flatMap((d) => [
    alert(1, "error", "Heater fault", ago(d), 5),
    alert(2, "error", "Heater fault", ago(d), 50),
  ]);
  expect(find({ alerts }).map((p) => p.printerId)).toEqual([2, 1]);
});
