import AdmZip from "adm-zip";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPreviewImage } from "@/services/heartfelt/unit-thumbnail.util";

describe("unit preview image", () => {
  const dir = mkdtempSync(join(tmpdir(), "unit-thumbnail-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const threeMf = (name: string, entries: string[]) => {
    const zip = new AdmZip();
    for (const e of entries) zip.addFile(e, Buffer.from(e));
    const path = join(dir, name);
    zip.writeZip(path);
    return path;
  };

  it("takes the first plate render, not the pick mask or top view", () => {
    const path = threeMf("sliced.3mf", [
      "Metadata/pick_1.png",
      "Metadata/top_1.png",
      "Metadata/plate_10.png",
      "Metadata/plate_2.png",
      "Metadata/plate_2_small.png",
    ]);
    const image = readPreviewImage(path);
    expect(image?.contentType).toBe("image/png");
    expect(image?.body.toString()).toBe("Metadata/plate_2.png");
  });

  it("falls back to the project thumbnail", () => {
    const path = threeMf("project.3mf", ["3D/3dmodel.model", "Metadata/thumbnail.png"]);
    expect(readPreviewImage(path)?.body.toString()).toBe("Metadata/thumbnail.png");
  });

  it("returns null without a preview or for a non-zip file", () => {
    expect(readPreviewImage(threeMf("bare.3mf", ["3D/3dmodel.model"]))).toBeNull();
    const gcode = join(dir, "plain.gcode");
    writeFileSync(gcode, "G28\n");
    expect(readPreviewImage(gcode)).toBeNull();
  });
});
