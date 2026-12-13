import type { MoonrakerTarget } from "./power-loss-resume";

/**
 * Farm fork: resumes a Snapmaker U1 print that was paused by a FALSE-POSITIVE filament tangle alert
 * ("// [filament_entangle_detect] extruder[N] filament has tangled!") on a toolhead the operator chose.
 * Server version of tools/u1-autoresume.mjs.
 *
 * Safety:
 *  - Only acts when the printer is paused AND the latest "// Pausing..." in the console came within 30 s of a
 *    tangle alert for one of the chosen toolheads. Any other pause (manual, runout, error) is left alone, and
 *    reported once as "left".
 *  - A resume the printer could not carry out counts as a new pause, caused by the alert logged with the failure.
 *  - Waits a grace period after the pause, so a person can step in.
 *  - Stops resuming a printer that pauses too often (possibly a real tangle) and reports it once.
 */
export type TangleAction = "resume" | "gave-up" | "left";

export interface TangleEvent {
  at: string;
  printerId: number;
  printerName: string;
  action: TangleAction;
  message: string;
}

export interface TangleResumeOptions {
  /** Seconds to wait after the pause before resuming */
  graceMs: number;
  /** Resumes per printer per hour before giving up */
  maxPerHour: number;
  /** How far back to read the console */
  consoleLines: number;
  requestTimeoutMs: number;
}

const DEFAULTS: TangleResumeOptions = {
  graceMs: 15_000,
  maxPerHour: 30,
  consoleLines: 150,
  requestTimeoutMs: 6000,
};

const PAUSING_RE = /\/\/ Pausing\.\.\./;
const RESUMING_RE = /\/\/ Resuming\.\.\./;
/** The U1 could not carry out a resume: it stays paused, without logging "Pausing..." again */
const RESUME_FAILED_RE = /\/\/ !! Resumes error!/;
/** The fault that made a resume fail is logged just after "Resumes error!" (in the same second) */
const FAILURE_WINDOW_S = 5;
/**
 * Console messages that pause a print and that an operator can mark as false on a toolhead: a filament tangle alert,
 * and the U1 feeder's "extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!" (an abnormal
 * encoder wheel speed while loading filament). `label` is how the reason reads in the events.
 */
export type AlertKind = "tangle" | "feeder";

/** The toolheads (extruder indexes) chosen to be resumed, per kind of alert; each kind has its own switch */
export type ResumeChoice = Partial<Record<AlertKind, number[]>>;

const ALERT_PATTERNS: { kind: AlertKind; re: RegExp; label: string }[] = [
  { kind: "tangle", re: /filament_entangle_detect\].*extruder\[(\d+)\].*tangled/i, label: "tangle alert" },
  { kind: "feeder", re: /extruder\[(\d+)\].*error:\s*wheel_speed/i, label: "feeder wheel speed alert" },
];

function matchAlert(message: string): { kind: AlertKind; extruder: number; label: string } | null {
  for (const p of ALERT_PATTERNS) {
    const match = p.re.exec(message);
    if (match) return { kind: p.kind, extruder: Number(match[1]), label: p.label };
  }
  return null;
}
/**
 * The alert is logged before the pause it causes, but the U1 finishes its queued moves first: seen 5.4 s
 * apart on 2026-12-10. Measured in seconds, not console lines, since a temperature line is logged every second.
 */
export const CAUSE_WINDOW_S = 30;
/** How far back to look for an alert to explain a pause that was left alone */
const NEAR_WINDOW_S = 120;

interface GcodeLine {
  message: string;
  time: number;
  type?: string;
}

export interface TangleAlert {
  extruder: number;
  kind: AlertKind;
  /** What the alert is called in the events, e.g. "tangle alert" */
  label: string;
  /** Seconds between the alert and the pause */
  secondsBefore: number;
  message: string;
}

export interface PauseInfo {
  time: number;
  resumedAfter: boolean;
  /** Extruder index of the alert that caused the pause, if any */
  extruder: number | null;
  /** The kind of alert that caused the pause, and what it is called in the events (e.g. "tangle alert") */
  kind: AlertKind | null;
  label: string | null;
  cause: string | null;
  /** The latest alert before the pause (up to 2 minutes back), even one too early to have caused it */
  alert: TangleAlert | null;
}

const toAlert = (match: NonNullable<ReturnType<typeof matchAlert>>, message: string, secondsBefore: number) => ({
  ...match,
  secondsBefore,
  message: message.replace(/^(\/\/|!!)\s*/, "").trim(),
});

/** The alert logged straight after a failed resume, which is why the print is still paused */
function alertAfterFailure(store: GcodeLine[], failureIdx: number): TangleAlert | null {
  for (const g of store.slice(failureIdx + 1)) {
    if (g.time - store[failureIdx].time > FAILURE_WINDOW_S || RESUMING_RE.test(g.message)) break;
    const match = matchAlert(g.message);
    if (match) return toAlert(match, g.message, 0);
  }
  return null;
}

/**
 * Finds the latest pause in the console (a failed resume counts as one) and whether a tangle alert or feeder
 * fault caused it.
 */
export function lastPause(store: GcodeLine[]): PauseInfo | null {
  let pauseIdx = -1;
  for (let i = store.length - 1; i >= 0; i--) {
    if (PAUSING_RE.test(store[i].message) || RESUME_FAILED_RE.test(store[i].message)) {
      pauseIdx = i;
      break;
    }
  }
  if (pauseIdx < 0) return null;
  const pause = store[pauseIdx];
  const resumedAfter = store.slice(pauseIdx + 1).some((g) => RESUMING_RE.test(g.message));

  let alert = RESUME_FAILED_RE.test(pause.message) ? alertAfterFailure(store, pauseIdx) : null;
  for (let i = pauseIdx - 1; !alert && i >= 0; i--) {
    const g = store[i];
    const secondsBefore = pause.time - g.time;
    if (secondsBefore > NEAR_WINDOW_S) break;
    // An alert before an earlier pause or resume belongs to that one
    if (PAUSING_RE.test(g.message) || RESUMING_RE.test(g.message)) break;
    const match = matchAlert(g.message);
    if (match) {
      alert = toAlert(match, g.message, secondsBefore);
      break;
    }
  }
  const caused = alert && alert.secondsBefore <= CAUSE_WINDOW_S ? alert : null;
  return {
    time: pause.time,
    resumedAfter,
    extruder: caused?.extruder ?? null,
    kind: caused?.kind ?? null,
    label: caused?.label ?? null,
    cause: caused?.message ?? null,
    alert,
  };
}

/** Why a pause on a printer with chosen toolheads was not resumed */
export function leftAloneReason(pause: PauseInfo, choice: ResumeChoice): string {
  const a = pause.alert;
  if (a && choice[a.kind]?.includes(a.extruder) && pause.extruder === null) {
    return `Paused ${a.secondsBefore.toFixed(0)} s after a ${a.label} on T${a.extruder}, too long after to be sure it caused the pause: left for you.`;
  }
  if (pause.extruder !== null) {
    return `Paused by a ${pause.label} on T${pause.extruder}, which is not chosen: left for you.`;
  }
  return "Paused, not by a tangle alert or feeder fault: left for you.";
}

export class TangleResumer {
  private readonly opts: TangleResumeOptions;
  private readonly lastHandledPause = new Map<number, number>();
  private readonly resumes = new Map<number, number[]>();
  private readonly gaveUp = new Set<number>();

  constructor(
    options: Partial<TangleResumeOptions> = {},
    private readonly now: () => number = Date.now,
    private readonly http: typeof fetch = fetch,
  ) {
    this.opts = { ...DEFAULTS, ...options };
  }

  /**
   * Checks one printer; `choice` holds, per kind of alert, the toolhead indexes whose alerts may be resumed. A kind
   * that is switched off is left out, so its pauses are left for a person.
   */
  async check(
    target: MoonrakerTarget,
    choice: ResumeChoice,
    graceMs: Partial<Record<AlertKind, number>> = {},
  ): Promise<TangleEvent | null> {
    if (!Object.values(choice).some((list) => list?.length)) return null;
    const id = target.printerId;
    const status = (await this.getJson(target, "/printer/objects/query?print_stats=state&virtual_sdcard=progress"))
      ?.status;
    if (status?.print_stats?.state !== "paused") return null;

    const store: GcodeLine[] =
      (await this.getJson(target, `/server/gcode_store?count=${this.opts.consoleLines}`))?.gcode_store ?? [];
    const pause = lastPause(store);
    if (!pause || pause.resumedAfter || pause.time === this.lastHandledPause.get(id)) return null;
    if (pause.extruder === null || !pause.kind || !choice[pause.kind]?.includes(pause.extruder)) {
      // Another reason, or a toolhead not chosen: leave it alone, and say so once
      this.lastHandledPause.set(id, pause.time);
      return this.event(target, "left", leftAloneReason(pause, choice));
    }

    const now = this.now();
    if (now - pause.time * 1000 < (graceMs[pause.kind] ?? this.opts.graceMs)) return null;

    const recent = (this.resumes.get(id) ?? []).filter((t) => t > now - 3600_000);
    this.resumes.set(id, recent);
    if (recent.length >= this.opts.maxPerHour) {
      // This pause stays for a person, even once the hour has passed
      this.lastHandledPause.set(id, pause.time);
      if (this.gaveUp.has(id)) return null;
      this.gaveUp.add(id);
      return this.event(
        target,
        "gave-up",
        `${recent.length} tangle resumes in the last hour: not resuming any more. Check toolhead T${pause.extruder} for a real tangle or feeder fault.`,
      );
    }

    // Count it as sent up front: the U1 answers only after reheating, which can take minutes
    recent.push(now);
    this.lastHandledPause.set(id, pause.time);
    this.gaveUp.delete(id);
    try {
      await this.post(target, "/printer/print/resume", 15_000);
    } catch (e) {
      if (!isTimeout(e)) throw e;
    }
    const progress = typeof status?.virtual_sdcard?.progress === "number" ? status.virtual_sdcard.progress : null;
    const at = progress !== null ? ` at ${(progress * 100).toFixed(1)}%` : "";
    return this.event(
      target,
      "resume",
      `Paused by "${pause.cause}"${at}: resumed (${recent.length} in the last hour, limit ${this.opts.maxPerHour}).`,
    );
  }

  private event(target: MoonrakerTarget, action: TangleAction, message: string): TangleEvent {
    return {
      at: new Date(this.now()).toISOString(),
      printerId: target.printerId,
      printerName: target.name,
      action,
      message,
    };
  }

  private base(target: MoonrakerTarget) {
    return target.printerURL.trim().replace(/\/+$/, "");
  }

  private headers(target: MoonrakerTarget): Record<string, string> {
    return target.apiKey ? { "X-Api-Key": target.apiKey } : {};
  }

  private async getJson(target: MoonrakerTarget, path: string) {
    const res = await this.http(this.base(target) + path, {
      headers: this.headers(target),
      signal: AbortSignal.timeout(this.opts.requestTimeoutMs),
    });
    if (!res.ok) throw new Error(`${path.split("?")[0]} returned HTTP ${res.status}`);
    return (await res.json())?.result;
  }

  private async post(target: MoonrakerTarget, path: string, timeoutMs: number) {
    const res = await this.http(this.base(target) + path, {
      method: "POST",
      headers: this.headers(target),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
  }
}

function isTimeout(e: unknown) {
  const name = (e as Error)?.name;
  return name === "TimeoutError" || name === "AbortError";
}
