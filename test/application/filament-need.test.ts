import { filamentLine, filamentNeed, weight } from "@/services/heartfelt/filament-need";

// Made-up orders and spools only
const palette = [
  { name: "Black", hex: "#000000" },
  { name: "White", hex: "#FFFFFF" },
];
const f = (color: string, grams: number | null, type = "PLA") => ({ slot: 0, color, type, grams });
const unit = (filaments: object[], over: object = {}) => ({
  removed: false,
  stage: "ready_for_print",
  printStatus: null,
  filaments,
  ...over,
});
const need = (units: object[], spools: object[] = [], status = "paid") =>
  filamentNeed([{ status, units }] as never, spools as never, palette);

describe("filament for the open orders", () => {
  it("adds up each colour over the units still to print", () => {
    const result = need(
      [
        unit([f("#000000", 100.2), f("#010101", 20), f("#FFFFFF", 30)]),
        unit([f("#000000", 900)], { printStatus: "failed", stage: "printing" }),
        unit([f("#000000", null), f("#FFFFFF", null)]),
        unit([]),
        unit([f("#000000", 500)], { printStatus: "printing" }),
        unit([f("#000000", 500)], { printStatus: "printed" }),
        unit([f("#000000", 500)], { stage: "qa" }),
        unit([f("#000000", 500)], { removed: true }),
      ],
      [
        { color: "#000000", type: "PLA", loaded: true, remainingGrams: 400.4 },
        { color: "#000000", type: "PETG", loaded: true, remainingGrams: 999 },
        { color: "#FFFFFF", type: "PLA", loaded: true },
      ],
    );
    expect(result).toMatchObject({
      filaments: [
        { paletteName: "Black", grams: 1021, units: 3, unitsWithoutGrams: 1, loadedGrams: 400 },
        { paletteName: "White", grams: 30, units: 2, unitsWithoutGrams: 1, loadedGrams: null },
      ],
      unitsUnknown: 1,
    });
    expect(filamentLine(result)).toBe(
      "Filament for the open orders: Black PLA 1.0 kg, White PLA 30 g. Not counted: 2 units without a sliced file",
    );
  });

  it("keeps materials apart, and says nothing without grams", () => {
    expect(need([unit([f("#000000", 10), f("#000000", 5, "PETG")])]).filaments.map((x) => x.grams)).toEqual([10, 5]);
    expect(filamentLine(need([unit([])]))).toBeNull();
    expect(need([unit([f("#000000", 10)])], [], "cancelled").filaments).toEqual([]);
    expect([weight(999), weight(1250)]).toEqual(["999 g", "1.3 kg"]);
  });
});
