import { reprintAlerts } from "@/services/farm/planned-alerts";

// Made-up orders and printers only
const at = (d: number, h: number) => new Date(2026, 0, d, h).toISOString();
const now = new Date(2026, 0, 5, 10).getTime();
const failed = {
  ref: "ORD-0001-2",
  printStatus: "failed",
  stage: "printing",
  fileState: "ready",
  jobStatus: "FAILED",
  removed: false,
  sentToPrinterId: null,
};
const alerts = (unit: object = {}, next: object = {}, forecast: object = {}, order: object = {}) =>
  reprintAlerts(
    [
      { id: "hc_1", number: "0001", status: "paid", shipBy: "2026-01-07", units: [{ ...failed, ...unit }], ...order },
    ] as never,
    next as never,
    { at: "", workingPrinters: 2, orders: [], filesDue: [], reprints: [], ...forecast } as never,
    [
      { printerId: 1, name: "P1" },
      { printerId: 2, name: "P2" },
    ],
    now,
  );
const detail = (...args: Parameters<typeof alerts>) => alerts(...args)[0]?.detail;
const reprint = { ref: failed.ref, printerId: 2, startsAt: at(5, 14), endsAt: at(5, 20) };

describe("the plan for a failed print", () => {
  it("says where and when it goes again, and whether the order makes its date", () => {
    const next = { 1: { ref: failed.ref, expectedStart: at(5, 11), expectedEnd: at(5, 17) } };
    expect(alerts({}, next, { reprints: [reprint] })).toMatchObject([
      {
        id: "order:hc_1:reprint:ORD-0001-2",
        title: "ORD-0001-2 failed: print it again",
        detail: "Next on P1, start about 11:00, done about 17:00. Order #0001 still makes its ship-by date, Wed 7 Jan",
      },
    ]);
    expect(detail({}, {}, { reprints: [reprint] })).toMatch(
      /^After other prints on P2, start about 14:00, done about 20:00/,
    );
    expect(detail({ sentToPrinterId: 2 }, {}, { reprints: [reprint] })).toMatch(/^Sent to P2, start/);
    expect(detail({}, next, { orders: [{ orderId: "hc_1" }] })).toMatch(/Order #0001 will miss its ship-by date/);
  });

  it("does not promise a date it cannot know", () => {
    expect(detail()).toBe("No working printer can take it now. Ship by Wed 7 Jan");
    expect(detail({ stage: "print_fix" })).toBe(
      "It needs its print file first (now: Waiting for print fix). Ship by Wed 7 Jan",
    );
    expect(detail({}, {}, {}, { shipBy: null })).toBe("No working printer can take it now");
  });

  it("is over once it prints again, or no longer needs to", () => {
    expect(alerts({ printStatus: "printing" })).toEqual([]);
    expect(alerts({ jobStatus: "QUEUED" })).toEqual([]);
    expect(alerts({ stage: "qa" })).toEqual([]);
    expect(alerts({ removed: true })).toEqual([]);
    expect(alerts({}, {}, {}, { status: "cancelled" })).toEqual([]);
  });
});
