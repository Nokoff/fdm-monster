import { AppConstants } from "@/server.constants";
import { ROLES, type RoleName } from "@/constants/authorization.constants";

/**
 * Farm fork: what users with only the GUEST role may open. An admin sets a level per page
 * (Settings > Guest access): hidden, view (read only) or use (the page's own actions too).
 * The server allows a guest only the endpoints listed here for pages at a high enough level;
 * everything else stays behind its normal role or permission check.
 */
export const GUEST_ACCESS_LEVELS = ["none", "view", "use"] as const;
export type GuestAccessLevel = (typeof GUEST_ACCESS_LEVELS)[number];

export const GUEST_PAGE_KEYS = [
  "live",
  "dashboard",
  "printerGrid",
  "printers",
  "farm",
  "orders",
  "webOrders",
  "cameras",
  "jobs",
  "files",
  "maintenance",
] as const;
export type GuestPageKey = (typeof GUEST_PAGE_KEYS)[number];

export type GuestPageAccess = Record<GuestPageKey, GuestAccessLevel>;

/** Live is visible to guests out of the box (read only); every other page is hidden until an admin opens it. */
export const DEFAULT_GUEST_PAGE_ACCESS: GuestPageAccess = {
  live: "view",
  dashboard: "none",
  printerGrid: "none",
  printers: "none",
  farm: "none",
  orders: "none",
  webOrders: "none",
  cameras: "none",
  jobs: "none",
  files: "none",
  maintenance: "none",
};

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface GuestRoute {
  method: Method;
  /** Express-style path below /api/v2, `:name` matches one segment */
  path: string;
  /** Level a page needs to grant this endpoint */
  level: Exclude<GuestAccessLevel, "none">;
  pages: GuestPageKey[];
}

const ANY_PAGE = [...GUEST_PAGE_KEYS];
/** Pages that show the printer list with tags and floors */
const PRINTER_PAGES: GuestPageKey[] = [
  "dashboard",
  "printerGrid",
  "printers",
  "cameras",
  "jobs",
  "files",
  "maintenance",
];

const view = (method: Method, path: string, pages: GuestPageKey[]): GuestRoute => ({
  method,
  path,
  level: "view",
  pages,
});
const use = (method: Method, path: string, pages: GuestPageKey[]): GuestRoute => ({
  method,
  path,
  level: "use",
  pages,
});

export const GUEST_ROUTES: GuestRoute[] = [
  // Printer names and states (credentials are stripped for guests)
  view("GET", "/printer", ANY_PAGE),
  view("GET", "/printer/:id/event-log", ["live"]),
  view("GET", "/printer-tag", PRINTER_PAGES),
  view("GET", "/floor", PRINTER_PAGES),
  view("GET", "/camera-stream", ["printers", "cameras"]),
  view("GET", "/print-queue", ["live", "dashboard", "jobs", "files"]),

  // Live
  view("GET", "/farm/live", ["live"]),
  view("GET", "/farm/live/alerts", ["live"]),
  view("GET", "/farm/live/:id/thumbnail", ["live"]),
  view("GET", "/farm/live/power-loss-resume", ["live"]),
  view("GET", "/farm/live/tangle-resume", ["live"]),
  view("GET", "/farm/live/feeder-resume", ["live"]),
  view("GET", "/farm/live/ai-detection", ["live"]),
  view("GET", "/integrations/heartfelt/next-prints", ["live"]),
  view("GET", "/integrations/heartfelt/at-risk", ["live"]),
  view("GET", "/integrations/heartfelt/orders", ["live", "webOrders"]),
  view("GET", "/integrations/heartfelt/palette", ["live", "webOrders"]),
  view("GET", "/integrations/heartfelt/units/:ref/thumbnail", ["live", "webOrders"]),
  view("GET", "/integrations/heartfelt/units/:ref/suggestions", ["live", "webOrders"]),
  use("PUT", "/farm/live/alerts", ["live"]),
  use("POST", "/farm/live/alerts/snooze", ["live"]),
  use("POST", "/farm/live/alerts/unsnooze", ["live"]),
  use("PUT", "/farm/live/power-loss-resume", ["live"]),
  use("PUT", "/farm/live/tangle-resume", ["live"]),
  use("PUT", "/farm/live/tangle-resume/printers/:id", ["live"]),
  use("PUT", "/farm/live/feeder-resume", ["live"]),
  use("PUT", "/farm/live/feeder-resume/printers/:id", ["live"]),
  use("PUT", "/farm/live/ai-detection/printers/:id", ["live"]),
  use("POST", "/integrations/heartfelt/units/:ref/sent-to", ["live"]),
  use("GET", "/integrations/heartfelt/units/:ref/file", ["live", "webOrders"]),

  // Pause / resume / stop from Live, Dashboard, Printer Grid and Printers
  use("POST", "/printer/:id/job/pause", ["live", "printerGrid", "printers"]),
  use("POST", "/printer/:id/job/resume", ["live", "printerGrid", "printers"]),
  use("POST", "/printer/:id/job/stop", ["live", "dashboard", "printerGrid", "printers"]),
  use("POST", "/printer/:id/job/cancel", ["live", "dashboard", "printerGrid", "printers"]),

  // Dashboard and Print Jobs
  view("GET", "/print-jobs/search-paged", ["dashboard", "jobs"]),
  view("GET", "/print-jobs/search", ["dashboard", "jobs"]),
  view("GET", "/print-jobs/:id", ["jobs"]),
  use("POST", "/print-jobs/:id/set-completed", ["jobs"]),
  use("POST", "/print-jobs/:id/set-failed", ["jobs"]),
  use("POST", "/print-jobs/:id/set-cancelled", ["jobs"]),
  use("POST", "/print-jobs/:id/set-unknown", ["jobs"]),
  use("POST", "/print-queue/:printerId/add/:jobId", ["jobs"]),
  use("DELETE", "/print-queue/:printerId/:jobId", ["jobs"]),
  use("POST", "/print-queue/:printerId/submit/:jobId", ["jobs"]),

  // Printer Grid and Printers: files on the printer
  view("GET", "/printer-files/:id", ["printerGrid", "printers"]),
  view("GET", "/printer-files/:id/thumbnail", ["printerGrid", "printers"]),
  view("GET", "/printer-files/thumbnails", ["printerGrid", "printers"]),
  use("POST", "/printer-files/:id/print", ["printerGrid", "printers"]),
  use("POST", "/printer-files/:id/select", ["printerGrid", "printers"]),
  use("POST", "/printer-files/:id/upload", ["printerGrid"]),
  use("POST", "/printer/:id/refresh-socket", ["printerGrid", "printers"]),
  view("GET", "/printer-maintenance-log/printer/:printerId/active", ["printers"]),

  // Farm
  view("GET", "/farm/printers", ["farm"]),
  view("GET", "/farm/pool", ["farm"]),
  use("PUT", "/farm/printers/:id", ["farm"]),
  use("POST", "/farm/printers/:id/bed-clear", ["farm"]),
  use("POST", "/farm/pool/from-file", ["farm"]),
  use("POST", "/farm/pool/reorder", ["farm"]),
  use("POST", "/farm/pool/:id", ["farm"]),
  use("DELETE", "/farm/pool/:id", ["farm"]),
  use("POST", "/farm/dispatch", ["farm"]),

  // Farm and Orders pick files from storage
  view("GET", "/file-storage", ["farm", "orders", "files"]),

  // Orders
  view("GET", "/farm/orders", ["orders"]),
  view("GET", "/farm/orders/export.csv", ["orders"]),
  view("GET", "/farm/orders/:id", ["orders"]),
  use("POST", "/farm/orders", ["orders"]),
  use("PUT", "/farm/orders/:id", ["orders"]),
  use("POST", "/farm/orders/:id/status", ["orders"]),
  use("DELETE", "/farm/orders/:id", ["orders"]),

  // Website orders
  view("GET", "/integrations/heartfelt/status", ["webOrders"]),
  view("GET", "/integrations/heartfelt/status-events", ["webOrders"]),
  use("POST", "/integrations/heartfelt/sync", ["webOrders"]),
  use("POST", "/integrations/heartfelt/units/:ref/download", ["webOrders"]),
  use("POST", "/integrations/heartfelt/units/:ref/queue", ["webOrders"]),
  use("POST", "/integrations/heartfelt/units/:ref/print-status", ["webOrders"]),

  // Files
  view("GET", "/file-storage/:fileStorageId", ["files"]),
  view("GET", "/file-storage/:fileStorageId/thumbnail/:index", ["files", "jobs"]),
  use("POST", "/file-storage/upload", ["files"]),
  use("POST", "/file-storage/:fileStorageId/analyze", ["files"]),
  use("DELETE", "/file-storage/:fileStorageId", ["files"]),
  use("POST", "/print-queue/:printerId/from-file", ["files"]),

  // Maintenance
  view("GET", "/printer-maintenance-log", ["maintenance"]),
  view("GET", "/printer-maintenance-log/:id", ["maintenance"]),
  use("POST", "/printer-maintenance-log", ["maintenance"]),
  use("POST", "/printer-maintenance-log/:id/complete", ["maintenance", "printers"]),
];

const compiled = GUEST_ROUTES.map((r) => ({
  ...r,
  regex: new RegExp("^" + (AppConstants.apiRoute + r.path).replace(/:[A-Za-z]+/g, "[^/]+") + "/?$"),
}));

const RANK: Record<GuestAccessLevel, number> = { none: 0, view: 1, use: 2 };

/** True when the pages' levels open this endpoint to a guest. `path` is the URL path without the query string. */
export function guestMayAccess(access: GuestPageAccess, method: string, path: string): boolean {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return compiled.some(
    (r) =>
      r.method === m && r.regex.test(path) && r.pages.some((page) => RANK[access[page] ?? "none"] >= RANK[r.level]),
  );
}

/** Fills missing pages with their defaults and drops unknown keys or levels. */
export function normalizeGuestPageAccess(input: unknown): GuestPageAccess {
  const source = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const result = { ...DEFAULT_GUEST_PAGE_ACCESS };
  for (const key of GUEST_PAGE_KEYS) {
    const level = source[key];
    if (typeof level === "string" && (GUEST_ACCESS_LEVELS as readonly string[]).includes(level)) {
      result[key] = level as GuestAccessLevel;
    }
  }
  return result;
}

/** Roles that only grant guest access (no ADMIN or OPERATOR) */
export function isGuestOnly(roles?: RoleName[]): boolean {
  return (
    !!roles?.length && roles.includes(ROLES.GUEST) && !roles.some((r) => r === ROLES.ADMIN || r === ROLES.OPERATOR)
  );
}

/** A printer as guests receive it: no API key or login */
export function withoutPrinterCredentials<T extends object>(printer: T): Omit<T, "apiKey" | "username" | "password"> {
  const {
    apiKey: _apiKey,
    username: _username,
    password: _password,
    ...rest
  } = printer as T & {
    apiKey?: unknown;
    username?: unknown;
    password?: unknown;
  };
  return rest;
}
