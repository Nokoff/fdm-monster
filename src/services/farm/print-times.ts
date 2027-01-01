/**
 * Farm fork: how long prints really take, against what the slicer said. Learned per printer model from the prints that
 * finished, so a date is worked out with the time a print will need. Pure functions, so they can be tested alone.
 */
import { normalizePrinterModel, printerModelMatches } from "./printer-model.util";

/** Older prints say less about today's profiles and firmware */
export const LEARN_DAYS = 90;
/** The latest prints of a model that count, and the fewest to go by */
const SAMPLE = 30;
const MIN_PRINTS = 5;
/** On a short print the heating and levelling weigh too much to say something about the long ones */
const MIN_SLICED_SECONDS = 3600;
/**
 * Outside these it was not the print that was timed: the server started halfway (the clock then starts again), or the
 * estimate was of another plate.
 */
const MIN_RATIO = 0.6;
const MAX_RATIO = 2.5;
/** When the middle half of the prints differ by more than this among themselves, there is no usual factor */
const MAX_SPREAD = 1.5;

const MIN_FIGURINE_SECONDS = 1800;
const MAX_FIGURINE_SECONDS = 72 * 3600;

type Span = [number, number];

/** A print that finished by itself */
export interface FinishedPrint {
  /** Of the printer it ran on */
  model: string | null;
  startedAt: number;
  endedAt: number;
  /** When it was paused, stalled or stood in error, as far as the alert history knows */
  pauses: Span[];
  /** From the sliced file; null when that was not read */
  slicedSeconds: number | null;
  /** A figurine of a website order, not a base or something else */
  figurine: boolean;
}

export interface LearnedModel {
  model: string;
  /** Prints take this many times the slicer's time */
  factor: number;
  prints: number;
}

export interface LearnedTimes {
  models: LearnedModel[];
  /** What a figurine took on average lately; null when none finished */
  figurineSeconds: number | null;
}

export const NOTHING_LEARNED: LearnedTimes = { models: [], figurineSeconds: null };

/** From start to end without the pauses; where those overlap, they count once */
export function printingSeconds({ startedAt, endedAt, pauses }: FinishedPrint): number {
  let paused = 0;
  let until = startedAt;
  for (const [from, to] of [...pauses].sort((a, b) => a[0] - b[0])) {
    const end = Math.min(to, endedAt);
    paused += Math.max(0, end - Math.max(from, until));
    until = Math.max(until, end);
  }
  return (endedAt - startedAt - paused) / 1000;
}

const plausible = (ratio: number) => ratio >= MIN_RATIO && ratio <= MAX_RATIO;
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
/** The value a share of the way up the sorted list */
function quantile(sorted: number[], share: number) {
  const at = (sorted.length - 1) * share;
  const low = Math.floor(at);
  return sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low);
}

export function learnTimes(prints: FinishedPrint[]): LearnedTimes {
  const latest = [...prints].sort((a, b) => b.endedAt - a.endedAt);
  const ratios = new Map<string, { model: string; values: number[] }>();
  const figurines: number[] = [];
  for (const p of latest) {
    const seconds = printingSeconds(p);
    const ratio = p.slicedSeconds ? seconds / p.slicedSeconds : null;
    if (p.figurine && figurines.length < SAMPLE) {
      // Not timed from its start: the slicer's time is closer
      const took = ratio !== null && !plausible(ratio) ? p.slicedSeconds! : seconds;
      if (took >= MIN_FIGURINE_SECONDS && took <= MAX_FIGURINE_SECONDS) figurines.push(took);
    }
    const key = normalizePrinterModel(p.model);
    if (!key || ratio === null || p.slicedSeconds! < MIN_SLICED_SECONDS || !plausible(ratio)) continue;
    const known = ratios.get(key) ?? { model: p.model!, values: [] };
    if (known.values.length < SAMPLE) known.values.push(ratio);
    ratios.set(key, known);
  }
  const models = [...ratios.values()].flatMap(({ model, values }) => {
    if (values.length < MIN_PRINTS) return [];
    const sorted = values.sort((a, b) => a - b);
    if (quantile(sorted, 0.75) / quantile(sorted, 0.25) > MAX_SPREAD) return [];
    // The middle one: a print that waited unseen for a night does not move it
    return [{ model, factor: Math.round(quantile(sorted, 0.5) * 100) / 100, prints: values.length }];
  });
  return { models, figurineSeconds: figurines.length ? Math.round(mean(figurines)) : null };
}

/** How many times the slicer's time a print on this model takes; 1 as long as that is not known */
export const factorFor = (learned: LearnedTimes, model: string | null | undefined) =>
  learned.models.find((m) => printerModelMatches(model, m.model))?.factor ?? 1;
