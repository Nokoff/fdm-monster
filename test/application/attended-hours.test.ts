import { closingTime, runsThroughNight, standsStillSeconds } from "@/services/heartfelt/attended-hours";

const H = 3600;
const hours = { from: 7, to: 21 };
const always = { from: 0, to: 24 };
/** Monday 5 January 2026 */
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

describe("a print that ends when no one is there", () => {
  it("leaves the printer standing still until opening", () => {
    expect(standsStillSeconds(at(5, 15), hours)).toBe(0);
    expect(standsStillSeconds(at(5, 22, 40), hours)).toBe(8 * H + 1200);
    expect(standsStillSeconds(at(6, 2), hours)).toBe(5 * H);
    expect(standsStillSeconds(at(6, 7), hours)).toBe(0);
  });

  it("waits all night too when it ends too close to closing to start another", () => {
    expect(standsStillSeconds(at(5, 20, 44), hours)).toBe(0);
    expect(standsStillSeconds(at(5, 20, 50), hours)).toBe(10 * H + 600);
    // Open until midnight: the turnaround runs into the next day
    expect(standsStillSeconds(at(5, 23, 50), { from: 7, to: 24 })).toBe(7 * H + 600);
  });

  it("never waits where someone is always there", () => {
    for (let h = 0; h < 24; h++) expect(standsStillSeconds(at(5, h, 55), always)).toBe(0);
    expect(closingTime(at(5, 12), always)).toBeNull();
    expect(runsThroughNight(at(5, 20), at(6, 9), always)).toBe(false);
  });

  it("goes by the clock on the wall when the clocks change", () => {
    // Nights around the European and American changes, whichever time zone the tests run in
    for (const [month, day] of [
      [2, 28],
      [9, 24],
      [2, 7],
      [9, 31],
    ]) {
      const end = new Date(2026, month, day, 22).getTime();
      const opening = new Date(2026, month, day + 1, 7).getTime();
      expect(standsStillSeconds(end, hours)).toBe((opening - end) / 1000);
    }
  });

  it("knows which prints run through the night", () => {
    expect(runsThroughNight(at(5, 20), at(6, 8, 10), hours)).toBe(true);
    // Minutes before opening is as good
    expect(runsThroughNight(at(5, 20), at(6, 6, 30), hours)).toBe(true);
    expect(runsThroughNight(at(5, 20), at(6, 4), hours)).toBe(false);
    expect(runsThroughNight(at(5, 8), at(5, 16), hours)).toBe(false);
    // Longer than a night and a day: what counts is the night it ends in
    expect(runsThroughNight(at(5, 12), at(6, 18), hours)).toBe(true);
    expect(runsThroughNight(at(5, 12), at(6, 23), hours)).toBe(false);
  });
});
