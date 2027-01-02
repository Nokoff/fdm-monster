import { alertsFor, lowUseAlert } from "@/services/farm/farm-alerts";
import type { FarmPattern } from "@/services/farm/farm-patterns";
import {
  type SummaryFacts,
  summaryDue,
  summaryMessage,
  tellsPatterns,
  unitsWithoutFile,
} from "@/services/farm/farm-summary";
import { filesFailedAlert, ordersStaleAlert } from "@/services/farm/silent-failures";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import type { PrinterOutlook } from "@/services/farm/night-outlook";
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import type { OrderRisk } from "@/services/heartfelt/order-forecast";

// Made-up printers and orders only
const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m).getTime();
const printer = (printerId: number, over: object = {}) =>
  ({
    printerId,
    name: `P${printerId}`,
    enabled: true,
    online: true,
    state: "printing",
    stateText: null,
    stateMessage: null,
    error: null,
    order: null,
    lastPrint: null,
    remainingSeconds: null,
    fileName: "a.gcode",
    ...over,
  }) as unknown as LivePrinterDto;

const message = (printers: LivePrinterDto[], over: Partial<SummaryFacts> = {}) =>
  summaryMessage({
    kind: "morning",
    now: at(7),
    since: new Date(2026, 0, 4, 20).getTime(),
    printers,
    alerts: printers.flatMap((p) => alertsFor(p, at(7))),
    ended: [],
    risks: [],
    waiting: 0,
    noFile: 0,
    unsliced: 0,
    ordersStaleSince: null,
    ...over,
  });
const hours = { from: 7, to: 21 };
const risk = (orderNumber: string) =>
  ({ orderNumber, express: false, shipBy: "2026-01-06", expectedAt: null, reason: "too few printers" }) as OrderRisk;

describe("snoozed alerts", () => {
  it("are named apart, without the reason, and ask for nothing", () => {
    const done = printer(1, { state: "complete", bedClear: false });
    const [bed] = alertsFor(done, at(7));
    const snooze = { until: new Date(2026, 0, 6, 7).toISOString(), reason: "Made-up reason", by: null, at: "" };
    const m = message([done, printer(2)], { alerts: [{ ...bed, snooze }] })!;
    expect(m.title).toContain("nothing to do");
    expect(m.body).toContain("Snoozed: P1 (");
    expect(m.body).toContain("until Tue 07:00");
    expect(m.body).not.toMatch(/Needs you|Made-up reason/);
  });
});

describe("summaryDue", () => {
  const due = (now: number, from = 7, to = 21) => {
    const d = summaryDue(now, { from, to });
    return d && [d.kind, new Date(d.dueAt).getHours()];
  };

  it("comes when the working hours start and an hour before they end", () => {
    expect(due(at(6, 59))).toBeNull();
    expect(due(at(7))).toEqual(["morning", 7]);
    expect(due(at(12))).toBeNull();
    expect(due(at(19, 59))).toBeNull();
    expect(due(at(20))).toEqual(["evening", 20]);
    expect(due(at(21))).toBeNull();
  });

  it("is still sent after a restart, while it is of use", () => {
    expect(due(at(8, 59))).toEqual(["morning", 7]);
    expect(due(at(9))).toBeNull();
    expect(due(at(20, 59))).toEqual(["evening", 20]);
  });

  it("handles hours until midnight and very short days", () => {
    expect(due(at(23, 30), 7, 24)).toEqual(["evening", 23]);
    expect(due(at(8, 30), 8, 9)).toEqual(["morning", 8]);
    expect(due(at(9), 8, 9)).toBeNull();
    expect(due(at(9, 30), 8, 10)).toEqual(["evening", 9]);
  });
});

describe("summaryMessage", () => {
  it("puts what to do first, most urgent on top, and names each printer once per job", () => {
    const m = message(
      [
        printer(1, { state: "complete" }),
        printer(2, { state: "error", stateText: "Heater" }),
        printer(3, { state: "cancelled" }),
        printer(4, { state: "idle" }),
        printer(5, { remainingSeconds: 7200 }),
        printer(6, { remainingSeconds: 3600 }),
      ],
      {
        ended: [
          { printerName: "P1", status: "COMPLETED" },
          { printerName: "P5", status: "COMPLETED" },
          { printerName: "P2", status: "FAILED" },
          { printerName: "P2", status: "FAILED" },
        ],
        risks: [risk("0001")],
        waiting: 3,
        unsliced: 1,
        noFile: 2,
      },
    )!;
    expect(m.title).toBe("☀️ Morning: 2 of 6 printing, 3 things to do");
    expect(m.body.split("\n")).toEqual([
      "Needs you:",
      "• Printer error (Heater): P2",
      "• Clear the bed: P1, P3",
      "• Start a print: P4",
      "",
      "Will miss ship-by date:",
      expect.stringContaining("#0001"),
      "",
      "Since Sun 20:00: 2 finished, 2 failed (P2 2×)",
      "Next done: P6 08:00, P5 09:00",
      "Prints: 3 ready to start (1 to slice first), 2 without a print file on the farm",
    ]);
  });

  it("does not ask for a print when none is waiting, and says nothing when nothing goes on", () => {
    expect(message([printer(1, { state: "idle" })])).toBeNull();
    expect(message([printer(1)], { kind: "evening" })).toEqual({
      title: "🌙 Evening: 1 of 1 printing, nothing to do",
      body: "",
    });
  });

  it("says in the evening what to start and how the night goes, without saying it twice", () => {
    const line = (printerId: number, kind: PrinterOutlook["kind"], text: string): PrinterOutlook => ({
      printerIds: [printerId],
      kind,
      text: `P${printerId}: ${text}`,
    });
    const printers = [
      printer(1, { state: "idle" }),
      printer(2, { remainingSeconds: 3600 }),
      printer(3, { state: "idle" }),
    ];
    const tonight = [line(1, "start", "start ORD-0001-1 (until ~08:10)"), line(2, "through", "prints until 06:30")];
    expect(message(printers, { kind: "evening", waiting: 2, tonight })).toEqual({
      title: "🌙 Evening: 1 of 3 printing, 2 things to do",
      body: [
        "Needs you:",
        "• Start a print: P3",
        "",
        "Tonight:",
        "• P1: start ORD-0001-1 (until ~08:10)",
        "• P2: prints until 06:30",
        "",
        "Prints: 2 ready to start",
      ].join("\n"),
    });

    const many = Array.from({ length: 9 }, (_, i) => line(i + 1, "through", "prints until 06:30"));
    expect(message(printers, { kind: "evening", tonight: many })!.body).toContain("• And 3 more, on the Live page");
    // With nothing waiting, a printer with nothing to start is no news
    const idle = [printer(1, { state: "idle" })];
    expect(message(idle, { kind: "evening", tonight: [line(1, "nothing", "nothing is ready")] })).toBeNull();
  });

  it("never names the figurine an offline printer was printing", () => {
    const order = { orderNumber: "0001", units: [{ ref: "ORD-0001-1", engraving: "Made Up Name" }] };
    const lastPrint = { fileName: "a.gcode", progress: 40, remainingSeconds: 60, order, seenAt: new Date(at(6)) };
    const m = message([printer(1, { online: false, state: "offline", lastPrint }), printer(2)], {
      risks: [risk("0002")],
    })!;
    expect(m.body).toContain("• Offline during a print: P1");
    expect(m.body).not.toContain("Made Up Name");
    expect(m.body).toContain("Will miss ship-by date (with 1 printer offline):");
  });

  it("leaves the forecast out when the whole farm is off, and caps long lists", () => {
    const off = message([printer(1, { online: false, state: "offline" })], { risks: [risk("0001")] })!;
    expect(off.body).toBe("Needs you:\n• Offline: P1");
    const many = message([printer(1)], { risks: Array.from({ length: 9 }, (_, i) => risk(`000${i}`)) })!;
    expect(many.body).toContain("• And 4 more, on the Live page");
  });

  it("tells on Monday mornings what keeps happening, but never sends a summary just for that", () => {
    const monday = at(7);
    expect(tellsPatterns("morning", monday, hours)).toBe(true);
    expect(tellsPatterns("evening", monday, hours)).toBe(false);
    expect(tellsPatterns("now", monday, hours)).toBe(false);
    expect(tellsPatterns("morning", monday + 24 * 3600_000, hours)).toBe(false);
    // Nobody is there on Mondays: Tuesday starts the week
    const closed = { ...hours, days: { 1: null } };
    expect(tellsPatterns("morning", monday, closed)).toBe(false);
    expect(tellsPatterns("morning", monday + 24 * 3600_000, closed)).toBe(true);
    expect(tellsPatterns("morning", monday + 48 * 3600_000, closed)).toBe(false);

    const patterns = [1, 2, 3, 4].map((n) => ({ title: `Title ${n}`, detail: `${n} times` }) as FarmPattern);
    expect(message([printer(1)], { patterns })!.body).toBe(
      "Keeps happening:\n• Title 1: 1 times\n• Title 2: 2 times\n• Title 3: 3 times",
    );
    expect(message([printer(1, { state: "idle" })], { patterns })).toBeNull();
  });

  it("warns that the orders may be out of date", () => {
    expect(message([printer(1)], { ordersStaleSince: at(4) })!.body).toContain(
      "No orders from the website since 04:00",
    );
  });

  it("lists the farm's own alerts, and low utilisation and old orders only once", () => {
    const alerts = [
      lowUseAlert(20, 50),
      ordersStaleAlert(at(4), "fetch failed", at(7)),
      filesFailedAlert([{ ref: "ORD-0001-1", version: 1, error: null, since: at(5) }]),
    ];
    const m = message([printer(1)], { alerts, ordersStaleSince: at(4) })!;
    expect(m.title).toContain("2 things to do");
    expect(m.body.split("\n")).toEqual([
      "Needs you:",
      "• Website orders not arriving (None since 04:00: cannot be reached)",
      "• A print file won't download (ORD-0001-1)",
    ]);
  });
});

it("counts paid units at Ready to Print without a file on the farm", () => {
  const unit = (over: object) => ({ stage: "ready_for_print", fileState: "none", printStatus: null, ...over });
  const units = [unit({}), unit({ fileState: "ready" }), unit({ removed: true }), unit({ stage: "modelling" })];
  const orders = [
    { status: "paid", units },
    { status: "cancelled", units },
  ] as unknown as HeartfeltOrderDto[];
  expect(unitsWithoutFile(orders)).toBe(1);
});
