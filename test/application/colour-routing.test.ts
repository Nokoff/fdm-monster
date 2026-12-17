import { colourRangeText, routeUnit, takesColours, type RoutingPrinter } from "@/services/farm/colour-routing";
import { assignNextPrints, suggestPrinters, type SuggestionPrinter } from "@/services/heartfelt/printer-suggestion";

const filaments = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    slot: i + 1,
    color: `#0000${String(i).padStart(2, "0")}`,
    type: "PLA",
    grams: 1,
  }));

// An example farm, set up on the Farm page; nothing here is built into the code
const farm: RoutingPrinter[] = [
  { printerModel: "Bambu Lab P1S", minColours: 1, maxColours: 1 },
  { printerModel: "Snapmaker U1", minColours: 2, maxColours: 4 },
  { printerModel: "Snapmaker U1", minColours: 2, maxColours: 4 },
  { printerModel: "Bambu Lab H3C", minColours: 5, maxColours: 9 },
];

const printer = (id: number, r: RoutingPrinter, slots = 9): SuggestionPrinter => ({
  printerId: id,
  name: `${r.printerModel} ${id}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: r.printerModel,
  minColours: r.minColours,
  maxColours: r.maxColours,
  bedClear: true,
  loaded: filaments(slots).map((f, i) => ({ label: `T${i}`, color: f.color, type: "PLA", loaded: true })),
});

describe("colour ranges", () => {
  it("covers a colour count from the first to the last number, an empty end being no limit", () => {
    expect(takesColours({ minColours: 2, maxColours: 4 }, 1)).toBe(false);
    expect(takesColours({ minColours: 2, maxColours: 4 }, 2)).toBe(true);
    expect(takesColours({ minColours: 2, maxColours: 4 }, 4)).toBe(true);
    expect(takesColours({ minColours: 2, maxColours: 4 }, 5)).toBe(false);
    expect(takesColours({ minColours: 5, maxColours: null }, 16)).toBe(true);
    expect(takesColours({ minColours: null, maxColours: null }, 30)).toBe(true);
    expect(takesColours({ minColours: 2, maxColours: 4 }, null)).toBe(true);
  });

  it("describes a range in words", () => {
    expect(colourRangeText({ minColours: 1, maxColours: 1 })).toBe("1 colour");
    expect(colourRangeText({ minColours: 2, maxColours: 4 })).toBe("2 to 4 colours");
    expect(colourRangeText({ minColours: 5, maxColours: null })).toBe("5 or more colours");
    expect(colourRangeText({ minColours: null, maxColours: 4 })).toBe("up to 4 colours");
    expect(colourRangeText({ minColours: null, maxColours: null })).toBe("any number of colours");
  });
});

describe("colour routing", () => {
  it("sends each colour count to the printer models whose range covers it", () => {
    expect(routeUnit({ filaments: filaments(1) }, farm).label).toBe("Bambu Lab P1S");
    expect(routeUnit({ filaments: filaments(3) }, farm).label).toBe("Snapmaker U1");
    expect(routeUnit({ filaments: filaments(7) }, farm).label).toBe("Bambu Lab H3C");
  });

  it("counts the file's distinct colours first, then the website's colour count", () => {
    const sameTwice = [{ color: "#FF0000" }, { color: "#ff0000" }, { color: "#00FF00" }];
    expect(routeUnit({ filaments: sameTwice, colourCount: 8 }, farm)).toMatchObject({ colours: 2 });
    expect(routeUnit({ filaments: [], colourCount: 6 }, farm)).toMatchObject({ colours: 6, label: "Bambu Lab H3C" });
    expect(routeUnit({ filaments: [], colourCount: null }, farm)).toEqual({
      colours: null,
      label: null,
      problem: null,
    });
  });

  it("trusts the website's colour count over an unsliced project's filament slots", () => {
    // A project lists every slot (here 8, only some used); the customer chose 4
    expect(routeUnit({ filaments: filaments(8), colourCount: 4, unsliced: true }, farm)).toMatchObject({
      colours: 4,
      label: "Snapmaker U1",
    });
    // No filaments read from the project at all: still 4, from the website
    expect(routeUnit({ filaments: [], colourCount: 4, unsliced: true }, farm)).toMatchObject({ colours: 4 });
    // Nothing from the website: the project's slots are the best guess
    expect(routeUnit({ filaments: filaments(3), unsliced: true }, farm)).toMatchObject({ colours: 3 });
    // A sliced file still wins over the website
    expect(routeUnit({ filaments: filaments(3), colourCount: 4 }, farm)).toMatchObject({ colours: 3 });
  });

  it("reports the website's colour count for an unsliced project, without false spool swaps", () => {
    const printers = farm.map((r, i) => printer(i + 1, r, 4));
    const [u1] = suggestPrinters(
      { printerModel: "Snapmaker U1", filaments: filaments(8), colourCount: 4, unsliced: true },
      [printers[1]],
    );
    expect(u1).toMatchObject({ colours: 4, neededColours: 0, missing: [] });
    expect(u1.suitable).toBe(true);

    const [none] = suggestPrinters({ printerModel: "Snapmaker U1", filaments: [], colourCount: 4, unsliced: true }, [
      printers[1],
    ]);
    expect(none.colours).toBe(4);
  });

  it("flags a colour count no printer takes, and a file sliced for the wrong printer", () => {
    expect(routeUnit({ colourCount: 12 }, farm).problem).toBe(
      "No printer takes 12 colours: set colour ranges on the Farm page",
    );
    expect(routeUnit({ filaments: filaments(3), slicedFor: "Snapmaker U1" }, farm).problem).toBeNull();
    expect(routeUnit({ filaments: filaments(3), slicedFor: "Bambu Lab P1S" }, farm).problem).toBe(
      "3 colours go to the Snapmaker U1, but the file is sliced for Bambu Lab P1S",
    );
  });

  it("names every model that takes the count, and picks the one the file is sliced for", () => {
    const overlapping = [...farm, { printerModel: "Bambu Lab X1C", minColours: null, maxColours: 4 }];
    expect(routeUnit({ filaments: filaments(3) }, overlapping).label).toBe("Snapmaker U1 or Bambu Lab X1C");
    expect(routeUnit({ filaments: filaments(3), slicedFor: "X1C" }, overlapping).label).toBe("Bambu Lab X1C");
  });

  it("shows the printer's name first and its model in brackets", () => {
    const named = [
      { name: "Workshop", printerModel: "Snapmaker U1", minColours: 2, maxColours: 4 },
      { name: "Office", printerModel: "Snapmaker U1", minColours: 2, maxColours: 4 },
      { name: "Desk", printerModel: "Bambu Lab P1S", minColours: 1, maxColours: 1 },
    ];
    expect(routeUnit({ filaments: filaments(1) }, named).label).toBe("Desk (Bambu Lab P1S)");
    expect(routeUnit({ filaments: filaments(3) }, named).label).toBe("Workshop or Office (Snapmaker U1)");
    expect(routeUnit({ filaments: filaments(1), slicedFor: "Snapmaker U1" }, named).problem).toBe(
      "1 colour goes to Desk (Bambu Lab P1S), but the file is sliced for Snapmaker U1",
    );
  });

  it("only suggests printers whose colour range covers the print", () => {
    const printers = farm.map((r, i) => printer(i + 1, r, r.printerModel === "Snapmaker U1" ? 4 : 9));
    const fits = (n: number, slicedFor: string) =>
      suggestPrinters({ printerModel: slicedFor, filaments: filaments(n) }, printers)
        .filter((s) => s.suitable)
        .map((s) => s.printerId)
        .sort();

    expect(fits(1, "Bambu Lab P1S")).toEqual([1]);
    expect(fits(3, "Snapmaker U1")).toEqual([2, 3]);
    expect(fits(7, "Bambu Lab H3C")).toEqual([4]);
    // A 1-colour file sliced for the U1: the U1s take 2 to 4, so nowhere until it is sliced again
    expect(fits(1, "Snapmaker U1")).toEqual([]);

    const [u1] = suggestPrinters({ printerModel: "Snapmaker U1", filaments: filaments(1) }, [printers[1]]);
    expect(u1.reasons).toContain("Uses 1 colour, this printer takes 2 to 4 colours");

    // The website's colour count is used until the file is read
    const [early] = suggestPrinters({ printerModel: "Snapmaker U1", filaments: [], colourCount: 6 }, [printers[1]]);
    expect(early.suitable).toBe(false);

    const next = assignNextPrints(printers, [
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
    expect(Object.keys(next)).toHaveLength(1);
    expect(["2", "3"]).toContain(Object.keys(next)[0]);
  });

  it("gives a printer whose job was cancelled a unit before a busy one", () => {
    const u1 = (id: number, state: string, remainingSeconds: number | null) => ({
      ...printer(id, farm[1], 4),
      state,
      remainingSeconds,
    });
    const next = assignNextPrints(
      [u1(2, "printing", 5000), u1(3, "cancelled", null)],
      [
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
      ],
    );
    expect(Object.keys(next)).toEqual(["3"]);
  });
});
