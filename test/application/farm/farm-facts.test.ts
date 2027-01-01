import {
  alertHistoryFacts,
  nextPrintFacts,
  orderFacts,
  printerFacts,
  printHistoryFacts,
} from "@/services/farm-ai/farm-facts";
import { alertsFor } from "@/services/farm/farm-alerts";

// Made-up printers and orders only. "Secret" marks everything that must not leave the farm.
const now = new Date(2026, 0, 5, 10).getTime();
const at = (h: number) => new Date(2026, 0, 5, h);
const fileOrder = {
  orderNumber: "0001",
  customerName: "Secret customer",
  units: [
    { ref: "ORD-0001-1", engraving: "Secret engraving", itemName: "Secret item", personalisation: { a: "Secret" } },
  ],
};
const printer = (over: object) => {
  const p = {
    printerId: 1,
    name: "P1",
    enabled: true,
    online: true,
    state: "printing",
    stateText: null,
    stateMessage: null,
    progress: 40,
    remainingSeconds: 3600,
    fileName: "Secret file.gcode",
    order: fileOrder,
    lastPrint: null,
    bedClear: false,
    filaments: [{ label: "T0", type: "PLA", name: null, color: "#FF0000", loaded: true }],
    ...over,
  } as any;
  return { ...p, alerts: alertsFor(p, now).map((a) => ({ ...a, since: new Date(now).toISOString() })) };
};
const unit = (over: object) => ({
  ref: "ORD-0001-1",
  stage: "ready_for_print",
  printStatus: null,
  printSeconds: 5400,
  fileState: "ready",
  printFile: { kind: "project", name: "Secret file.3mf" },
  shortName: "Couple",
  itemName: "Secret item",
  engraving: "Secret engraving",
  personalisation: { name: "Secret" },
  operationsUrl: "https://example.test/Secret",
  sentToPrinterId: 1,
  removed: false,
  ...over,
});

it("tells what each printer does and needs, without names or files", () => {
  const facts = printerFacts(
    [
      printer({}),
      printer({ state: "paused", printerState: "paused", stateMessage: "Runout in Secret file.gcode" }),
      printer({
        online: false,
        state: "offline",
        order: null,
        lastPrint: {
          fileName: "Secret file.gcode",
          progress: 70,
          remainingSeconds: 60,
          order: fileOrder,
          seenAt: at(9),
        },
      }),
      printer({ enabled: false }),
    ],
    now,
  );
  expect(facts).toMatchObject([
    { state: "printing", doneAt: "Mon 5 Jan 11:00", units: ["ORD-0001-1"], loaded: ["T0 PLA #FF0000"], needs: [] },
    { state: "paused", needs: [{ what: "Paused by the printer", detail: "Runout in the file" }] },
    { state: "offline", progressPercent: 70, lastSeen: "Mon 5 Jan 09:00", needs: [{ urgent: true }] },
    { state: "switched off in the app" },
  ]);
  expect(JSON.stringify(facts)).not.toContain("Secret");
});

it("lists what is left to print by ship-by date, without names, notes or links", () => {
  const order = (number: string, shipBy: string | null, units: object[], over = {}) =>
    ({ number, shipBy, status: "paid", customerName: "Secret", notes: "Secret", units, ...over }) as any;
  const facts = orderFacts(
    [
      order("0003", null, [unit({})]),
      order("0002", "2026-01-09", [unit({}), unit({ printStatus: "printed" })]),
      order("0001", "2026-01-07T00:00:00", [unit({})], { priority: "express" }),
      order("0004", "2026-01-06", [unit({ stage: "qa" })]),
      order("0005", "2026-01-06", [unit({})], { status: "cancelled" }),
    ],
    [{ printerId: 1, name: "P1" }],
  );
  expect(facts.map((o) => [o.order, o.shipBy, o.unitsPrinted])).toEqual([
    ["0001", "2026-01-07", 0],
    ["0002", "2026-01-09", 1],
    ["0003", null, 0],
  ]);
  expect(facts[0]).toMatchObject({
    express: true,
    toPrint: [{ product: "Couple", printHours: 1.5, fileOnFarm: true, mustBeSliced: true, sentTo: "P1" }],
  });
  expect(JSON.stringify(facts)).not.toContain("Secret");
});

it("passes on the suggested next prints with the colours to load", () => {
  const suggestion = {
    ref: "ORD-0001-1",
    customerName: "Secret",
    engraving: "Secret",
    itemName: "Secret",
    shipBy: "2026-01-07",
    matchedColours: 1,
    neededColours: 2,
    coloursChecked: true,
    missing: [{ color: "#FFFFFF", type: "PLA", paletteName: "White" }],
    expectedEnd: at(22).toISOString(),
    standsStillSeconds: 9 * 3600,
    endEstimated: false,
  } as any;
  const facts = nextPrintFacts({ "1": suggestion }, [
    { printerId: 1, name: "P1" },
    { printerId: 2, name: "P2" },
  ]);
  expect(facts).toMatchObject([
    {
      printer: "P1",
      unit: "ORD-0001-1",
      coloursLoaded: "1 of 2",
      coloursToLoad: ["White"],
      expectedEnd: "Mon 5 Jan 22:00",
      hoursStandingStillAfter: 9,
    },
  ]);
  expect(JSON.stringify(facts)).not.toContain("Secret");
});

it("adds up the history per printer", () => {
  const job = (status: string, h: number, statusReason: string | null = null) =>
    ({
      printerName: "P1",
      status,
      statusReason,
      fileName: "Secret.gcode",
      startedAt: at(h - 2),
      endedAt: at(h),
    }) as any;
  const prints = printHistoryFacts([job("COMPLETED", 4), job("FAILED", 6, "Jam in Secret.gcode"), job("CANCELLED", 8)]);
  expect(prints.perPrinter).toEqual([{ printer: "P1", finished: 1, failed: 1, cancelled: 1, printHours: 6 }]);
  expect(prints.problems.map((p) => [p.what, p.reason])).toEqual([
    ["cancelled", null],
    ["failed", "Jam in the file"],
  ]);

  const alert = (title: string, from: number, to: number | null) =>
    ({ printerName: "P1", title, startedAt: at(from), endedAt: to === null ? null : at(to) }) as any;
  expect(alertHistoryFacts([alert("Paused", 3, 4), alert("Finished", 5, 6), alert("Finished", 8, null)], now)).toEqual([
    { printer: "P1", what: "Finished", times: 2, totalMinutes: 180, longestMinutes: 120 },
    { printer: "P1", what: "Paused", times: 1, totalMinutes: 60, longestMinutes: 60 },
  ]);
});
