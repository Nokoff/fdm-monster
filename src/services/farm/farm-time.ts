/**
 * Farm fork: what a printer's time goes to at a given moment, so the hours lost can be added up by cause. Pure
 * functions, so they can be tested without printers.
 */
import type { LivePrinterDto } from "./live-status.service";

export type TimeCause =
  | "printing"
  | "bed"
  | "not_started"
  | "fault"
  | "paused"
  | "offline"
  | "no_file"
  | "no_work"
  | "night";

/** The causes that cost production, in words. Printing and nights, when nobody is there, are not among them. */
export const LOST_LABELS: Record<Exclude<TimeCause, "printing" | "night">, string> = {
  bed: "Bed not cleared",
  not_started: "Free, with a print ready for it",
  fault: "Printer fault",
  paused: "Paused or stalled",
  offline: "Offline",
  no_file: "Free, waiting for a file or approval",
  no_work: "Free, nothing to print on it",
};
export type LostCause = keyof typeof LOST_LABELS;

export interface TimeContext {
  /** Someone is there to clear a bed or start a print */
  attended: boolean;
  /** It says it prints, but it does not move */
  stalled: boolean;
  /** Why a free printer has nothing running; only asked for when it is free */
  idle: "not_started" | "no_file" | "no_work";
}

/** Null for a printer that does not count: switched off in the app, or one that does not say what it does */
export function timeCause(p: LivePrinterDto, { attended, stalled, idle }: TimeContext): TimeCause | null {
  if (!p.enabled) return null;
  // Switched off for the night is no loss; lost during a print is, as far as anyone knows
  if (!p.online || p.state === "offline") return attended || p.lastPrint ? "offline" : "night";
  if (p.state === "unknown") return null;
  if (p.state === "error" || (p.state === "paused" && p.printerState === "error")) return "fault";
  if (p.state === "paused" || stalled) return "paused";
  if (p.state === "printing") return "printing";
  if (!attended) return "night";
  return isFree(p) ? idle : "bed";
}

export const isFree = (p: Pick<LivePrinterDto, "state" | "bedClear">) => p.state === "idle" || p.bedClear;

const two = (n: number) => String(n).padStart(2, "0");
/** "2026-01-05" in server time */
export function dayKey(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
