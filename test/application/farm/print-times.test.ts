import { describe, expect, it } from "vite-plus/test";
import {
  factorFor,
  type FinishedPrint,
  learnTimes,
  NOTHING_LEARNED,
  printingSeconds,
} from "@/services/farm/print-times";

const HOUR = 3600_000;
const T0 = Date.UTC(2027, 0, 1);

/** Sliced at 10 hours; took that many times as long */
const print = (ratio: number, over: Partial<FinishedPrint> = {}): FinishedPrint => ({
  model: "Snapmaker U1",
  startedAt: T0,
  endedAt: T0 + ratio * 10 * HOUR,
  pauses: [],
  slicedSeconds: 36_000,
  figurine: false,
  ...over,
});
const many = (n: number, ratio: number, over: Partial<FinishedPrint> = {}) =>
  Array.from({ length: n }, () => print(ratio, over));

describe("printingSeconds", () => {
  it("leaves pauses out, counting overlapping ones once and only what falls inside the print", () => {
    const p = print(1, {
      pauses: [
        [T0 + 2 * HOUR, T0 + 4 * HOUR],
        [T0 + 3 * HOUR, T0 + 5 * HOUR],
        [T0 - HOUR, T0 + HOUR],
        [T0 + 9 * HOUR, T0 + 20 * HOUR],
        [T0 + 30 * HOUR, T0 + 40 * HOUR],
      ],
    });
    expect(printingSeconds(p)).toBe(5 * 3600);
  });
});

describe("learnTimes", () => {
  it("learns a factor per printer model", () => {
    const learned = learnTimes([...many(5, 1.2), ...many(6, 0.9, { model: "Bambu Lab P1S" })]);
    expect(learned.models).toEqual([
      { model: "Snapmaker U1", factor: 1.2, prints: 5 },
      { model: "Bambu Lab P1S", factor: 0.9, prints: 6 },
    ]);
    expect(factorFor(learned, "P1S")).toBe(0.9);
    expect(factorFor(learned, "X1C")).toBe(1);
    expect(factorFor(learned, null)).toBe(1);
  });

  it("learns nothing from too few prints, or from prints that agree on nothing", () => {
    expect(learnTimes(many(4, 1.2)).models).toEqual([]);
    expect(learnTimes([...many(3, 0.7), ...many(3, 2)]).models).toEqual([]);
    expect(learnTimes([])).toEqual(NOTHING_LEARNED);
  });

  it("is not moved by one print that waited unseen", () => {
    expect(learnTimes([...many(6, 1.1), print(2.4)]).models[0].factor).toBe(1.1);
  });

  it("does not count prints that were not timed from their start, short ones, or ones without a slicer time", () => {
    const unusable = [
      ...many(5, 0.2),
      ...many(5, 4),
      ...many(5, 1.2, { slicedSeconds: null }),
      ...many(5, 1, { endedAt: T0 + HOUR / 2, slicedSeconds: 1500 }),
      ...many(5, 1.2, { model: null }),
    ];
    expect(learnTimes(unusable).models).toEqual([]);
  });

  it("goes by the latest 30 prints", () => {
    const old = many(40, 1.5, { startedAt: T0 - 100 * HOUR, endedAt: T0 - 85 * HOUR });
    expect(learnTimes([...old, ...many(30, 1.1)]).models).toEqual([{ model: "Snapmaker U1", factor: 1.1, prints: 30 }]);
  });

  it("averages what figurines took, by the slicer's time where the print was not timed from its start", () => {
    const figurine = true;
    expect(learnTimes([print(1.2, { figurine }), print(0.1, { figurine }), print(2)]).figurineSeconds).toBe(39_600);
    // Without a slicer time the clock is all there is
    expect(learnTimes([print(0.8, { figurine, slicedSeconds: null })]).figurineSeconds).toBe(28_800);
  });
});
