/**
 * Farm fork: whether the loaded spools hold enough for a print, where the printer says how much is left on them (a
 * Bambu AMS with Bambu's own spools). Pure functions.
 */
import type { HeartfeltFilament } from "@/entities/heartfelt.entity";

/** A spool tells its rest in whole percents (10 g of a full one), and that is an estimate itself */
const MARGIN_GRAMS = 10;

export interface SpoolLeft {
  label: string;
  color: string | null;
  type: string | null;
  loaded: boolean;
  /** Null where the printer does not know */
  remainingGrams?: number | null;
}

export interface SpoolShortage {
  label: string;
  color: string;
  paletteName: string | null;
  neededGrams: number;
  leftGrams: number;
}

/**
 * The spools that may run out during the print. `distance` tells how far a spool is from a colour the print needs, null
 * when it cannot serve it. Spools of the same colour and material count together: the AMS goes on with the next one.
 */
export function spoolShortages(
  filaments: HeartfeltFilament[],
  loaded: SpoolLeft[],
  distance: (f: HeartfeltFilament, l: SpoolLeft) => number | null,
  nameOf: (color: string) => string | null,
): SpoolShortage[] {
  const spools = loaded.filter((l) => l.loaded && l.color);
  const perSpool = new Map<string, { spools: SpoolLeft[]; grams: number }>();
  for (const f of filaments) {
    if (!f.color || !f.grams) continue;
    let best: { spool: SpoolLeft; d: number } | null = null;
    for (const spool of spools) {
      const d = distance(f, spool);
      if (d !== null && (!best || d < best.d)) best = { spool, d };
    }
    // Not loaded: that is a swap, which is told elsewhere
    if (!best) continue;
    const { color, type } = best.spool;
    const entry = perSpool.get(`${color}|${type}`) ?? {
      spools: spools.filter((s) => s.color === color && s.type === type),
      grams: 0,
    };
    entry.grams += f.grams;
    perSpool.set(`${color}|${type}`, entry);
  }
  return [...perSpool.values()].flatMap(({ spools: same, grams }) => {
    if (same.some((s) => typeof s.remainingGrams !== "number")) return [];
    const left = same.reduce((a, s) => a + s.remainingGrams!, 0);
    if (grams + MARGIN_GRAMS <= left) return [];
    const { label, color } = same[0];
    return [
      {
        label: same.length > 1 ? same.map((s) => s.label).join(" + ") : label,
        color: color!,
        paletteName: nameOf(color!),
        neededGrams: Math.ceil(grams),
        leftGrams: Math.round(left),
      },
    ];
  });
}

/** "Black (AMS 1·2): needs 120 g, about 80 g left" */
export const shortageText = (s: SpoolShortage) =>
  `${s.paletteName ?? s.color} (${s.label}): needs ${s.neededGrams} g, about ${s.leftGrams} g left`;
