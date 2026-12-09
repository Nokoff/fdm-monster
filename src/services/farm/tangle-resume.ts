import type { MoonrakerTarget } from "./power-loss-resume";

/**
 * Farm fork: resumes a Snapmaker U1 print that was paused by a FALSE-POSITIVE filament tangle alert
 * ("// [filament_entangle_detect] extruder[N] filament has tangled!") on a toolhead the operator chose.
 * Server version of tools/u1-autoresume.mjs.
 *
 * Safety:
 *  - Only acts when the printer is paused AND the latest "// Pausing..." in the console came within 5 s of a
 *    tangle alert for one of the chosen toolheads. Any other pause (manual, runout, error) is left alone.
 *  - Waits a grace period after the pause, so a person can step in.
 *  - Stops resuming a printer that pauses too often (possibly a real tangle) and reports it once.
 */
export type TangleAction = "resume" | "gave-up";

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
const TANGLE_RE = /filament_entangle_detect\].*extruder\[(\d+)\].*tangled/i;
/** The alert is logged just before the pause it causes */
const CAUSE_WINDOW_S = 5;

interface GcodeLine {
  message: string;
  time: number;
  type?: string;
}

export interface PauseInfo {
  time: number;
  resumedAfter: boolean;
  /** Extruder index of the tangle alert that caused the pause, if any */
  extruder: number | null;
  cause: string | null;
}

/** Finds the latest pause in the console and whether a tangle alert caused it. */
export function lastPause(store: GcodeLine[]): PauseInfo | null {
  let pauseIdx = -1;
  for (let i = store.length - 1; i >= 0; i--) {
    if (PAUSING_RE.test(store[i].message)) {
      pauseIdx = i;
      break;
    }
  }
  if (pauseIdx < 0) return null;
  const pause = store[pauseIdx];
  const resumedAfter = store.slice(pauseIdx + 1).some((g) => RESUMING_RE.test(g.message));
  const cause = store
    .slice(Math.max(0, pauseIdx - 10), pauseIdx)
    .reverse()
    .find((g) => pause.time - g.time <= CAUSE_WINDOW_S && TANGLE_RE.test(g.message));
  const extruder = cause ? Number(TANGLE_RE.exec(cause.message)![1]) : null;
  return { time: pause.time, resumedAfter, extruder, cause: cause?.message.replace(/^\/\/\s*/, "").trim() ?? null };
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

  /** Checks one printer; `extruders` are the toolhead indexes whose tangle alerts may be resumed. */
  async check(target: MoonrakerTarget, extruders: number[]): Promise<TangleEvent | null> {
    if (!extruders.length) return null;
    const id = target.printerId;
    const status = (await this.getJson(target, "/printer/objects/query?print_stats=state&virtual_sdcard=progress"))
      ?.status;
    if (status?.print_stats?.state !== "paused") return null;

    const store: GcodeLine[] =
      (await this.getJson(target, `/server/gcode_store?count=${this.opts.consoleLines}`))?.gcode_store ?? [];
    const pause = lastPause(store);
    if (!pause || pause.resumedAfter || pause.time === this.lastHandledPause.get(id)) return null;
    if (pause.extruder === null || !extruders.includes(pause.extruder)) {
      this.lastHandledPause.set(id, pause.time); // another reason, or a toolhead not chosen: leave it alone
      return null;
    }

    const now = this.now();
    if (now - pause.time * 1000 < this.opts.graceMs) return null;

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
        `${recent.length} tangle resumes in the last hour: not resuming any more. Check toolhead T${pause.extruder} for a real tangle.`,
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
