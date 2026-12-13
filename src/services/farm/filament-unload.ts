import { BadRequestException } from "@/exceptions/runtime.exceptions";
import type { MoonrakerTarget } from "./power-loss-resume";

/** Klipper states in which the toolheads are free to unload */
const FREE_STATES = ["standby", "complete", "cancelled", "error"];

/**
 * The Snapmaker U1's own unload, as its print-end auto unload runs it: heats the head, pulls the filament back to the
 * feeder and cools down. One head after another.
 */
export function unloadScript(extruders: number[]) {
  return extruders
    .flatMap((i) => [
      `AUTO_FEEDING EXTRUDER=${i} UNLOAD=1 STAGE=prepare`,
      `AUTO_FEEDING EXTRUDER=${i} UNLOAD=1 STAGE=doing`,
    ])
    .join("\n");
}

export interface UnloadResult {
  /** Heads whose unload was sent */
  extruders: number[];
  /** Heads left out because nothing is loaded there */
  skipped: number[];
}

/**
 * Farm fork: unloads chosen toolheads of a Klipper printer (Snapmaker U1) so their spools can be swapped. Refuses while
 * a print is running or paused. Moonraker answers a G-code script only once it has run, which for an unload takes
 * minutes, so a script still running after a few seconds counts as started.
 */
export class FilamentUnloader {
  constructor(
    private readonly http: typeof fetch = fetch,
    private readonly startedAfterMs = 4000,
  ) {}

  async unload(target: MoonrakerTarget, extruders: number[]): Promise<UnloadResult> {
    const heads = [...new Set(extruders)].sort((a, b) => a - b);
    const status = await this.query(target);
    const state = status?.print_stats?.state as string | undefined;
    if (state && !FREE_STATES.includes(state)) {
      throw new UnloadRefused(`${target.name} is ${state === "printing" ? "printing" : state}: unload once it is free`);
    }
    const exist: unknown[] = status?.print_task_config?.filament_exist ?? [];
    const toUnload = heads.filter((i) => exist[i] !== false);
    const skipped = heads.filter((i) => exist[i] === false);
    if (!toUnload.length) return { extruders: [], skipped };

    const script = unloadScript(toUnload);
    const sent = this.http(`${this.base(target)}/printer/gcode/script`, {
      method: "POST",
      headers: { ...this.headers(target), "Content-Type": "application/json" },
      body: JSON.stringify({ script }),
    }).then(async (res) => {
      if (!res.ok) throw new UnloadRefused(`${target.name} refused the unload: ${await errorText(res)}`);
    });
    const waited = new Promise<"running">((resolve) => setTimeout(() => resolve("running"), this.startedAfterMs));
    // Still running after the wait: it has started. A later failure shows on the printer itself.
    sent.catch(() => undefined);
    await Promise.race([sent, waited]);
    return { extruders: toUnload, skipped };
  }

  private async query(target: MoonrakerTarget) {
    const res = await this.http(
      `${this.base(target)}/printer/objects/query?print_stats=state&print_task_config=filament_exist`,
      { headers: this.headers(target), signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) throw new UnloadRefused(`${target.name} did not answer (HTTP ${res.status})`);
    return (await res.json())?.result?.status;
  }

  private base(target: MoonrakerTarget) {
    return target.printerURL.replace(/\/+$/, "");
  }

  private headers(target: MoonrakerTarget): Record<string, string> {
    return target.apiKey ? { "X-Api-Key": target.apiKey } : {};
  }
}

export class UnloadRefused extends BadRequestException {}

async function errorText(res: Response) {
  try {
    const body = await res.json();
    return body?.error?.message ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}
