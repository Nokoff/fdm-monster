import { describe, expect, it } from "vitest";
import {
  assembly,
  assemblyLine,
  baseNeedsFrom,
  baseState,
  type BaseState,
  figurineDone,
} from "@/services/heartfelt/assembly";
import { cleanChecks, openChecks, productKey, readWebsiteChecklist } from "@/services/heartfelt/print-checklist";
import { parseBaseFile } from "@/services/heartfelt/unit-reference.util";

// Made-up orders only
const unit = (ref: string, stage: string, state: BaseState, over: any = {}) => ({
  ref,
  stage,
  printStatus: null,
  printedAt: null,
  removed: false,
  engraving: null,
  shortName: "Figurine",
  itemName: "Custom figurine",
  operationsUrl: null,
  ...over,
  base: { state, printerId: null, printedAt: over.basePrintedAt ?? null },
});
const order = (number: string, units: any[], over: any = {}) =>
  ({ number, status: "paid", customerName: "Sample C", shipBy: "2026-01-09", priority: null, units, ...over }) as any;

describe("bases", () => {
  it("reads how each base is made from the order", () => {
    const needs = baseNeedsFrom({
      items: [{ units: [{ ref: "a", base_print: "separate" }, { ref: "b", base_print: "odd" }, { ref: "c" }] }],
    });
    expect([...needs]).toEqual([["a", "separate"]]);
    expect(baseNeedsFrom(null).size).toBe(0);
  });

  it("knows whether a base still has to print", () => {
    const state = (stage: string, basePrintStatus: string | null, need?: any) =>
      baseState({ stage, basePrintStatus }, need);
    expect(state("ready_for_print", null, "separate")).toBe("to_print");
    expect(state("ready_for_print", null, "included")).toBe("not_needed");
    expect(state("ready_for_print", null, "none")).toBe("not_needed");
    // Staff sent it to Printing Base all the same
    expect(state("printing_base", null, "included")).toBe("to_print");
    expect(state("printing_base", "printed")).toBe("done");
    expect(state("printing_base", "failed")).toBe("failed");
    // Printed again after QA
    expect(state("qa", "printing")).toBe("printing");
    expect(state("qa", "failed")).toBe("done");
    // A website that does not say
    expect(state("printing", null)).toBe("unknown");
  });

  it("finds whose base a file is", () => {
    expect(parseBaseFile("gcodes/BASE ORD-0040-1 ORD-0040-2.gcode")?.refs.map((r) => r.seq)).toEqual([1, 2]);
    expect(parseBaseFile("base - 0040 - 3. Sample.gcode")?.legacy).toEqual({ order: "0040", labelSeq: 3 });
    expect(parseBaseFile("FIGURINE ORD-0040-1.gcode")).toBeNull();
    expect(parseBaseFile(null)).toBeNull();
  });
});

describe("orders ready for assembly", () => {
  it("needs every figurine and base of the order", () => {
    const at = (h: number) => new Date(2026, 0, 5, h);
    const a = assembly([
      order("0001", [
        unit("ORD-0001-1", "printing", "done", { printStatus: "printed", printedAt: at(8), basePrintedAt: at(11) }),
        unit("ORD-0001-2", "qa", "done", { printedAt: at(9) }),
        unit("ORD-0001-3", "ready_for_print", "to_print", { removed: true }),
      ]),
      // A base left, a print running again, a website that does not say, put together already, cancelled
      order("0002", [unit("ORD-0002-1", "printing_base", "to_print"), unit("ORD-0002-2", "qa", "done")]),
      order("0003", [unit("ORD-0003-1", "qa", "done", { printStatus: "printing" })]),
      order("0004", [unit("ORD-0004-1", "printing", "unknown", { printStatus: "printed" })]),
      order("0005", [unit("ORD-0005-1", "completed", "done")]),
      order("0006", [unit("ORD-0006-1", "qa", "done")], { status: "cancelled" }),
      order("0007", [unit("ORD-0007-1", "qa", "done")], { priority: "express", shipBy: null }),
      order("0008", []),
    ]);
    expect(a.ready.map((o) => o.orderNumber)).toEqual(["0007", "0001"]);
    expect(a.ready[1]).toMatchObject({ since: at(11), units: [{ ref: "ORD-0001-1" }, { ref: "ORD-0001-2" }] });
    expect(a.ready[0].since).toBeNull();
    expect(a.bases).toMatchObject([{ ref: "ORD-0002-1", state: "to_print", fileName: "BASE ORD-0002-1" }]);
    expect(assemblyLine(a)).toBe("Ready for assembly: #0007, #0001. 1 base to print");
    expect(assemblyLine({ ready: [], bases: [] })).toBeNull();
  });

  it("lists a base only once its figurine is done, and never during a print fix", () => {
    expect(assembly([order("0001", [unit("ORD-0001-1", "ready_for_print", "to_print")])]).bases).toEqual([]);
    expect(figurineDone({ stage: "print_fix", printStatus: "printed" })).toBe(false);
  });
});

describe("print checklist", () => {
  it("reads the website's list and nothing else", () => {
    expect(
      readWebsiteChecklist({ enabled: false, checks: [{ text: " Flat base ", help: "" }, { text: " " }, 3] }),
    ).toEqual({ enabled: false, checks: [{ text: "Flat base", help: null }] });
    expect(readWebsiteChecklist({ error: "not_found" })).toBeNull();
  });

  it("keeps checks per product, and custom lines by name", () => {
    expect(productKey({ sku: "bobble", itemName: "Bobble head" })).toBe("bobble");
    expect(productKey({ sku: "custom", itemName: "Cake topper" })).toBe("Cake topper");
    expect(productKey({ sku: null, itemName: " " })).toBeNull();
    expect(cleanChecks([" Brim ", "", "Brim", "Supports"])).toEqual(["Brim", "Supports"]);
  });

  it("asks again for a new file version", () => {
    const checksDone = { fileVersion: 1, checks: ["Brim"], by: null, at: "" };
    const checks = ["Brim", "Supports"];
    expect(openChecks(checks, { checksDone, printFile: { version: 1 } })).toEqual(["Supports"]);
    expect(openChecks(checks, { checksDone, printFile: { version: 2 } })).toEqual(checks);
    expect(openChecks(checks, { checksDone: null, printFile: null })).toEqual(checks);
  });
});
