import {
  failingFiles,
  filesFailedAlert,
  ordersStaleAlert,
  ordersStaleSince,
  plainReason,
  type StallClock,
  stallClock,
  stalledAlert,
  statusStuckAlert,
} from "@/services/farm/silent-failures";
import { mapBambuState, mapMoonrakerStatus } from "@/services/farm/live-status.mapper";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import { BambuType, MoonrakerType } from "@/services/printer-api.interface";

// Made-up printers and orders only
const MIN = 60_000;
const start = new Date(2026, 0, 5, 10).getTime();

const dto = (printerType: number, job: object, over: object = {}) =>
  ({
    printerId: 1,
    name: "P1",
    printerType,
    enabled: true,
    online: true,
    order: null,
    ...job,
    ...over,
  }) as LivePrinterDto;
const klipper = (minute: number, progress: number, layer: number | null, over: object = {}) =>
  dto(
    MoonrakerType,
    mapMoonrakerStatus({
      print_stats: {
        state: "printing",
        filename: "a.gcode",
        print_duration: minute * 60,
        info: { current_layer: layer, total_layer: 200 },
      },
      virtual_sdcard: { progress },
    }),
    over,
  );
const bambu = (percent: number, minutesLeft: number, layer: number, over: object = {}) =>
  dto(
    BambuType,
    mapBambuState({
      gcode_state: "RUNNING",
      subtask_name: "a",
      mc_percent: percent,
      mc_remaining_time: minutesLeft,
      layer_num: layer,
    }),
    over,
  );

/** Looks at the printer every 15 s, as the task does, and returns the minutes at which the alert first showed */
function watch(minutes: number, at: (minute: number) => LivePrinterDto) {
  let clock: StallClock | null = null;
  for (let t = 0; t <= minutes; t += 0.25) {
    const p = at(t);
    clock = stallClock(clock, p, start + t * MIN);
    const alert = stalledAlert(p, clock ?? undefined, start + t * MIN);
    if (alert) return { minute: t, alert };
  }
  return null;
}

describe("a stalled print", () => {
  it("is found on Klipper although its time left, worked out from the time elapsed, keeps moving", () => {
    expect(klipper(10, 0.423, 12).remainingSeconds).not.toBe(klipper(20, 0.423, 12).remainingSeconds);
    const found = watch(60, (t) => klipper(t, t < 5 ? 0.4 : 0.423, 12))!;
    expect(found.minute).toBe(35);
    expect(found.alert).toMatchObject({
      id: "1:stalled",
      severity: "warning",
      title: "Print not moving",
      detail: "No progress since 10:05, at 42%, layer 12",
    });
  });

  it("is found on Bambu when percent, layer and minutes left all stand still", () => {
    expect(watch(60, () => bambu(42, 300, 12))?.minute).toBe(30);
  });

  it("is not a long layer or a percent that takes long", () => {
    expect(watch(180, (t) => bambu(42, 600 - Math.floor(t), 12))).toBeNull();
    expect(watch(180, (t) => bambu(42, 600, 12 + Math.floor(t / 25)))).toBeNull();
    expect(watch(180, (t) => klipper(t, 0.4 + Math.floor(t / 20) / 1000, 12))).toBeNull();
  });

  it("gives heating and calibrating longer, also when the file's header counts as progress", () => {
    expect(watch(44, () => klipper(0, 0.012, 0))).toBeNull();
    const found = watch(60, () => klipper(0, 0.012, 0))!;
    expect(found.minute).toBe(45);
    expect(found.alert.detail).toBe("No progress since 10:00, before the first layer");
    expect(watch(44, () => bambu(0, 0, 0))).toBeNull();
  });

  it("starts again with a new file, a filament change and a pause", () => {
    expect(watch(55, (t) => klipper(t, 0.4, 12, { fileName: t < 28 ? "a" : "b" }))).toBeNull();
    const spool = (t: number) => ({ filaments: [{ label: t < 28 ? "T0" : "T1", active: true }] });
    expect(watch(55, (t) => klipper(t, 0.4, 12, spool(t)))).toBeNull();
    expect(watch(85, (t) => klipper(t, 0.4, 12, t >= 28 && t < 58 ? { state: "paused" } : {}))).toBeNull();
  });

  it("does not count the time a printer was offline, and goes on counting after it", () => {
    const away = (t: number) => (t >= 20 && t < 80 ? { online: false, state: "offline" } : {});
    expect(watch(120, (t) => klipper(t, 0.4, 12, away(t)))?.minute).toBeCloseTo(90.25);
  });

  it("is not a printer that says nothing about its progress", () => {
    expect(watch(60, () => klipper(0, 0.4, null, { progress: null }))).toBeNull();
  });

  it("is not a disabled, idle or finished printer", () => {
    for (const over of [{ enabled: false }, { state: "idle" }, { state: "complete" }]) {
      expect(watch(60, (t) => klipper(t, 0.4, 12, over))).toBeNull();
    }
  });
});

describe("the website link", () => {
  it("counts from the last orders, or from the start when none ever came", () => {
    const now = start + 60 * MIN;
    expect(ordersStaleSince(now - 29 * MIN, start, now, MIN)).toBeNull();
    expect(ordersStaleSince(now - 31 * MIN, start, now, MIN)).toBe(now - 31 * MIN);
    expect(ordersStaleSince(now - 31 * MIN, start, now, 20 * MIN)).toBeNull();
    expect(ordersStaleSince(null, start, start + 29 * MIN, MIN)).toBeNull();
    expect(ordersStaleSince(null, start, now, MIN)).toBe(start);
    expect(ordersStaleAlert(null, null, now).detail).toBe("None received yet");
  });

  it("gives reasons in plain words, never the error itself", () => {
    const secret = "https://files.example.com/a.3mf?signature=abc";
    expect(
      [
        "/api/print-farm/orders returned HTTP 401 unauthorized: bad key",
        "Download returned HTTP 503",
        "The operation was aborted due to timeout",
        "fetch failed",
        "SHA-256 mismatch: got a, expected b",
        "Unexpected /orders reply: expected { orders: [...], at }",
        `Failed to parse URL from ${secret}`,
        null,
      ].map(plainReason),
    ).toEqual([
      "access refused (HTTP 401)",
      "server error (HTTP 503)",
      "no answer in time",
      "cannot be reached",
      "the file arrives damaged",
      "an answer the farm does not understand",
      "see the server log",
      null,
    ]);
  });

  it("says how many updates wait", () => {
    const alert = statusStuckAlert({ waiting: 3, since: start, error: "x HTTP 500" }, start + 60 * MIN);
    expect(alert.detail).toBe("3 waiting since 10:00: server error (HTTP 500)");
  });

  it("keeps a file's clock through a retry, and starts it again for a new version", () => {
    const file = (error: string | null, version = 1) => ({ ref: "ORD-0001-1", version, error });
    const first = failingFiles([], [file("HTTP 404")], 1);
    expect(failingFiles([], [file(null)], 1)).toEqual([]);
    expect(failingFiles(first, [file(null)], 2)).toEqual([{ ...file("HTTP 404"), since: 1 }]);
    expect(failingFiles(first, [file("HTTP 404", 2)], 3)).toMatchObject([{ since: 3 }]);
    expect(failingFiles(first, [], 4)).toEqual([]);
  });

  it("names the units, with the reason when it is the same for all", () => {
    const file = (n: number, error: string) => ({ ref: `ORD-0001-${n}`, version: 1, error, since: 1 });
    expect(filesFailedAlert([file(2, "HTTP 404"), file(1, "HTTP 404")])).toMatchObject({
      title: "2 print files won't download",
      detail: "ORD-0001-1, ORD-0001-2: not found (HTTP 404)",
    });
    const many = Array.from({ length: 9 }, (_, i) => file(i + 1, i ? "HTTP 404" : "fetch failed"));
    expect(filesFailedAlert(many).detail).toMatch(/ORD-0001-8 and 1 more$/);
  });
});
