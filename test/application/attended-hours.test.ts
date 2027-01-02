import {
  closingTime,
  hoursText,
  isAttended,
  nextAttended,
  nextDayOpening,
  runsThroughNight,
  standsStillSeconds,
} from "@/services/heartfelt/attended-hours";
import { forecastRisks } from "@/services/heartfelt/order-forecast";
import { summaryDue } from "@/services/farm/farm-summary";
import { weeklyDue } from "@/services/farm/weekly-report";

const H = 3600;
const hours = { from: 7, to: 21 };
const always = { from: 0, to: 24 };
/** Monday 5 January 2026 */
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

describe("days that differ", () => {
  // Saturdays until 13:00, Sundays closed, and Monday 12 January 2026 off
  const week = { ...hours, days: { 0: null, 6: { from: 9, to: 13 } }, daysOff: ["2026-01-12"] };

  it("have their own hours, or nobody there", () => {
    expect(isAttended(at(9, 20), week)).toBe(true);
    expect([8, 9, 12, 13].map((h) => isAttended(at(10, h), week))).toEqual([false, true, true, false]);
    expect(isAttended(at(11, 12), week)).toBe(false);
    expect(nextAttended(at(9, 22), week)).toBe(at(10, 9));
    expect(nextAttended(at(10, 13), week)).toBe(at(13, 7));
    expect(nextDayOpening(at(10, 10), week)).toBe(at(13, 7));
    expect(closingTime(at(10, 10), week)).toBe(at(10, 13));
    expect(standsStillSeconds(at(10, 14), week)).toBe((at(13, 7) - at(10, 14)) / 1000);
  });

  it("end the day where hours run on through midnight", () => {
    const open = { ...always, days: { 0: null } };
    expect(closingTime(at(9, 12), open)).toBe(at(11, 0));
    expect(nextAttended(at(11, 5), open)).toBe(at(12, 0));
    expect(
      nextAttended(at(5, 12), { ...hours, days: Object.fromEntries([...Array(7).keys()].map((d) => [d, null])) }),
    ).toBeGreaterThan(at(5, 12));
  });

  it("get no summary when closed, and the weekly report on the first working day", () => {
    expect(summaryDue(at(11, 7), week)).toBeNull();
    expect(summaryDue(at(10, 12), week)).toEqual({ kind: "evening", dueAt: at(10, 12) });
    expect(weeklyDue(at(12, 8), week)).toBeNull();
    expect(weeklyDue(at(13, 8), week)).toBe(at(13, 7, 1));
    expect(weeklyDue(at(14, 8), week)).toBeNull();
    expect(weeklyDue(at(5, 8), week)).toBe(at(5, 7, 1));
  });

  it("read as one line", () => {
    expect(hoursText(hours, at(5, 8))).toBe("7:00 to 21:00 every day");
    expect(hoursText(week, at(5, 8))).toBe(
      "7:00 to 21:00 every day, except Saturday: 9:00 to 13:00, Sunday: nobody there. Days off: Mon 12 Jan",
    );
    expect(hoursText(week, at(13, 8))).not.toContain("Days off");
  });

  it("move an order up that should ship on a day nobody is there", () => {
    const unit = {
      ref: "ORD-0001-1",
      ready: true,
      stageLabel: "Ready to Print",
      printSeconds: 6 * H,
      sentToPrinterId: null,
      printing: null,
      printerModel: null,
      filaments: [],
      colourCount: 1,
    };
    const order = { orderId: "hc_1", orderNumber: "0001", shipBy: "2026-01-11", express: false, paidAt: null };
    const idle = { printerId: 1, name: "P1", enabled: true, online: true, state: "idle", remainingSeconds: null };
    const p = { ...idle, printerModel: null, bedClear: true, minColours: null, maxColours: null, loaded: [] };
    const risks = (h: typeof hours) =>
      forecastRisks([{ ...order, units: [unit] }] as never, [p] as never, h, at(10, 9));
    expect(risks(hours)).toEqual([]);
    expect(risks(week)).toMatchObject([
      {
        shipBy: "2026-01-11",
        reason: expect.stringContaining("nobody is there on that day, so it has to ship Sat 10 Jan"),
      },
    ]);
  });
});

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
