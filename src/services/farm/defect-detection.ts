import type { MoonrakerTarget } from "./power-loss-resume";

/**
 * Farm fork: reads and sets the Snapmaker U1's camera AI checks ([defect_detection] in its Klipper).
 * The printer keeps the setting itself (defect_detection.json) and applies it straight away, also mid-print:
 * every camera frame is checked against the current setting.
 *
 *  - main_enable: all AI checks on the printer
 *  - noodle.enable: spaghetti detection while printing (pauses the print when it sees spaghetti)
 *  - clean_bed.enable: checks the bed is clear before a print starts
 */
export interface DefectDetectionState {
  /** All AI checks on the printer */
  enabled: boolean;
  /** Spaghetti detection while printing */
  spaghetti: boolean;
  /** Clear-bed check before a print */
  bedCheck: boolean;
}

export interface DefectDetectionChange {
  enabled?: boolean;
  spaghetti?: boolean;
  bedCheck?: boolean;
}

/** null when the printer has no AI detection (not a U1) */
export function parseDefectDetection(status: any): DefectDetectionState | null {
  const d = status?.defect_detection;
  if (!d || typeof d.main_enable !== "boolean") return null;
  return {
    enabled: d.main_enable,
    spaghetti: !!d.noodle?.enable,
    bedCheck: !!d.clean_bed?.enable,
  };
}

/** The G-code that makes the change; only the fields given are sent */
export function defectDetectionGcode(change: DefectDetectionChange): string | null {
  const parts: string[] = [];
  if (change.enabled !== undefined) parts.push(`MAIN_ENABLE=${change.enabled ? 1 : 0}`);
  if (change.spaghetti !== undefined) parts.push(`NOODLE_ENABLE=${change.spaghetti ? 1 : 0}`);
  if (change.bedCheck !== undefined) parts.push(`CLEAN_BED_ENABLE=${change.bedCheck ? 1 : 0}`);
  return parts.length ? `DEFECT_DETECTION_CONFIG ${parts.join(" ")}` : null;
}

export class DefectDetectionClient {
  constructor(
    private readonly http: typeof fetch = fetch,
    private readonly timeoutMs = 5000,
  ) {}

  async read(target: MoonrakerTarget): Promise<DefectDetectionState | null> {
    const res = await this.http(`${this.base(target)}/printer/objects/query?defect_detection`, {
      headers: this.headers(target),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    // Klipper answers 200 with an empty object for one it doesn't have; some forks answer 404
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`/printer/objects/query returned HTTP ${res.status}`);
    return parseDefectDetection((await res.json())?.result?.status);
  }

  async write(target: MoonrakerTarget, change: DefectDetectionChange): Promise<void> {
    const script = defectDetectionGcode(change);
    if (!script) return;
    const res = await this.http(`${this.base(target)}/printer/gcode/script`, {
      method: "POST",
      headers: { ...this.headers(target), "Content-Type": "application/json" },
      body: JSON.stringify({ script }),
      // Mid-print the command waits its turn behind the current move
      signal: AbortSignal.timeout(this.timeoutMs * 3),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const message = /"message"\s*:\s*"([^"]+)"/.exec(text)?.[1];
      throw new Error(message ?? `/printer/gcode/script returned HTTP ${res.status}`);
    }
  }

  private base(target: MoonrakerTarget) {
    return target.printerURL.trim().replace(/\/+$/, "");
  }

  private headers(target: MoonrakerTarget): Record<string, string> {
    return target.apiKey ? { "X-Api-Key": target.apiKey } : {};
  }
}
