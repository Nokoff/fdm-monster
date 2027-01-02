/**
 * Farm fork: which orders have every figurine and base printed and can be put together, and which bases are still to
 * print. Pure functions.
 */
import type { HeartfeltOrderDto, HeartfeltUnitDto } from "@/services/heartfelt/heartfelt-sync.service";

/** How a unit's base is made, as the website says: printed on its own, in the figurine's print, or no base */
export type BaseNeed = "separate" | "included" | "none";

/** `unknown`: a website that does not say so, before the unit has reached a stage that tells */
export type BaseState = "not_needed" | "to_print" | "printing" | "failed" | "done" | "unknown";

const BASE_NEEDS: unknown[] = ["separate", "included", "none"];
/** Staff only send a unit here once its base is done too */
const BASE_DONE_STAGES = ["qa", "completed"];
const BASE_STAGE = "printing_base";
const PRINT_FIX_STAGE = "print_fix";

/** unit ref -> `base_print`, read from the stored order payload, so it needs no column */
export function baseNeedsFrom(payload: Record<string, any> | null | undefined): Map<string, BaseNeed> {
  const needs = new Map<string, BaseNeed>();
  for (const item of Array.isArray(payload?.items) ? payload.items : []) {
    for (const unit of Array.isArray(item?.units) ? item.units : []) {
      if (typeof unit?.ref === "string" && BASE_NEEDS.includes(unit.base_print)) needs.set(unit.ref, unit.base_print);
    }
  }
  return needs;
}

export function baseState(unit: { stage: string; basePrintStatus: string | null }, need?: BaseNeed | null): BaseState {
  if (unit.basePrintStatus === "printing") return "printing";
  if (unit.basePrintStatus === "printed" || BASE_DONE_STAGES.includes(unit.stage)) return "done";
  if (unit.basePrintStatus === "failed") return "failed";
  // Staff can send a unit to Printing Base whatever its file seemed to hold
  if (unit.stage === BASE_STAGE) return "to_print";
  if (need === "separate") return "to_print";
  return need ? "not_needed" : "unknown";
}

/** At Printing Base and later the website counts the figurine as printed, also when the farm did not see it */
export function figurineDone(unit: Pick<HeartfeltUnitDto, "stage" | "printStatus">): boolean {
  if (unit.printStatus === "printing" || unit.stage === PRINT_FIX_STAGE) return false;
  return unit.printStatus === "printed" || unit.stage === BASE_STAGE || BASE_DONE_STAGES.includes(unit.stage);
}

export interface AssemblyOrder {
  orderNumber: string;
  customerName: string;
  shipBy: string | null;
  express: boolean;
  /** When its last print finished, as far as the farm saw it */
  since: Date | null;
  units: { ref: string; name: string | null; stage: string; operationsUrl: string | null }[];
}

export interface BaseToPrint {
  ref: string;
  orderNumber: string;
  customerName: string;
  shipBy: string | null;
  express: boolean;
  engraving: string | null;
  state: "to_print" | "printing" | "failed";
  printerId: number | null;
  /** What to call the base's file, so the farm knows whose base it is */
  fileName: string;
}

export interface Assembly {
  ready: AssemblyOrder[];
  bases: BaseToPrint[];
}

export function assembly(orders: HeartfeltOrderDto[]): Assembly {
  const out: Assembly = { ready: [], bases: [] };
  const byUrgency = [...orders]
    .filter((o) => o.status === "paid")
    .sort(
      (a, b) =>
        Number(b.priority === "express") - Number(a.priority === "express") ||
        (a.shipBy ?? "9999").localeCompare(b.shipBy ?? "9999") ||
        a.number.localeCompare(b.number),
    );
  for (const o of byUrgency) {
    const units = o.units.filter((u) => !u.removed);
    const order = {
      orderNumber: o.number,
      customerName: o.customerName,
      shipBy: o.shipBy,
      express: o.priority === "express",
    };
    for (const u of units) {
      const state = u.base.state;
      if (!figurineDone(u) || (state !== "to_print" && state !== "printing" && state !== "failed")) continue;
      out.bases.push({
        ref: u.ref,
        ...order,
        engraving: u.engraving,
        state,
        printerId: u.base.printerId,
        fileName: `BASE ${u.ref}`,
      });
    }
    const done = units.every((u) => figurineDone(u) && (u.base.state === "done" || u.base.state === "not_needed"));
    // Once the website has every unit at Completed it has been put together
    if (!units.length || !done || units.every((u) => u.stage === "completed")) continue;
    const ends = units.flatMap((u) => [u.printedAt, u.base.printedAt]).filter((d): d is Date => !!d);
    out.ready.push({
      ...order,
      since: ends.length ? new Date(Math.max(...ends.map((d) => new Date(d).getTime()))) : null,
      units: units.map((u) => ({
        ref: u.ref,
        name: u.engraving ?? u.shortName ?? u.itemName,
        stage: u.stage,
        operationsUrl: u.operationsUrl,
      })),
    });
  }
  return out;
}

const MAX_NAMED = 5;

/** For the morning and evening summary; null when there is nothing to put together and no base to print */
export function assemblyLine(a: Assembly): string | null {
  const named = a.ready.slice(0, MAX_NAMED).map((o) => `#${o.orderNumber}`);
  const more = a.ready.length - named.length;
  const waiting = a.bases.filter((b) => b.state !== "printing").length;
  const parts = [
    named.length && `Ready for assembly: ${named.join(", ")}${more ? ` and ${more} more` : ""}`,
    waiting && `${waiting === 1 ? "1 base" : `${waiting} bases`} to print`,
  ].filter(Boolean);
  return parts.length ? parts.join(". ") : null;
}
