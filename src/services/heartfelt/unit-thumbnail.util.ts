import AdmZip from "adm-zip";

/** Rendered previews of the model, best first. Bambu's pick_*.png and top_*.png are masks and top views. */
const PREVIEWS = [
  /^Metadata\/plate_\d+\.(png|jpe?g)$/i,
  /^Auxiliaries\/\.thumbnails\/thumbnail_3mf\.(png|jpe?g)$/i,
  /^(Metadata\/thumbnail|Thumbnails\/[^/]+)\.(png|jpe?g)$/i,
];

/** Farm fork: the preview image inside a 3MF (sliced or unsliced project), null when it has none or isn't a zip. */
export function readPreviewImage(path: string): { contentType: string; body: Buffer } | null {
  let entries: AdmZip.IZipEntry[];
  try {
    entries = new AdmZip(path).getEntries();
  } catch {
    return null;
  }
  for (const pattern of PREVIEWS) {
    const [entry] = entries
      .filter((e) => pattern.test(e.entryName))
      .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));
    if (entry) {
      return { contentType: /\.png$/i.test(entry.entryName) ? "image/png" : "image/jpeg", body: entry.getData() };
    }
  }
  return null;
}
