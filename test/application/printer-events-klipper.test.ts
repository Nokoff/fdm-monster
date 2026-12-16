import EventEmitter2 from "eventemitter2";
import { vi } from "vite-plus/test";
import { PrinterEventsCache } from "@/state/printer-events.cache";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";

/** Klipper (Moonraker) job tracking: the adapter emits the Klipper objects themselves as notify_status_update. */
describe("PrinterEventsCache Klipper job tracking", () => {
  const printerId = 7;
  let emitter: EventEmitter2;
  let jobs: Record<string, ReturnType<typeof vi.fn>>;

  const send = (printStats: Record<string, unknown>, progress = 0.5) =>
    emitter.emitAsync(moonrakerEvent("notify_status_update"), {
      event: "notify_status_update",
      printerId,
      payload: { print_stats: printStats, display_status: { progress } },
    });

  beforeEach(() => {
    emitter = new EventEmitter2({ wildcard: true });
    jobs = {
      markStarted: vi.fn().mockResolvedValue({ id: 1, fileStorageId: 3, analysisState: "ANALYZED" }),
      markProgress: vi.fn().mockResolvedValue(null),
      markFinished: vi.fn().mockResolvedValue(null),
      markFailed: vi.fn().mockResolvedValue(null),
      handlePrintCancelled: vi.fn().mockResolvedValue(null),
    };
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    new PrinterEventsCache(
      emitter,
      (() => logger) as any,
      jobs as any,
      { getValue: vi.fn().mockResolvedValue({ name: "U1" }) } as any,
      { handleJobStarted: vi.fn(), handleJobCompleted: vi.fn() } as any,
    );
  });

  it("starts the job when the printer starts printing", async () => {
    await send({ state: "standby", filename: "" });
    await send({ state: "printing", filename: "part.gcode" });
    expect(jobs.markStarted).toHaveBeenCalledWith(printerId, "part.gcode", "U1");
    expect(jobs.markProgress).toHaveBeenCalledWith(printerId, "part.gcode", 50);
  });

  it("cancels the job when the print is cancelled, even with the filename cleared", async () => {
    await send({ state: "printing", filename: "part.gcode" });
    await send({ state: "cancelled", filename: "" });
    expect(jobs.handlePrintCancelled).toHaveBeenCalledTimes(1);
    expect(jobs.markFailed).not.toHaveBeenCalled();
  });

  it("cancels the job when a paused print is reset to standby", async () => {
    await send({ state: "printing", filename: "part.gcode" });
    await send({ state: "paused", filename: "part.gcode" });
    await send({ state: "standby", filename: "" });
    expect(jobs.handlePrintCancelled).toHaveBeenCalledTimes(1);
  });

  it("finishes the job once on completion", async () => {
    await send({ state: "printing", filename: "part.gcode" });
    await send({ state: "complete", filename: "part.gcode" }, 1);
    await send({ state: "complete", filename: "part.gcode" }, 1);
    expect(jobs.markFinished).toHaveBeenCalledTimes(1);
  });

  it("does not end a job on a state left over from the previous print", async () => {
    await send({ state: "cancelled", filename: "old.gcode" });
    await send({ state: "cancelled", filename: "old.gcode" });
    await send({ state: "complete", filename: "old.gcode" });
    expect(jobs.handlePrintCancelled).not.toHaveBeenCalled();
    expect(jobs.markFinished).not.toHaveBeenCalled();
  });

  it("fails the job with the printer's message on error", async () => {
    await send({ state: "printing", filename: "part.gcode" });
    await send({ state: "error", filename: "part.gcode", message: "Heater extruder not heating" });
    expect(jobs.markFailed).toHaveBeenCalledWith(printerId, "part.gcode", "Heater extruder not heating");
  });
});
