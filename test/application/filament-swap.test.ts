import { planSlots } from "@/services/heartfelt/printer-suggestion";
import { FilamentUnloader, unloadScript } from "@/services/farm/filament-unload";

// Made-up spools and colours
const slot = (label: string, color: string | null, type: string | null = "PLA") => ({
  label,
  color,
  type: color ? type : null,
  loaded: !!color,
});
const need = (color: string, type: string | null = "PLA") => ({ color, type });

describe("planSlots", () => {
  it("keeps spools the print uses and swaps the rest in slot order", () => {
    const plan = planSlots(
      [slot("T0", "#FFFFFF"), slot("T1", "#2D9E59"), slot("T2", "#000000"), slot("T3", "#6F4C2F")],
      [need("#000000"), need("#E53935"), need("#FFFFFF")],
    );
    expect(plan.map((s) => [s.label, s.action, s.want?.color ?? null])).toEqual([
      ["T0", "keep", "#FFFFFF"],
      ["T1", "swap", "#E53935"],
      ["T2", "keep", "#000000"],
      ["T3", "free", null],
    ]);
  });

  it("fills empty slots before taking a spool out", () => {
    const plan = planSlots([slot("T0", "#FFFFFF"), slot("T1", null), slot("T2", "#000000")], [need("#1E88E5")]);
    expect(plan.map((s) => s.action)).toEqual(["free", "swap", "free"]);
    expect(plan[1]).toMatchObject({ loaded: false, want: { color: "#1E88E5" } });
  });

  it("keeps a spool whose colour snaps to the same palette colour", () => {
    const palette = [
      { name: "Matte Black", hex: "#3B4143" },
      { name: "Matte Grey", hex: "#B8CAD1" },
      { name: "Blue", hex: "#446385" },
    ];
    const plan = planSlots([slot("T0", "#000000"), slot("T1", "#2D9E59")], [need("#3B4143", "PLA-MATTE")], palette);
    expect(plan.map((s) => s.action)).toEqual(["keep", "free"]);
    expect(plan[0]).toMatchObject({ paletteName: "Matte Black", want: { paletteName: "Matte Black" } });
    // Without the palette the two blacks are too far apart (17.9) to count as one
    expect(planSlots([slot("T0", "#000000")], [need("#3B4143")]).map((s) => s.action)).toEqual(["swap"]);
  });

  it("does not snap a colour far from every palette colour", () => {
    const plan = planSlots([slot("T0", "#FFFF00")], [need("#3B4143")], [{ name: "Matte Black", hex: "#3B4143" }]);
    expect(plan[0]).toMatchObject({ action: "swap", paletteName: null });
  });

  it("does not keep a spool of another material", () => {
    const plan = planSlots([slot("T0", "#FFFFFF", "PETG"), slot("T1", "#000000")], [need("#FFFFFF", "PLA")]);
    expect(plan.map((s) => s.action)).toEqual(["swap", "free"]);
  });
});

describe("FilamentUnloader", () => {
  const target = { printerId: 1, name: "Test U1", printerURL: "http://u1.test/" };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("unloads the chosen loaded heads with the U1's own unload", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const http = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("objects/query"))
        return json({
          result: {
            status: {
              print_stats: { state: "complete" },
              print_task_config: { filament_exist: [true, false, true, true] },
            },
          },
        });
      return json({ result: "ok" });
    }) as typeof fetch;
    const result = await new FilamentUnloader(http, 50).unload(target, [2, 1, 2]);
    expect(result).toEqual({ extruders: [2], skipped: [1] });
    const post = calls.find((c) => c.url.endsWith("/printer/gcode/script"))!;
    expect(JSON.parse(String(post.init!.body)).script).toBe(unloadScript([2]));
    expect(unloadScript([2])).toBe(
      "AUTO_FEEDING EXTRUDER=2 UNLOAD=1 STAGE=prepare\nAUTO_FEEDING EXTRUDER=2 UNLOAD=1 STAGE=doing",
    );
  });

  it("refuses while printing", async () => {
    const http = (async () => json({ result: { status: { print_stats: { state: "printing" } } } })) as typeof fetch;
    await expect(new FilamentUnloader(http, 50).unload(target, [0])).rejects.toThrow("Test U1 is printing");
  });

  it("counts a script still running after the wait as started", async () => {
    const http = (async (url: string) =>
      url.includes("objects/query")
        ? json({ result: { status: { print_stats: { state: "standby" } } } })
        : new Promise<Response>(() => undefined)) as typeof fetch;
    await expect(new FilamentUnloader(http, 20).unload(target, [0, 3])).resolves.toEqual({
      extruders: [0, 3],
      skipped: [],
    });
  });

  it("reports a refusal from Klipper", async () => {
    const http = (async (url: string) =>
      url.includes("objects/query")
        ? json({ result: { status: { print_stats: { state: "standby" } } } })
        : new Response(JSON.stringify({ error: { message: "Unknown command" } }), { status: 400 })) as typeof fetch;
    await expect(new FilamentUnloader(http, 200).unload(target, [0])).rejects.toThrow("Unknown command");
  });
});
