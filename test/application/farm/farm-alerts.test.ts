import { alertsFor, heldAlerts, notPrintingBecause, utilisation, waitingUnits } from "@/services/farm/farm-alerts";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";

// Made-up printers and orders only
const printer = (over: object) =>
  ({
    printerId: 1,
    name: "Printer 1",
    enabled: true,
    online: true,
    state: "printing",
    stateText: null,
    stateMessage: null,
    error: null,
    order: null,
    ...over,
  }) as unknown as LivePrinterDto;
const ids = (over: object) => alertsFor(printer(over)).map((a) => a.id);

describe("alertsFor", () => {
  it("raises nothing for a printing, idle or disabled printer", () => {
    expect(ids({})).toEqual([]);
    expect(ids({ state: "idle" })).toEqual([]);
    expect(ids({ enabled: false, online: false })).toEqual([]);
  });

  it("tells a fault from a pause, and a pause by the printer from one by a person", () => {
    const kinds = (over: object) => alertsFor(printer(over)).map((a) => [a.id, a.severity]);
    expect(kinds({ state: "error", stateText: "Heater" })).toEqual([["1:error:Heater", "critical"]]);
    expect(kinds({ state: "paused", stateMessage: "Jam", printerState: "error" })).toEqual([
      ["1:pause-error:Jam", "critical"],
    ]);
    expect(kinds({ state: "paused", stateMessage: "Runout" })).toEqual([["1:pause-printer:Runout", "warning"]]);
    expect(kinds({ state: "paused" })).toEqual([["1:paused", "warning"]]);
  });

  it("asks for the bed until it is cleared", () => {
    expect(ids({ state: "complete", fileName: "a.gcode" })).toEqual(["1:complete:a.gcode"]);
    expect(ids({ state: "complete", fileName: "a.gcode", bedClear: true })).toEqual([]);
  });

  it("makes an offline printer urgent only when it was printing, and says what", () => {
    const seenAt = new Date(2026, 0, 5, 10, 0).toISOString();
    const lastPrint = { fileName: "dir/a.gcode", progress: 42.7, remainingSeconds: 7200, order: null, seenAt };
    const lost = printer({ online: false, state: "offline", error: "timed out", lastPrint });
    const at = (h: number) => alertsFor(lost, new Date(2026, 0, 5, h).getTime())[0];
    expect(at(11)).toMatchObject({ id: "1:offline", severity: "critical", title: "Offline during a print" });
    expect(at(11).detail).toBe("Was printing a at 42%, last seen 10:00. Due ~12:00 if it kept going");
    expect(at(13).detail).toMatch(/Should be done by now if it kept going$/);
    expect(alertsFor({ ...lost, lastPrint: null })[0]).toMatchObject({ severity: "warning", detail: "timed out" });
  });

  it("puts website warnings after the machine's own, never in red", () => {
    const warnings = [{ level: "error", code: "old_file_version", message: "v1 of 2" }];
    const order = { orderNumber: "0001", units: [{ ref: "ORD-0001-2", warnings, operationsUrl: null }] };
    expect(alertsFor(printer({ state: "paused", order })).map((a) => [a.title, a.severity, a.unit])).toEqual([
      ["Paused", "warning", null],
      ["Old file version", "warning", "#2"],
    ]);
  });
});

it("holds the alerts of a printer that is away", () => {
  const held = heldAlerts(["1:offline", "2:paused", "3:unknown"]);
  expect(["1:paused", "2:error:x", "3:complete:a", "11:paused"].map(held)).toEqual([true, false, true, false]);
});

describe("low utilisation", () => {
  it("counts printing printers among the enabled ones", () => {
    expect(utilisation([])).toBeNull();
    expect(
      utilisation([
        printer({}),
        printer({ state: "paused" }),
        printer({ online: false, state: "offline" }),
        printer({ enabled: false }),
      ]),
    ).toBe(33);
  });

  it("counts only units that could print now", () => {
    const unit = (n: number, over = {}) => ({
      ref: `ORD-0001-${n}`,
      stage: "ready_for_print",
      printStatus: null,
      jobStatus: null,
      sentToPrinterId: null,
      fileState: "ready",
      fileStorageId: "f",
      removed: false,
      ...over,
    });
    const units = [
      unit(1),
      unit(2, { stage: "printing", printStatus: "failed" }),
      unit(3, { stage: "final_approval" }),
      unit(4, { fileState: "pending" }),
      unit(5, { jobStatus: "QUEUED" }),
      unit(6, { sentToPrinterId: 1 }),
      unit(7),
      unit(8, { removed: true }),
      unit(9, { printStatus: "printed" }),
    ];
    const orders = [
      { status: "paid", units },
      { status: "cancelled", units: [unit(1)] },
    ] as unknown as HeartfeltOrderDto[];
    const on = printer({ order: { units: [{ ref: "ORD-0001-7" }] } });
    expect(waitingUnits(orders, [on])).toBe(2);
  });

  it("says why a printer is not printing", () => {
    expect(
      [{}, { state: "complete" }, { state: "complete", bedClear: true }, { state: "error" }, { online: false }].map(
        (o) => notPrintingBecause(printer(o)),
      ),
    ).toEqual([null, "clear the bed", "idle", "printer error", "offline"]);
  });
});
