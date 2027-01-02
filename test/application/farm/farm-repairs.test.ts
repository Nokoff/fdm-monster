import { type PatternFacts, sincePattern } from "@/services/farm/farm-patterns";
import { repairOutcome } from "@/services/farm/farm-repairs";

// Made-up printers and prints only
const DAY = 24 * 3600_000;
const now = new Date(2026, 0, 29, 12).getTime();
const ago = (days: number) => new Date(now - days * DAY);

describe("how a repair turned out", () => {
  const outcome = (days: number, timesBefore: number, times: number, prints = 20) =>
    repairOutcome({ doneAt: ago(days), timesBefore }, { times, prints, lastAt: null }, now);

  it("is solved only after 14 days with prints", () => {
    expect(outcome(6, 5, 0)).toBe("quiet");
    expect(outcome(20, 5, 0, 2)).toBe("quiet");
    expect(outcome(14, 5, 0)).toBe("solved");
  });

  it("compares with how often it happened before", () => {
    expect(outcome(1, 4, 1)).toBe("back");
    expect(outcome(14, 8, 2)).toBe("less");
    expect(outcome(14, 8, 4)).toBe("back");
  });
});

describe("what happened since", () => {
  const job = (id: number, printerId: number, days: number, status = "COMPLETED") => ({
    id,
    printerId,
    fileName: "part.gcode",
    status,
    statusReason: null,
    startedAt: new Date(now - days * DAY - 3600_000),
    endedAt: ago(days),
  });
  const alert = (key: string, printerId: number, days: number, detail: string | null = null) => ({
    key,
    title: "Offline during a print",
    detail,
    printerId,
    startedAt: ago(days),
    endedAt: new Date(now - days * DAY + 600_000),
  });
  const facts = {
    now,
    jobs: [job(1, 1, 9, "FAILED"), job(2, 1, 3), job(3, 1, 2, "FAILED"), job(4, 2, 1)],
    alerts: [
      alert("1:error:x", 1, 6, "extruder[2] filament tangle"),
      alert("1:error:x", 1, 4, "extruder[2] filament tangle"),
      alert("1:error:x", 1, 1, "extruder[0] filament tangle"),
      alert("2:offline", 2, 1.5),
    ],
    printers: [],
    orders: [],
    jobsSince: null,
    alertsSince: null,
  } as unknown as PatternFacts;
  const since = (id: string) => sincePattern(facts, id, now - 5 * DAY);

  it("counts the same problem, toolhead, printer or outage after the repair only", () => {
    expect(since("1:tangle:T2")).toEqual({ times: 1, prints: 2, lastAt: ago(4).toISOString() });
    expect(since("1:tangle:any")).toMatchObject({ times: 2 });
    expect(since("2:tangle:any")).toMatchObject({ times: 0, prints: 1 });
    expect(since("printer:1")).toEqual({ times: 1, prints: 2, lastAt: ago(2).toISOString() });
    expect(since("2:offline")).toMatchObject({ times: 1, prints: 1 });
    expect(since("farm:offline")).toMatchObject({ times: 0, prints: 3 });
    expect(since("something else")).toBeNull();
  });
});
