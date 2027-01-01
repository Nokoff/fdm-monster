import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { planDay, type PlanPrinter, swapsLine } from "@/services/heartfelt/day-plan";
import { assignNextPrints, type NextPrintCandidate, planSlots } from "@/services/heartfelt/printer-suggestion";

// Made-up printers, orders and spools only
const HEX = { Black: "#000000", White: "#FFFFFF", Red: "#FF0000", Blue: "#0000FF", Green: "#00AA00" };
type Colour = keyof typeof HEX;
const palette = Object.entries(HEX).map(([name, hex]) => ({ name, hex }));
const hours = { from: 7, to: 21 };
const now = new Date(2026, 0, 5, 8).getTime();

const printer = (printerId: number, colours: (Colour | null)[], over: Partial<PlanPrinter> = {}): PlanPrinter => ({
  printerId,
  name: `P${printerId}`,
  enabled: true,
  online: true,
  state: "idle",
  remainingSeconds: null,
  printerModel: null,
  bedClear: true,
  loaded: colours.map((c, i) => ({ label: `T${i}`, color: c && HEX[c], type: c && "PLA", loaded: !!c })),
  ...over,
});
const unit = (order: string, colours: Colour[], over: Partial<NextPrintCandidate> = {}): NextPrintCandidate => ({
  ref: `ORD-${order}-1`,
  orderNumber: order,
  customerName: "Demo",
  itemName: null,
  shipBy: "2026-02-20",
  operationsUrl: null,
  needsSlicing: false,
  printerModel: null,
  filaments: colours.map((c, slot): HeartfeltFilament => ({ slot, color: HEX[c], type: "PLA", grams: 50 })),
  printSeconds: 2 * 3600,
  printSecondsFrom: "file",
  ...over,
});
const plan = (printers: PlanPrinter[], units: NextPrintCandidate[], sent = new Map<number, NextPrintCandidate[]>()) =>
  planDay(printers, units, sent, palette, hours, now);
const orders = (p: ReturnType<typeof plan>, printerId = 1) =>
  p.printers.find((d) => d.printerId === printerId)?.prints.map((x) => x.orderNumber);

describe("the day's prints and spool swaps", () => {
  it("prints units with the same colours after each other", () => {
    const units = [unit("0001", ["Red"]), unit("0002", ["Black"]), unit("0003", ["Red"]), unit("0004", ["Black"])];
    const p = plan([printer(1, ["Black"])], units);
    expect(orders(p)).toEqual(["0002", "0004", "0001", "0003"]);
    expect(p.printers[0].prints.map((x) => x.swaps)).toEqual([
      [],
      [],
      [
        {
          slot: "T0",
          out: { color: "#000000", paletteName: "Black" },
          load: { color: "#FF0000", type: "PLA", paletteName: "Red" },
        },
      ],
      [],
    ]);
    expect(swapsLine(p)).toBe("Spool swaps today: 1 (P1 1)");
    expect(swapsLine(plan([printer(1, ["Black"])], [units[1]]))).toBeNull();
  });

  it("follows one print after the other until closing time", () => {
    const units = ["0001", "0002", "0003", "0004"].map((n) => unit(n, ["Black"], { printSeconds: 5 * 3600 }));
    const p = plan([printer(1, ["Black"], { state: "printing", remainingSeconds: 3600 })], units);
    // 9:15, 14:30 and 19:45; the next could only start tomorrow
    const at = (h: number, m: number) => new Date(2026, 0, 5, h, m).toISOString();
    expect(p.until).toBe(at(21, 0));
    expect(p.printers[0].prints.map((x) => x.startsAt)).toEqual([at(9, 15), at(14, 30), at(19, 45)]);
  });

  it("leaves a unit to another printer when the first is not free today", () => {
    const busy = printer(1, ["Red"], { state: "printing", remainingSeconds: 20 * 3600 });
    const p = plan([busy, printer(2, ["Black"])], [unit("0001", ["Red"]), unit("0002", ["Black"])]);
    expect(orders(p, 1)).toBeUndefined();
    expect(orders(p, 2)).toEqual(["0002", "0001"]);
  });

  it("puts units sent from the slicer first, and leaves out printers that cannot go on", () => {
    const sent = new Map([[1, [unit("0009", ["Red"])]]]);
    const p = plan(
      [printer(1, ["Black"]), printer(2, ["Black"], { state: "paused" })],
      [unit("0001", ["Black"])],
      sent,
    );
    expect(orders(p)).toEqual(["0009", "0001"]);
    expect(p.printers[0].prints.map((x) => x.swaps.length)).toEqual([1, 1]);
    expect(orders(p, 2)).toBeUndefined();
  });

  it("counts the spool down, and a fresh one as full", () => {
    const p = printer(1, ["Black"]);
    p.loaded[0].remainingGrams = 100;
    const day = plan([p], [unit("0001", ["Black"]), unit("0002", ["Black"])]);
    expect(day.printers[0].prints.map((x) => x.shortages.map((s) => s.leftGrams))).toEqual([[], [50]]);
  });

  it("starts with what the Live page suggests", () => {
    const printers = [printer(1, ["Black"]), printer(2, ["Red"])];
    const units = [unit("0001", ["Red"]), unit("0002", ["Black"]), unit("0003", ["Blue"])];
    const next = assignNextPrints(printers, units, palette, { now, hours });
    for (const d of plan(printers, units).printers) expect(d.prints[0].ref).toBe(next[d.printerId].ref);
  });
});

describe("colours that wait", () => {
  const next = (units: NextPrintCandidate[], clock: object | null = { now, hours }) =>
    assignNextPrints([printer(1, ["Black"])], units, palette, clock as never)[1].orderNumber;
  const started = (shipBy: string) => unit("0001", ["Red"], { orderStarted: true, shipBy });

  it("lets a started order wait for a spool swap while its date allows it", () => {
    const other = unit("0002", ["Black"]);
    expect(next([started("2026-02-20"), other])).toBe("0002");
    expect(next([started("2026-01-06"), other])).toBe("0001");
    // No dates known: as it always was
    expect(next([started("2026-02-20"), other], null)).toBe("0001");
    // Both need a swap: the started order goes first
    expect(next([unit("0000", ["Blue"]), started("2026-02-20")])).toBe("0001");
  });

  it("takes out the spool that the fewest waiting prints use", () => {
    const needed = [{ color: HEX.Red, type: "PLA" }];
    const loaded = printer(1, ["Black", "White", "Blue"]).loaded;
    const wanted: Record<string, number> = { [HEX.Black]: 3, [HEX.White]: 0, [HEX.Blue]: 1 };
    const swapped = (wantedBy?: (l: { color: string | null }) => number) =>
      planSlots(loaded, needed, palette, wantedBy).find((s) => s.action === "swap")!.label;
    expect(swapped()).toBe("T0");
    expect(swapped((l) => wanted[l.color!])).toBe("T1");

    const units = [
      unit("0001", ["Red", "White"], { express: true }),
      unit("0002", ["Black", "White"]),
      unit("0003", ["Black", "White"]),
    ];
    const p = plan([printer(1, ["Black", "White", "Blue"])], units);
    expect(orders(p)).toEqual(["0001", "0002", "0003"]);
    expect(p.printers[0].prints.map((x) => x.swaps.map((s) => s.slot))).toEqual([["T2"], [], []]);
  });
});
