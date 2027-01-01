/**
 * Farm fork: what will go wrong unless someone acts first: a file that must be ready soon, and a spool that will not
 * last for the print that was sent to its printer. Pure functions. Titles and details go to notifications and the AI:
 * never a customer, an engraving, a file name or a link.
 */
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { type FileDeadline, shipByLabel } from "@/services/heartfelt/order-forecast";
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
