import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { mapBambuState } from "@/services/farm/live-status.mapper";
import { spoolAlerts } from "@/services/farm/planned-alerts";
import { shortagesOn, suggestPrinters } from "@/services/heartfelt/printer-suggestion";
import type { SpoolLeft } from "@/services/heartfelt/spool-check";

// Made-up spools only
const palette = [
  { name: "Black", hex: "#000000" },
  { name: "White", hex: "#FFFFFF" },
];
const need = (color: string, grams: number | null): HeartfeltFilament => ({ slot: 1, color, type: "PLA", grams });
const spool = (label: string, color: string, remainingGrams?: number): SpoolLeft => ({
  label,
  color,
  type: "PLA",
  loaded: true,
  remainingGrams,
});

describe("spools that may run out", () => {
  it("compares what the print needs with what is left", () => {
    const loaded = [spool("AMS 1·1", "#000000", 80), spool("AMS 1·2", "#FFFFFF", 500)];
    expect(shortagesOn([need("#000000", 120), need("#FFFFFF", 120)], loaded, palette)).toEqual([
      { label: "AMS 1·1", color: "#000000", paletteName: "Black", neededGrams: 120, leftGrams: 80 },
    ]);
    // Near enough to the end counts as short too: the printer only knows whole percents
    expect(shortagesOn([need("#000000", 75)], loaded)).toHaveLength(1);
    expect(shortagesOn([need("#000000", 70)], loaded)).toEqual([]);
  });

  it("counts spools of one colour together, and shades that share a spool", () => {
    const two = [spool("AMS 1·1", "#000000", 80), spool("AMS 1·3", "#000000", 100)];
    expect(shortagesOn([need("#000000", 120)], two)).toEqual([]);
    expect(shortagesOn([need("#000000", 100), need("#010101", 100)], two)).toMatchObject([
      { label: "AMS 1·1 + AMS 1·3", neededGrams: 200, leftGrams: 180 },
    ]);
  });

  it("says nothing when it cannot know", () => {
    expect(shortagesOn([need("#000000", 900)], [spool("T0", "#000000")])).toEqual([]);
    expect(shortagesOn([need("#000000", null)], [spool("A", "#000000", 5)])).toEqual([]);
    expect(shortagesOn([need("#000000", 900)], [spool("A", "#FFFFFF", 5)])).toEqual([]);
    expect(shortagesOn([need("#000000", 900)], [spool("A", "#000000", 5), spool("B", "#000000")])).toEqual([]);
  });

  it("reads what is left from a Bambu AMS", () => {
    const tray = (id: string, remain: number, tray_weight: string) => ({
      id,
      tray_type: "PLA",
      tray_color: "000000FF",
      remain,
      tray_weight,
    });
    const job = mapBambuState({
      gcode_state: "IDLE",
      ams: { ams: [{ id: "0", tray: [tray("0", 8, "1000"), tray("1", -1, "0"), tray("2", 50, "0")] }] },
    });
    expect(job.filaments.map((f) => f.remainingGrams)).toEqual([80, undefined, undefined]);
  });

  it("prefers a printer whose spools last", () => {
    const printer = (printerId: number, grams: number) => ({
      printerId,
      name: `P${printerId}`,
      enabled: true,
      online: true,
      state: "idle",
      remainingSeconds: null,
      printerModel: null,
      bedClear: true,
      loaded: [spool("AMS 1·1", "#000000", grams)],
    });
    const unit = { printerModel: null, filaments: [need("#000000", 120)] };
    const ranked = suggestPrinters(unit, [printer(1, 50), printer(2, 500)], palette);
    expect(ranked.map((s) => s.printerId)).toEqual([2, 1]);
    expect(ranked[1].reasons).toContain("Spool may run out: Black (AMS 1·1): needs 120 g, about 50 g left");
  });

  it("warns on the printer a unit was sent to, until it prints", () => {
    const printer = { printerId: 1, name: "P1", enabled: true, online: true, order: null };
    const filaments = [spool("AMS 1·1", "#000000", 50)];
    const unit = {
      ref: "ORD-0001-2",
      sentToPrinterId: 1,
      removed: false,
      printStatus: null,
      filaments: [need("#000000", 120)],
    };
    const alerts = (u: object = {}, p: object = {}) =>
      spoolAlerts(
        [{ ...printer, filaments, ...p }] as never,
        [{ number: "0001", units: [{ ...unit, ...u }] }] as never,
        palette,
      );
    expect(alerts()).toMatchObject([{ id: "1:spool:ORD-0001-2", unit: "#2", orderNumber: "0001" }]);
    expect(alerts({ printStatus: "printing" })).toEqual([]);
    expect(alerts({ sentToPrinterId: null })).toEqual([]);
    expect(alerts({}, { online: false })).toEqual([]);
  });
});
