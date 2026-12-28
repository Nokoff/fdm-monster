import EventEmitter2 from "eventemitter2";
import { vi } from "vite-plus/test";
import { PrinterEventsCache } from "@/state/printer-events.cache";
import { bambuEvent } from "@/services/bambu/bambu-mqtt.adapter";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";

/** Klipper (Moonraker) job tracking: the adapter emits the Klipper objects themselves as notify_status_update. */
describe("PrinterEventsCache Klipper job tracking", () => {
  const printerId = 7;
  let emitter: EventEmitter2;
  let cache: PrinterEventsCache;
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
      getActivePrintJob: vi.fn().mockResolvedValue(null),
      markAsUnknown: vi.fn().mockResolvedValue(null),
    };
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    cache = new PrinterEventsCache(
      emitter,
      (() => logger) as any,
      jobs as any,
      { getValue: vi.fn().mockResolvedValue({ name: "U1" }) } as any,
      { handleJobStarted: vi.fn(), handleJobCompleted: vi.fn() } as any,
    );
  });

  it("logs each print, a shutdown and a lost connection once, on Klipper", async () => {
    const titles = () =>
      cache
        .getPrinterEventLog(printerId)
        .map((e) => e.title)
        .reverse();
    const summary = () =>
      emitter.emitAsync(moonrakerEvent("current"), {
        event: "current",
        printerId,
        payload: { state: { text: "Printing done soon", flags: { printing: false } }, job: { file: {} } },
      });
    await send({ state: "complete", filename: "old.gcode" });
    expect(titles()).toEqual([]);
    for (const state of ["printing", "paused", "printing", "complete", "printing", "cancelled"]) {
      await send({ state, filename: "part.gcode" });
      await summary();
    }
    expect(titles()).toEqual([
      "Print started",
      "Print paused",
      "Print resumed",
      "Print completed",
      "Print started",
      "Print stopped",
    ]);

    for (let i = 0; i < 3; i++) {
      await emitter.emitAsync(moonrakerEvent("WS_CLOSED"), {
        event: "WS_CLOSED",
        printerId,
        payload: "connection closed",
      });
    }
    await send({ state: "cancelled" });
    expect(titles().slice(6)).toEqual(["Printer connection lost", "Printer connection restored"]);

    await emitter.emitAsync(moonrakerEvent("notify_status_update"), {
      event: "notify_status_update",
      printerId,
      payload: {
        webhooks: { state: "shutdown", state_message: "Heater not heating\nadvice" },
        print_stats: { state: "printing" },
      },
    });
    expect(cache.getPrinterEventLog(printerId)[0]).toMatchObject({
      type: "error",
      detail: expect.stringContaining("Heater not heating"),
    });
  });

  it("follows a Bambu print, and takes one stopped by a person as cancelled", async () => {
    const report = (print: Record<string, unknown>, text = "Operational") =>
      emitter.emitAsync(bambuEvent("current"), {
        event: "current",
        printerId,
        payload: { state: { text, flags: {} }, print: { subtask_name: "Benchy", ...print } },
      });
    jobs.updateJobMetadata = vi.fn().mockResolvedValue(undefined);
    jobs.getActivePrintJob = vi.fn().mockResolvedValue({ id: 1, status: "PRINTING" });
    await report({ gcode_state: "IDLE" });
    await report({ gcode_state: "RUNNING" });
    await report({ gcode_state: "FAILED", print_error: 0x0300400c });
    expect(jobs.markFailed).not.toHaveBeenCalled();
    await report({ gcode_state: "RUNNING" });
    await report({ gcode_state: "FAILED", print_error: 0x03008016 });
    expect(jobs.markFailed).toHaveBeenCalledWith(printerId, "Benchy", expect.stringContaining("0300 8016"));
    expect(
      cache
        .getPrinterEventLog(printerId)
        .map((e) => e.title)
        .reverse(),
    ).toEqual(["Print started", "Print stopped", "Print started", "Printer error"]);
  });

  describe("a job left open from before a server restart", () => {
    const old = { id: 5, fileName: "part.gcode", startedAt: new Date(Date.now() - 3_600_000) };

    it.each([
      ["complete", "part.gcode", "markFinished"],
      ["cancelled", "part.gcode", "handlePrintCancelled"],
      ["error", "part.gcode", "markFailed"],
      ["complete", "other.gcode", "markAsUnknown"],
      ["standby", "", "markAsUnknown"],
    ])("is closed when the printer reports %s (%s)", async (state, filename, method) => {
      jobs.getActivePrintJob.mockResolvedValue(old);
      await send({ state, filename });
      await send({ state, filename });
      for (const m of ["markFinished", "handlePrintCancelled", "markFailed", "markAsUnknown"]) {
        expect(jobs[m]).toHaveBeenCalledTimes(m === method ? 1 : 0);
      }
    });

    it("leaves a job the farm has just sent alone", async () => {
      jobs.getActivePrintJob.mockResolvedValue({ ...old, startedAt: new Date(Date.now() + 1000) });
      await send({ state: "complete", filename: "part.gcode" });
      expect(jobs.markFinished).not.toHaveBeenCalled();
    });
  });

  it("starts the next job when the file changed while the connection was lost", async () => {
    await send({ state: "printing", filename: "a.gcode" });
    await send({ state: "printing", filename: "b.gcode" });
    await send({ state: "printing", filename: "b.gcode" });
    expect(jobs.markStarted.mock.calls.map((c) => c[1])).toEqual(["a.gcode", "b.gcode"]);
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
