/** Farm fork: the filament the open orders still need, per colour. Pure functions. */
import { type HeartfeltOrderDto, PRINTED_STAGES } from "./heartfelt-sync.service";
import { nearestPaletteName } from "./colour.util";

export interface FilamentNeed {
  /** Most needed first */
  filaments: {
    color: string;
    type: string | null;
    paletteName: string | null;
    /** For the units whose file says how much */
    grams: number;
    units: number;
    /** Units that use it without the farm knowing how much */
    unitsWithoutGrams: number;
    /** What is left on loaded spools whose printer says so; null when none does */
    loadedGrams: number | null;
  }[];
  /** Units whose colours are not known yet: their file is not on the farm or not sliced */
  unitsUnknown: number;
}

interface Spool {
  color: string | null;
  type: string | null;
  loaded: boolean;
  remainingGrams?: number;
}

/** Units that print now have their spools */
const toPrint = (orders: HeartfeltOrderDto[]) =>
  orders
    .filter((o) => o.status === "paid")
    .flatMap((o) => o.units)
    .filter(
      (u) =>
        !u.removed && u.printStatus !== "printed" && u.printStatus !== "printing" && !PRINTED_STAGES.includes(u.stage),
    );

export function filamentNeed(
  orders: HeartfeltOrderDto[],
  spools: Spool[],
  palette: { name: string; hex: string }[],
): FilamentNeed {
  const family = (type: string | null) => type?.trim().toUpperCase() || null;
  const keyOf = (color: string, type: string | null) =>
    `${nearestPaletteName(color, palette) ?? color.slice(0, 7).toUpperCase()}|${family(type)}`;
  const need = new Map<string, FilamentNeed["filaments"][number]>();
  let unitsUnknown = 0;
  for (const unit of toPrint(orders)) {
    const used = unit.filaments.filter((f) => f.color);
    if (!used.length) unitsUnknown++;
    // Two slots with the same filament are one spool
    for (const [key, same] of Map.groupBy(used, (f) => keyOf(f.color!, f.type))) {
      const color = same[0].color!;
      const entry = need.get(key) ?? {
        color,
        type: same[0].type,
        paletteName: nearestPaletteName(color, palette),
        grams: 0,
        units: 0,
        unitsWithoutGrams: 0,
        loadedGrams: null,
      };
      entry.grams += same.reduce((a, f) => a + (f.grams ?? 0), 0);
      entry.units++;
      if (same.some((f) => !f.grams)) entry.unitsWithoutGrams++;
      need.set(key, entry);
    }
  }
  for (const s of spools) {
    if (!s.loaded || !s.color || typeof s.remainingGrams !== "number") continue;
    const entry = need.get(keyOf(s.color, s.type));
    if (entry) entry.loadedGrams = (entry.loadedGrams ?? 0) + s.remainingGrams;
  }
  const filaments = [...need.values()].map((f) => ({
    ...f,
    grams: Math.ceil(f.grams),
    loadedGrams: f.loadedGrams === null ? null : Math.round(f.loadedGrams),
  }));
  return { filaments: filaments.sort((a, b) => b.grams - a.grams || b.units - a.units), unitsUnknown };
}

/** "1.2 kg" or "340 g" */
export const weight = (grams: number) => (grams >= 1000 ? `${(grams / 1000).toFixed(1)} kg` : `${grams} g`);

const MAX_TOLD = 6;

/** "Filament for the open orders: Black PLA 1.2 kg, White PLA 340 g. Not counted: 3 units without a sliced file" */
export function filamentLine({ filaments, unitsUnknown }: FilamentNeed): string | null {
  const known = filaments.filter((f) => f.grams);
  if (!known.length) return null;
  const named = known
    .slice(0, MAX_TOLD)
    .map((f) => `${[f.paletteName ?? f.color, f.type].filter(Boolean).join(" ")} ${weight(f.grams)}`);
  if (known.length > MAX_TOLD) named.push(`${known.length - MAX_TOLD} more colours`);
  // A unit can lack the grams of several colours; the most for one colour is a number that surely holds
  const missing = unitsUnknown + Math.max(0, ...filaments.map((f) => f.unitsWithoutGrams));
  const rest = missing ? `. Not counted: ${missing} ${missing === 1 ? "unit" : "units"} without a sliced file` : "";
  return `Filament for the open orders: ${named.join(", ")}${rest}`;
}
