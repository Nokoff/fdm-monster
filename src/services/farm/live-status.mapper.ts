/**
 * Farm fork: turns printer-native status (Moonraker objects, Bambu MQTT state) into one shape for the
 * Live dashboard. Pure functions so they can be unit tested without printers.
 */
import { BAMBU_ERROR_TEXT } from "./bambu-error-text";

export type LiveState = "printing" | "paused" | "idle" | "complete" | "cancelled" | "error" | "offline" | "unknown";

/** How a running print is going, as the website's print progress wants it: only set while printing or paused */
export type LivePrinterState = "printing" | "paused" | "error";

export interface LiveTemperature {
  name: string;
  current: number | null;
  target: number | null;
}

export interface LiveFilamentSlot {
  /** e.g. "T1", "AMS 1·2", "External" */
  label: string;
  /** "#RRGGBB" or null when unknown/empty */
  color: string | null;
  type: string | null;
  name: string | null;
  loaded: boolean;
  active: boolean;
  /** The spool feeding the nozzle, also while idle (Bambu tray_now, Moonraker active toolhead) */
  inNozzle: boolean;
  /** 0-100 when the printer reports it (Bambu AMS with RFID spools) */
  remainingPercent: number | null;
  /** The same in grams, when the printer also says how much a full spool holds */
  remainingGrams?: number;
}

export interface LiveJob {
  state: LiveState;
  stateText: string | null;
  fileName: string | null;
  /** The file of a print that was cancelled or failed, so its units can be marked; null otherwise */
  endedFileName: string | null;
  progress: number | null;
  /**
   * printing, paused (by a person or by the printer, e.g. filament runout) or error (a fault that stops the print
   * until someone acts); null when no print is running
   */
  printerState: LivePrinterState | null;
  /** Why it is paused or in error, as the printer reports it */
  stateMessage: string | null;
  elapsedSeconds: number | null;
  remainingSeconds: number | null;
  layer: number | null;
  totalLayers: number | null;
  temperatures: LiveTemperature[];
  filaments: LiveFilamentSlot[];
  hasThumbnail: boolean;
}

const round1 = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

/** "FEE5A5FF" / "fee5a5" / "#FEE5A5" → "#FEE5A5"; fully transparent or invalid → null */
export function normalizeColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return null;
  if (hex.length === 8 && hex.slice(6, 8) === "00") return null;
  return "#" + hex.slice(0, 6).toUpperCase();
}

const KLIPPER_STATES: Record<string, LiveState> = {
  printing: "printing",
  paused: "paused",
  standby: "idle",
  complete: "complete",
  cancelled: "cancelled",
  error: "error",
};

export interface MoonrakerFileMeta {
  estimated_time?: number;
  thumbnails?: { relative_path: string; width: number }[];
  layer_count?: number;
}

/**
 * Snapmaker U1 pause reasons worded plainly, as the printer reports them, e.g. "e1_filament runout" or
 * "extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!". A fault counts as a printer error
 * (needs someone), not a plain pause.
 */
const KLIPPER_MESSAGES: { re: RegExp; text: string; fault: boolean }[] = [
  {
    re: /extruder\[(\d+)\].*error:\s*wheel_speed/i,
    text: "The feeder detects an abnormal encoder wheel speed during filament loading.",
    fault: true,
  },
  { re: /^e(\d+)_filament runout/i, text: "Filament runout", fault: false },
];

/** A Klipper pause message in plain words when it is a known one (prefixed with the toolhead, e.g. "T3: "), else as is */
export function describeKlipperMessage(message: string): { text: string; fault: boolean } {
  for (const m of KLIPPER_MESSAGES) {
    const match = m.re.exec(message);
    if (match) return { text: `T${match[1]}: ${m.text}`, fault: m.fault };
  }
  return { text: message, fault: false };
}

/** Klipper's own message, cut to the line that says what happened (the rest is advice on restarting) */
export function klipperDownMessage(message: unknown): string | null {
  const line = (typeof message === "string" ? message : "").split("\n")[0].trim();
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed?.msg === "string") return parsed.msg;
  } catch {
    // plain text
  }
  return line || null;
}

/** Moonraker / Klipper (incl. Snapmaker U1 with its print_task_config object). */
export function mapMoonrakerStatus(status: Record<string, any>, meta?: MoonrakerFileMeta | null): LiveJob {
  const ps = status.print_stats ?? {};
  // After a shutdown (power loss, heater or MCU fault) print_stats keeps its last state, so Klipper's own state goes first
  const klippy: string | undefined = status.webhooks?.state;
  const down = klippy === "shutdown" || klippy === "error";
  const starting = klippy === "startup";
  const state = down ? "error" : starting ? "unknown" : (KLIPPER_STATES[ps.state] ?? "unknown");
  const active = state === "printing" || state === "paused";
  const progressRaw = status.virtual_sdcard?.progress ?? status.display_status?.progress ?? null;
  const progress = active && typeof progressRaw === "number" ? Math.round(progressRaw * 1000) / 10 : null;
  const elapsed = active && typeof ps.print_duration === "number" ? Math.round(ps.print_duration) : null;

  let remaining: number | null = null;
  if (active) {
    // The slicer's estimate also holds before the first move, while the printer heats and levels
    if (meta?.estimated_time) remaining = Math.max(0, Math.round(meta.estimated_time * (1 - (progressRaw ?? 0))));
    else if (elapsed && progressRaw > 0) remaining = Math.max(0, Math.round(elapsed / progressRaw - elapsed));
  }

  const extruderKeys = Object.keys(status)
    .filter((k) => /^extruder\d*$/.test(k))
    .sort((a, b) => Number(a.slice(8) || 0) - Number(b.slice(8) || 0));
  const temperatures: LiveTemperature[] = [];
  if (status.heater_bed) {
    temperatures.push({
      name: "Bed",
      current: round1(status.heater_bed.temperature),
      target: round1(status.heater_bed.target),
    });
  }
  extruderKeys.forEach((k, i) =>
    temperatures.push({
      name: extruderKeys.length > 1 ? `T${i}` : "Nozzle",
      current: round1(status[k]?.temperature),
      target: round1(status[k]?.target),
    }),
  );

  const activeTool =
    typeof status.toolhead?.extruder === "string" ? Number(status.toolhead.extruder.slice(8) || 0) : null;
  const ptc = status.print_task_config;
  const filaments: LiveFilamentSlot[] = [];
  if (ptc && Array.isArray(ptc.filament_color_rgba)) {
    ptc.filament_color_rgba.forEach((rgba: string, i: number) => {
      const loaded = ptc.filament_exist?.[i] !== false;
      const type = ptc.filament_type?.[i] || null;
      const sub = ptc.filament_sub_type?.[i] || "";
      const vendor = ptc.filament_vendor?.[i] || "";
      filaments.push({
        label: `T${i}`,
        color: loaded ? normalizeColor(rgba) : null,
        type,
        name: [vendor, type, sub].filter(Boolean).join(" ") || null,
        loaded,
        active: active && activeTool === i,
        inNozzle: loaded && activeTool === i,
        remainingPercent: null,
      });
    });
  }

  // Klipper's own error state ends the print (reported as failed); a pause, including a runout, can be resumed.
  // A known feeder fault in the pause message is a printer error: it waits for someone at the printer.
  // The U1 often leaves print_stats.message empty and gives the reason (e.g. a runout) in print_stats.exception.
  const pauseReason = state === "paused" ? ps.message || ps.exception?.message : null;
  const pauseMessage = pauseReason ? describeKlipperMessage(String(pauseReason)) : null;

  return {
    state,
    stateText: down
      ? (klipperDownMessage(status.webhooks?.state_message) ?? "Klipper has shut down")
      : starting
        ? "Klipper is starting"
        : ps.message || null,
    fileName: active || state === "complete" ? ps.filename || null : null,
    // Not for a shutdown: after a power cut the print can still be resumed
    endedFileName: state === "cancelled" || (state === "error" && !down) ? ps.filename || null : null,
    progress,
    printerState:
      state === "printing" ? "printing" : state === "paused" ? (pauseMessage?.fault ? "error" : "paused") : null,
    stateMessage: pauseMessage?.text ?? null,
    elapsedSeconds: elapsed,
    remainingSeconds: remaining,
    layer: ps.info?.current_layer ?? null,
    totalLayers: ps.info?.total_layer ?? meta?.layer_count ?? null,
    temperatures,
    filaments,
    hasThumbnail: !!meta?.thumbnails?.length && (active || state === "complete"),
  };
}

const BAMBU_STATES: Record<string, LiveState> = {
  RUNNING: "printing",
  PREPARE: "printing",
  SLICING: "printing",
  PAUSE: "paused",
  IDLE: "idle",
  FINISH: "complete",
  FAILED: "error",
};

/** A Bambu print_error as the printer and app show it, e.g. 117473297 → "0700 8011" */
export function bambuErrorCode(printError: number): string {
  const hex = (printError >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${hex.slice(0, 4)} ${hex.slice(4)}`;
}

/**
 * A Bambu print_error in plain words with its code, e.g. "The nozzle is clogged with filament (0300 8016)". Codes
 * without a known text read "Error 0300 4015".
 */
export function describeBambuError(printError: number): string {
  const code = bambuErrorCode(printError);
  const text = BAMBU_ERROR_TEXT[code];
  return text ? `${text} (${code})` : `Error ${code}`;
}

/** Bambu filament runout codes end in 8011 (0700 8011 for an AMS slot, 07FF 8011 for the external spool) */
const BAMBU_RUNOUT = 0x8011;

/** A print stopped by a person: 0300 400C "The task was canceled" */
export const BAMBU_USER_CANCEL = 0x0300400c;

/** Bambu ends a print stopped by a person as FAILED too; only its error code tells it from a real failure */
export function isBambuCancel(p: { gcode_state?: string; print_error?: unknown }): boolean {
  return p.gcode_state === "FAILED" && Number(p.print_error) >>> 0 === BAMBU_USER_CANCEL;
}

/** Pauses by a person: 0300 8001 "Job was paused by the user" (also set when paused from this app) */
const BAMBU_USER_PAUSE = 0x03008001;

/**
 * Bambu reports a pause by a person and a pause by the printer both as PAUSE; print_error tells them apart. A runout
 * (or no error) is a pause; any other error is a fault that waits for someone. print_error is often stale while
 * printing or idle, so it is only read during a pause. FAILED ends the print and is reported as failed instead.
 */
function bambuPrinterState(state: LiveState, printError: unknown): Pick<LiveJob, "printerState" | "stateMessage"> {
  if (state === "printing") return { printerState: "printing", stateMessage: null };
  if (state !== "paused") return { printerState: null, stateMessage: null };
  const code = typeof printError === "number" && Number.isFinite(printError) ? printError : 0;
  if (!code || code >>> 0 === BAMBU_USER_PAUSE) return { printerState: "paused", stateMessage: null };
  if ((code & 0xffff) === BAMBU_RUNOUT) {
    const text = BAMBU_ERROR_TEXT[bambuErrorCode(code)];
    return {
      printerState: "paused",
      stateMessage: text ? describeBambuError(code) : `Filament runout (${bambuErrorCode(code)})`,
    };
  }
  return { printerState: "error", stateMessage: describeBambuError(code) };
}

/** Bambu Lab LAN MQTT `print` payload (merged pushall state). */
export function mapBambuState(p: Record<string, any> | null | undefined): LiveJob {
  if (!p) {
    return {
      state: "offline",
      stateText: null,
      fileName: null,
      endedFileName: null,
      progress: null,
      printerState: null,
      stateMessage: null,
      elapsedSeconds: null,
      remainingSeconds: null,
      layer: null,
      totalLayers: null,
      temperatures: [],
      filaments: [],
      hasThumbnail: false,
    };
  }
  const state = isBambuCancel(p) ? "cancelled" : (BAMBU_STATES[p.gcode_state] ?? "unknown");
  const active = state === "printing" || state === "paused";
  const temperatures: LiveTemperature[] = [
    { name: "Bed", current: round1(p.bed_temper), target: round1(p.bed_target_temper) },
    { name: "Nozzle", current: round1(p.nozzle_temper), target: round1(p.nozzle_target_temper) },
  ];
  // P1/A1 have no chamber sensor but report a fixed placeholder (e.g. 5 °C); only show plausible readings
  if (typeof p.chamber_temper === "number" && p.chamber_temper >= 10) {
    temperatures.push({ name: "Chamber", current: round1(p.chamber_temper), target: null });
  }

  const trayNow = p.ams?.tray_now !== undefined ? Number(p.ams.tray_now) : null; // 0-15 AMS, 254 external, 255 none
  const filaments: LiveFilamentSlot[] = [];
  for (const unit of p.ams?.ams ?? []) {
    const unitId = Number(unit.id);
    for (const tray of unit.tray ?? []) {
      const trayId = Number(tray.id);
      const loaded = !!tray.tray_type;
      const remain = loaded && typeof tray.remain === "number" && tray.remain >= 0 ? tray.remain : null;
      const full = Number(tray.tray_weight);
      filaments.push({
        label: `AMS ${unitId + 1}·${trayId + 1}`,
        color: loaded ? normalizeColor(tray.tray_color) : null,
        type: tray.tray_type || null,
        name: tray.tray_sub_brands || tray.tray_type || null,
        loaded,
        active: active && trayNow === unitId * 4 + trayId,
        inNozzle: loaded && trayNow === unitId * 4 + trayId,
        remainingPercent: remain,
        ...(remain !== null && full > 0 ? { remainingGrams: Math.round((remain / 100) * full) } : {}),
      });
    }
  }
  if (p.vt_tray && (p.vt_tray.tray_type || !filaments.length)) {
    const loaded = !!p.vt_tray.tray_type;
    filaments.push({
      label: "External",
      color: loaded ? normalizeColor(p.vt_tray.tray_color) : null,
      type: p.vt_tray.tray_type || null,
      name: p.vt_tray.tray_sub_brands || p.vt_tray.tray_type || null,
      loaded,
      active: active && (trayNow === 254 || (!p.ams?.ams?.length && loaded)),
      inNozzle: loaded && (trayNow === 254 || !p.ams?.ams?.length),
      remainingPercent: null,
    });
  }

  const remaining = active && typeof p.mc_remaining_time === "number" ? p.mc_remaining_time * 60 : null;
  return {
    state,
    // print_error is often left over from an earlier print, so it only says something once this one has stopped
    stateText:
      typeof p.print_error === "number" && p.print_error && ["paused", "cancelled", "error"].includes(state)
        ? describeBambuError(p.print_error)
        : null,
    fileName: active || state === "complete" ? p.subtask_name || p.gcode_file || null : null,
    endedFileName: state === "cancelled" || state === "error" ? p.subtask_name || p.gcode_file || null : null,
    progress: active && typeof p.mc_percent === "number" ? p.mc_percent : null,
    ...bambuPrinterState(state, p.print_error),
    elapsedSeconds: null,
    remainingSeconds: remaining,
    layer: active ? (p.layer_num ?? null) : null,
    totalLayers: active ? (p.total_layer_num ?? null) : null,
    temperatures,
    filaments,
    hasThumbnail: false,
  };
}
