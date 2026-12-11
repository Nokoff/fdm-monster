import { basename } from "node:path/posix";

export const TIMELAPSE_MAX_BYTES = 256 * 1024 * 1024;
export const TIMELAPSE_RETRY_MS = 15 * 60_000;

interface MoonrakerVideo {
  path: string;
  modified: number;
  size: number;
}

export function matchTimelapse(files: MoonrakerVideo[], printFile: string, finishedAt: Date, now = Date.now()) {
  const stem = basename(printFile).replace(/(?:\.gcode)?\.3mf$|\.gcode$/i, "");
  if (!stem) return undefined;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The U1 can keep only the production label before the first period in the sliced filename.
  const label = /^((?:FIGURINE[ _-]+)?\d+\s*-\s*\d+)\.(?=\s|$)/i.exec(stem)?.[1];
  const name = new RegExp(
    `^(?:timelapse_)?${escape(stem)}(?:\\.gcode(?:\\.3mf)?|\\.3mf)?(?:[_-]\\d{8}(?:[_-](?:\\d{4}|\\d{6})|\\d{6}))?\\.mp4$`,
  );
  const snapmakerName = label && new RegExp(`^${escape(label)}_\\d{14}\\.mp4$`);
  const candidates = files.filter((entry) => {
    if (!entry) return false;
    const { path, modified, size } = entry;
    const savedAt = modified * 1000;
    return typeof path === "string" && path.split("/").every((part) => part && part !== "." && part !== "..") &&
      (name.test(basename(path)) || snapmakerName?.test(basename(path))) &&
      Number.isInteger(size) && size > 0 && size <= TIMELAPSE_MAX_BYTES &&
      savedAt >= finishedAt.getTime() - 60_000 && savedAt <= finishedAt.getTime() + TIMELAPSE_RETRY_MS;
  });
  const [video] = candidates;
  if (candidates.length === 1 && now - video.modified * 1000 >= 20_000) return video;
}

export async function openMoonrakerTimelapse(printerURL: string, apiKey: string | null | undefined, fileName: string, finishedAt: Date) {
  const base = printerURL.replace(/\/+$/, "");
  const headers = apiKey ? { "X-Api-Key": apiKey } : undefined;
  const list = await fetch(`${base}/server/files/list?root=timelapse`, {
    headers, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!list.ok) {
    await list.body?.cancel();
    return;
  }
  const { result } = await list.json();
  const video = Array.isArray(result) && matchTimelapse(result, fileName, finishedAt);
  if (!video) return;
  const path = video.path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(`${base}/server/files/timelapse/${path}`, {
    headers, redirect: "error", signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) !== video.size) {
    await response.body?.cancel();
    return;
  }
  return { body: response.body, size: video.size };
}
