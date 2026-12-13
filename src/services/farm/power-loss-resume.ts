/**
 * Farm fork: brings a Moonraker/Klipper printer (Snapmaker U1) back after a power cut and resumes the print
 * from the firmware's own power-loss save, the same way the touchscreen's "Resume print?" dialog does.
 *
 * What the U1 does on a power cut (from its klippy and touchscreen logs):
 *  - The MCU saves the print position ("Power loss info saved") and Klipper goes to shutdown with
 *    "mcu: Power loss triggered". If the host board stayed up, it stays in that shutdown state.
 *  - Once Klipper is ready again (after FIRMWARE_RESTART, or after the whole printer reboots),
 *    `virtual_sdcard.pl_env_valid` is true while a saved print is waiting to be restored.
 *  - The touchscreen's "Resume" button sends `SDCARD_PRINT_PL_RESTORE`: it reheats, homes X/Y and carries on.
 *
 * Safety:
 *  - Only a shutdown whose reason says "power loss" is ever restarted; any other shutdown or error is left alone.
 *  - Waits a grace period first, so a person at the printer can act, and gives up after a few restarts.
 *  - Only restores when the firmware itself says a power-loss save is waiting, and only once per save.
 */
export interface MoonrakerTarget {
  printerId: number;
  name: string;
  printerURL: string;
  apiKey?: string;
}

export type PowerLossAction = "restart" | "restore" | "gave-up" | "error";

export interface PowerLossEvent {
  at: string;
  printerId: number;
  printerName: string;
  action: PowerLossAction;
  message: string;
}

export interface PowerLossResumeOptions {
  /** Wait this long after first seeing the power-loss state before acting */
  graceMs: number;
  /** Minimum time between FIRMWARE_RESTART attempts on one printer */
  restartCooldownMs: number;
  /** FIRMWARE_RESTART attempts per power cut before giving up */
  maxRestarts: number;
  /** Never send a second restore for the same printer within this time */
  restoreCooldownMs: number;
  requestTimeoutMs: number;
}

const DEFAULTS: PowerLossResumeOptions = {
  graceMs: 20_000,
  restartCooldownMs: 90_000,
  maxRestarts: 3,
  restoreCooldownMs: 15 * 60_000,
  requestTimeoutMs: 6000,
};

const POWER_LOSS_RE = /power\s*loss/i;
const RESTORE_COMMAND = "SDCARD_PRINT_PL_RESTORE";

interface Incident {
  firstSeen: number;
  restarts: number;
  lastRestart: number;
  gaveUp: boolean;
  /** We restarted Klipper for this power cut, so an "error" state is part of it (MCU not back yet) */
  restartedByUs: boolean;
}

export class PowerLossResumer {
  private readonly opts: PowerLossResumeOptions;
  private readonly incidents = new Map<number, Incident>();
  private readonly lastRestore = new Map<number, number>();
  private readonly restoreSeen = new Map<number, number>();

  constructor(
    options: Partial<PowerLossResumeOptions> = {},
    private readonly now: () => number = Date.now,
    private readonly http: typeof fetch = fetch,
  ) {
    this.opts = { ...DEFAULTS, ...options };
  }

  /** Checks one printer and acts if needed. Returns what it did, or null when nothing was needed. */
  async check(target: MoonrakerTarget, graceMs = this.opts.graceMs): Promise<PowerLossEvent | null> {
    const info = await this.getJson(target, "/printer/info");
    const state: string = info?.state ?? "unknown";
    const message: string = info?.state_message ?? "";

    if (state === "shutdown" || state === "error") {
      return this.handleDown(target, state, message, graceMs);
    }
    if (state === "ready") {
      this.incidents.delete(target.printerId);
      return this.handleReady(target, graceMs);
    }
    return null; // startup: wait
  }

  private async handleDown(
    target: MoonrakerTarget,
    state: string,
    message: string,
    graceMs: number,
  ): Promise<PowerLossEvent | null> {
    const id = target.printerId;
    const incident = this.incidents.get(id);
    const isPowerLoss = POWER_LOSS_RE.test(message);
    if (!isPowerLoss && !incident?.restartedByUs) {
      this.incidents.delete(id); // some other fault: a person has to look at it
      return null;
    }

    const now = this.now();
    const current = incident ?? { firstSeen: now, restarts: 0, lastRestart: 0, gaveUp: false, restartedByUs: false };
    this.incidents.set(id, current);

    if (now - current.firstSeen < graceMs) return null;
    if (current.gaveUp) return null;
    if (current.restarts >= this.opts.maxRestarts) {
      current.gaveUp = true;
      return this.event(
        target,
        "gave-up",
        `Still ${state} after ${current.restarts} restarts: "${firstLine(message)}". Not trying again; check the printer.`,
      );
    }
    if (current.lastRestart && now - current.lastRestart < this.opts.restartCooldownMs) return null;

    current.restarts++;
    current.lastRestart = now;
    current.restartedByUs = true;
    await this.post(target, "/printer/firmware_restart");
    return this.event(
      target,
      "restart",
      `Klipper ${state} ("${firstLine(message)}"): sent FIRMWARE_RESTART (attempt ${current.restarts} of ${this.opts.maxRestarts}).`,
    );
  }

  private async handleReady(target: MoonrakerTarget, graceMs: number): Promise<PowerLossEvent | null> {
    const id = target.printerId;
    const status = (
      await this.getJson(target, "/printer/objects/query?virtual_sdcard=pl_env_valid&print_stats=state,filename")
    )?.status;
    const saveWaiting = status?.virtual_sdcard?.pl_env_valid === true;
    const printState: string = status?.print_stats?.state ?? "";
    if (!saveWaiting || printState === "printing" || printState === "paused") {
      this.restoreSeen.delete(id);
      return null;
    }

    const now = this.now();
    const seen = this.restoreSeen.get(id) ?? now;
    this.restoreSeen.set(id, seen);
    if (now - seen < graceMs) return null;
    const last = this.lastRestore.get(id);
    if (last && now - last < this.opts.restoreCooldownMs) return null;

    this.lastRestore.set(id, now);
    // The U1 answers only once the restore sequence has started heating; a slow answer still means "sent".
    try {
      await this.post(target, `/printer/gcode/script?script=${encodeURIComponent(RESTORE_COMMAND)}`, 15_000);
    } catch (e) {
      if (!isTimeout(e)) throw e;
    }
    const file = status?.print_stats?.filename || "the saved print";
    return this.event(target, "restore", `Power-loss save found: sent ${RESTORE_COMMAND} to resume ${file}.`);
  }

  private event(target: MoonrakerTarget, action: PowerLossAction, message: string): PowerLossEvent {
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

  private async post(target: MoonrakerTarget, path: string, timeoutMs = this.opts.requestTimeoutMs) {
    const res = await this.http(this.base(target) + path, {
      method: "POST",
      headers: this.headers(target),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${path.split("?")[0]} returned HTTP ${res.status}`);
  }
}

function firstLine(message: string) {
  const line = message.split("\n")[0] ?? "";
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed?.msg === "string") return parsed.msg;
  } catch {
    // plain text
  }
  return line.trim();
}

function isTimeout(e: unknown) {
  const name = (e as Error)?.name;
  return name === "TimeoutError" || name === "AbortError";
}
