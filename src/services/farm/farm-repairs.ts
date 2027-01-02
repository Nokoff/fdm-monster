/** Farm fork: whether a repair solved the problem it was for. Pure functions. */
import type { FarmRepair } from "@/entities/farm-repair.entity";
import { PATTERN_DAYS } from "./farm-patterns";

const DAY = 24 * 3600_000;
/** Without this many prints since, staying away says nothing */
const MIN_PRINTS = 5;
/** At this part of the old pace or more, it did not help */
const STILL_THERE = 0.5;

/**
 * quiet: not seen since, too early to tell. solved: not seen for 14 days of printing. less: seen, but clearly less often.
 * back: seen again about as often as before.
 */
export type RepairOutcome = "quiet" | "solved" | "less" | "back";

/** What happened since a repair, of the problem it should solve */
export interface SinceRepair {
  times: number;
  /** Prints that ended since: on its printer, or of its product */
  prints: number;
  lastAt: string | null;
}

export function repairOutcome(
  repair: Pick<FarmRepair, "doneAt" | "timesBefore">,
  since: SinceRepair,
  now: number,
): RepairOutcome {
  const days = (now - repair.doneAt.getTime()) / DAY;
  if (!since.times) return days >= PATTERN_DAYS && since.prints >= MIN_PRINTS ? "solved" : "quiet";
  const expected = ((repair.timesBefore ?? 0) * days) / PATTERN_DAYS;
  return since.times >= expected * STILL_THERE ? "back" : "less";
}

export function outcomeText(
  outcome: RepairOutcome,
  repair: Pick<FarmRepair, "doneAt" | "timesBefore">,
  since: SinceRepair,
  now: number,
) {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const days = Math.floor((now - repair.doneAt.getTime()) / DAY);
  const span = days ? `in ${count(days, "day")}` : "today";
  const prints = ` (${count(since.prints, "print")})`;
  const before = repair.timesBefore ? `, was ${repair.timesBefore} in ${PATTERN_DAYS} days` : "";
  const times = count(since.times, "time");
  return {
    quiet: `Not seen again yet ${span}${prints}${before}`,
    solved: `Solved: not seen again ${span}${prints}${before}`,
    less: `Less often: ${times} ${span}${prints}${before}`,
    back: `Came back: ${times} ${span}${prints}${before}`,
  }[outcome];
}
