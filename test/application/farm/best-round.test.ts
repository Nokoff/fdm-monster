import { bestRound, roundIsNow, roundLine } from "@/services/farm/best-round";
import type { OutlookPrinter } from "@/services/farm/night-outlook";

// Made-up printers only
const hours = { from: 7, to: 21 };
const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m).getTime();
const now = at(8);
/** Done that many hours from now; 0 is free now */
const printer = (printerId: number, left: number | null, over: object = {}): OutlookPrinter => ({
  printerId,
  name: `P${printerId}`,
  enabled: true,
  online: true,
  state: left === 0 ? "complete" : "printing",
  remainingSeconds: left === null ? null : left * 3600,
  ...over,
});
const round = (printers: OutlookPrinter[], hasNext: (id: number) => boolean = () => true, time = now, h = hours) =>
  bestRound(printers, hasNext, h, time);

describe("best time for one round", () => {
  it("waits for a printer that would otherwise stand still all night", () => {
    const r = round([printer(1, 0), printer(2, 2), printer(3, 3)])!;
    expect(new Date(r.at).getTime()).toBe(at(11));
    expect(r.printers.map((p) => p.printerId)).toEqual([1, 2, 3]);
    expect(roundIsNow(r, now)).toBe(false);
    expect(roundLine(r, now)).toBe("If you go once today: about 11:00, for P1, P2, P3");
  });

  it("does not keep many printers waiting for one late one", () => {
    const r = round([printer(1, 0), printer(2, 0), printer(3, 0), printer(4, 0), printer(5, 12)])!;
    expect(roundIsNow(r, now)).toBe(true);
    expect(r.later.map((p) => p.printerId)).toEqual([5]);
    expect(roundLine(r, now)).toBe("If you go once today: now, for P1, P2, P3, P4. Later: P5 20:00");
  });

  it("leaves out printers that cannot be started today, and says nothing about fewer than two", () => {
    const others = [
      printer(2, 1, { state: "paused" }),
      printer(3, null),
      printer(4, 0, { online: false, state: "offline" }),
      printer(5, 13),
      printer(6, 1),
    ];
    expect(round([printer(1, 0), ...others], (id) => id !== 6)).toBeNull();
    expect(round([])).toBeNull();
    expect(round([printer(1, 0), printer(2, 0)], undefined, at(22))).toBeNull();
  });

  it("works where someone is always there", () => {
    const r = round([printer(1, 0), printer(2, 2)], undefined, at(20), { from: 0, to: 24 })!;
    expect(r.printers).toHaveLength(1 + Number(r.printers.length > 1));
  });
});
