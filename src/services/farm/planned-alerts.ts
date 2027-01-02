/**
 * Farm fork: what will go wrong unless someone acts first: a file that must be ready soon, and a spool that will not
 * last for the print that was sent to its printer. Pure functions. Titles and details go to notifications and the AI:
 * never a customer, an engraving, a file name or a link.
 */
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { PRINTED_STAGES, stageLabel } from "@/services/heartfelt/heartfelt-sync.service";
import { type FileDeadline, shipByLabel } from "@/services/heartfelt/order-forecast";
import type { OrderForecast } from "@/services/heartfelt/order-forecast.service";
import type { NextPrintSuggestion } from "@/services/heartfelt/printer-suggestion";
import { shortagesOn } from "@/services/heartfelt/printer-suggestion";
import { shortageText } from "@/services/heartfelt/spool-check";
import { clock, type FarmAlertItem } from "./farm-alerts";
import type { LivePrinterDto } from "./live-status.service";

const FILE_DUE = ":file-due:";
export const isFileDueId = (id: string) => id.startsWith("order:") && id.includes(FILE_DUE);

const MAX_UNITS = 4;

export function fileDueAlert(d: FileDeadline, now: number): FarmAlertItem {
  const by = Date.parse(d.readyBy);
  const units = d.units.slice(0, MAX_UNITS).map((u) => `${u.ref} ${u.stageLabel}`);
  if (d.units.length > MAX_UNITS) units.push(`${d.units.length - MAX_UNITS} more`);
  return {
    id: `order:${d.orderId}${FILE_DUE}${d.shipBy}`,
    severity: "warning",
    kind: "workflow",
    printerId: null,
    printerName: "Orders",
    orderNumber: d.orderNumber,
    unit: null,
    title: `Order #${d.orderNumber}${d.express ? " (express)" : ""} needs its print file soon`,
    detail: `Ready to print by ${clock(by, now)} to make its ship-by date, ${shipByLabel(d.shipBy)}. Now: ${units.join(", ")}`,
    action: "Finish the file or get the approval",
    url: null,
  };
}

/** Units sent to a printer from the slicer whose spools there may run out */
export function spoolAlerts(
  printers: LivePrinterDto[],
  orders: Pick<HeartfeltOrderDto, "number" | "units">[],
  palette: { name: string; hex: string }[],
): FarmAlertItem[] {
  const byId = new Map(printers.filter((p) => p.enabled && p.online).map((p) => [p.printerId, p]));
  return orders.flatMap((o) =>
    o.units.flatMap((u): FarmAlertItem[] => {
      const p = u.sentToPrinterId === null ? undefined : byId.get(u.sentToPrinterId);
      // A project lists the grams of nothing, and a print that runs has its spools already
      if (!p || u.removed || u.printStatus === "printing" || u.printStatus === "printed") return [];
      if (p.order?.units.some((x) => x.ref === u.ref)) return [];
      const short = shortagesOn(u.filaments, p.filaments, palette);
      if (!short.length) return [];
      return [
        {
          id: `${p.printerId}:spool:${u.ref}`,
          severity: "warning",
          kind: "operational",
          printerId: p.printerId,
          printerName: p.name,
          orderNumber: o.number,
          unit: u.ref.replace(/^ORD-\d+-/, "#"),
          title: "Spool may run out",
          detail: `${u.ref}: ${short.map(shortageText).join("; ")}`,
          action: "Load a fuller spool before this print starts",
          url: null,
        },
      ];
    }),
  );
}

const FILE_CHECK = ":file-check:";
export const isFileCheckId = (id: string) => id.startsWith("order:") && id.includes(FILE_CHECK);

/** Units that can be printed now with a file that does not look right (file-check.ts). A new version is a new alert. */
export function fileCheckAlerts(orders: HeartfeltOrderDto[]): FarmAlertItem[] {
  return orders
    .filter((o) => o.status === "paid")
    .flatMap((o) =>
      o.units.flatMap((u): FarmAlertItem[] => {
        const problems = (u.warnings ?? []).filter((w) => w.code === "file_check").map((w) => w.message);
        // A failed print stays at Printing on the website: it needs printing again
        const waits =
          (u.stage === "ready_for_print" && u.printStatus !== "printing") ||
          (u.stage === "printing" && u.printStatus === "failed");
        if (u.removed || !waits || !problems.length) return [];
        return [
          {
            id: `order:${o.id}${FILE_CHECK}${u.ref}:v${u.fileVersion ?? 0}`,
            severity: "warning",
            kind: "workflow",
            printerId: null,
            printerName: "Orders",
            orderNumber: o.number,
            unit: u.ref.replace(/^ORD-\d+-/, "#"),
            title: `${u.ref}: check its print file`,
            detail: problems.join(". "),
            action: "Look at the file before it prints. Is it right? Snooze this until it clears",
            url: null,
          },
        ];
      }),
    );
}

const REPRINT = ":reprint:";
export const isReprintId = (id: string) => id.startsWith("order:") && id.includes(REPRINT);

const ON_ITS_WAY = ["QUEUED", "PRINTING", "PAUSED"];

/** Units whose print failed and that have not started again */
export const failedUnits = (orders: HeartfeltOrderDto[]) =>
  orders
    .filter((o) => o.status === "paid")
    .flatMap((o) => o.units.map((unit) => ({ order: o, unit })))
    .filter(
      ({ unit: u }) =>
        !u.removed &&
        u.printStatus === "failed" &&
        !PRINTED_STAGES.includes(u.stage) &&
        !ON_ITS_WAY.includes(u.jobStatus ?? ""),
    );

/** For each failed print: where and when it goes again, and whether its order still makes its date */
export function reprintAlerts(
  orders: HeartfeltOrderDto[],
  next: Record<number, NextPrintSuggestion>,
  forecast: OrderForecast,
  printers: Pick<LivePrinterDto, "printerId" | "name">[],
  now: number,
): FarmAlertItem[] {
  const name = new Map(printers.map((p) => [p.printerId, p.name]));
  const at = (iso: string) => clock(Date.parse(iso), now);
  const suggested = new Map(Object.entries(next).map(([id, s]) => [s.ref, { printerId: Number(id), ...s }]));

  return failedUnits(orders).map(({ order, unit }) => {
    const ready = unit.fileState === "ready" && (unit.stage === "ready_for_print" || unit.stage === "printing");
    const s = suggested.get(unit.ref);
    const later = forecast.reprints.find((r) => r.ref === unit.ref);
    let plan: string;
    if (!ready) plan = `It needs its print file first (now: ${stageLabel(unit.stage)})`;
    else if (s) {
      const start = s.expectedStart ? `, start about ${at(s.expectedStart)}` : "";
      const end = s.expectedEnd ? `, done about ${at(s.expectedEnd)}` : "";
      plan = `Next on ${name.get(s.printerId)}${start}${end}`;
    } else if (later) {
      const from = `${at(later.startsAt)}, done about ${at(later.endsAt)}`;
      plan = `${unit.sentToPrinterId ? "Sent to" : "After other prints on"} ${name.get(later.printerId)}, start about ${from}`;
    } else plan = "No working printer can take it now";

    const label = order.shipBy && shipByLabel(order.shipBy);
    const late = forecast.orders.some((r) => r.orderId === order.id);
    // Without a file or a printer the forecast cannot tell, unless it is too late already
    let date = label ? `Ship by ${label}` : null;
    if (label && late) date = `Order #${order.number} will miss its ship-by date, ${label}`;
    else if (label && ready && (s || later)) date = `Order #${order.number} still makes its ship-by date, ${label}`;
    return {
      id: `order:${order.id}${REPRINT}${unit.ref}`,
      severity: "warning",
      kind: "workflow",
      printerId: null,
      printerName: "Orders",
      orderNumber: order.number,
      unit: unit.ref.replace(/^ORD-\d+-/, "#"),
      title: `${unit.ref} failed: print it again`,
      detail: [plan, date].filter(Boolean).join(". "),
      action: ready ? "Look at what went wrong before you start it again" : "Get its file ready",
      url: null,
    };
  });
}
