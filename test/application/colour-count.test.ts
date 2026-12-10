import { describe, expect, it } from "vite-plus/test";
import { colourCountOf, colourCountsFrom } from "@/services/heartfelt/heartfelt-sync.service";

describe("the website's colour count", () => {
  it("reads colour_count as a number or a numeric string, from the line or the unit", () => {
    expect(colourCountOf({ colour_count: 4 })).toBe(4);
    expect(colourCountOf({ colour_count: "4" })).toBe(4);
    expect(colourCountOf({}, { colour_count: 3 })).toBe(3);
    expect(colourCountOf({ colour_count: 0, colours: [] })).toBeNull();
    expect(colourCountOf({ colour_count: "" })).toBeNull();
    expect(colourCountOf({})).toBeNull();
  });

  it("falls back to the distinct colours of colours[]", () => {
    const colours = [{ hex: "#ff0000" }, { hex: "#FF0000" }, { hex: "#00ff00" }];
    expect(colourCountOf({ colours })).toBe(2);
  });

  it("reads each unit's count from a stored order payload", () => {
    const payload = {
      items: [
        { colour_count: "4", units: [{ ref: "ORD-1-1" }, { ref: "ORD-1-2" }] },
        { colours: [], units: [{ ref: "ORD-1-3" }] },
      ],
    };
    expect([...colourCountsFrom(payload)]).toEqual([
      ["ORD-1-1", 4],
      ["ORD-1-2", 4],
    ]);
    expect(colourCountsFrom(null).size).toBe(0);
  });
});
