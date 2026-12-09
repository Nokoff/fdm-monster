import { COLOUR_ROUTES, routeForColours, routeUnit } from "@/services/farm/colour-routing";
import { assignNextPrints, suggestPrinters, type SuggestionPrinter } from "@/services/heartfelt/printer-suggestion";

const filaments = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    slot: i + 1,
    color: `#0000${String(i).padStart(2, "0")}`,
    type: "PLA",
    grams: 1,
  }));

const printer = (id: number, printerModel: string, slots = 9): SuggestionPrinter => ({
  printerId: id,
  name: `${printerModel} ${id}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel,
  bedClear: true,
  loaded: filaments(slots).map((f, i) => ({ label: `T${i}`, color: f.color, type: "PLA", loaded: true })),
});

describe("colour routing", () => {
  it("has rules that do not overlap", () => {
    for (const a of COLOUR_ROUTES) {
      expect(a.minColours).toBeLessThanOrEqual(a.maxColours);
      for (const b of COLOUR_ROUTES) {
        if (a !== b) expect(a.maxColours < b.minColours || b.maxColours < a.minColours).toBe(true);
      }
    }
  });

  it("sends 1 colour to the P1S, 2-4 to the Snapmaker U1 and 5-9 to the H3C", () => {
    expect(routeForColours(1)?.label).toBe("P1S");
    expect(routeForColours(2)?.label).toBe("Snapmaker U1");
    expect(routeForColours(4)?.label).toBe("Snapmaker U1");
    expect(routeForColours(5)?.label).toBe("Bambu H3C");
    expect(routeForColours(9)?.label).toBe("Bambu H3C");
    expect(routeForColours(10)).toBeNull();
    expect(routeForColours(0)).toBeNull();
  });

  it("counts the file's distinct colours first, then the website's colour count", () => {
    const sameTwice = [{ color: "#FF0000" }, { color: "#ff0000" }, { color: "#00FF00" }];
    expect(routeUnit({ filaments: sameTwice, colourCount: 8 })).toMatchObject({ colours: 2, label: "Snapmaker U1" });
    expect(routeUnit({ filaments: [], colourCount: 6 })).toMatchObject({ colours: 6, label: "Bambu H3C" });
    expect(routeUnit({ filaments: [], colourCount: null })).toMatchObject({ colours: null, problem: null });
    expect(routeUnit({ colourCount: 12 }).problem).toMatch(/No printer is set for 12 colours/);
  });

  it("flags a file sliced for another printer than its colour count goes to", () => {
    expect(routeUnit({ filaments: filaments(3), slicedFor: "Snapmaker U1" }).problem).toBeNull();
    expect(routeUnit({ filaments: filaments(3), slicedFor: "Bambu Lab P1S" }).problem).toBe(
      "3 colours go to the Snapmaker U1, but the file is sliced for Bambu Lab P1S",
    );
  });

  it("only suggests printers of the routed model", () => {
    const farm = [printer(1, "Bambu Lab P1S"), printer(2, "Snapmaker U1", 4), printer(3, "Bambu Lab H3C")];
    const best = (n: number, slicedFor: string) =>
      suggestPrinters({ printerModel: slicedFor, filaments: filaments(n) }, farm)
        .filter((s) => s.suitable)
        .map((s) => s.printerId);

    expect(best(1, "Bambu Lab P1S")).toEqual([1]);
    expect(best(3, "Snapmaker U1")).toEqual([2]);
    expect(best(7, "Bambu Lab H3C")).toEqual([3]);
    // Sliced for the wrong printer: nowhere until it is sliced again
    expect(best(3, "Bambu Lab P1S")).toEqual([]);

    const [p1s] = suggestPrinters({ printerModel: "Snapmaker U1", filaments: filaments(1) }, [farm[1]]);
    expect(p1s.reasons).toContain("1 colour: goes to the P1S");

    const next = assignNextPrints(farm, [
      {
        ref: "ORD-0001-1",
        orderNumber: "0001",
        customerName: "Test",
        itemName: null,
        shipBy: null,
        operationsUrl: null,
        needsSlicing: false,
        printerModel: "Snapmaker U1",
        filaments: filaments(2),
      },
    ]);
    expect(Object.keys(next)).toEqual(["2"]);
  });
});
