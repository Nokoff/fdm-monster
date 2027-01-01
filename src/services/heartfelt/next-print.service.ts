import { LiveStatusService } from "@/services/farm/live-status.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { HeartfeltSyncService } from "./heartfelt-sync.service";
import { OrderForecastService } from "./order-forecast.service";
import { assignNextPrints, isLateToStart, type NextPrintCandidate } from "./printer-suggestion";

/** Farm fork: which website unit to print next on each printer. The Live page and the AI both go by this. */
export class NextPrintService {
  constructor(
    private readonly liveStatusService: LiveStatusService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly orderForecastService: OrderForecastService,
  ) {}

  /** Keyed by printer id; only printers that can take a print and have one to suggest */
  async nextPrints(now = Date.now()) {
    const [live, farm, orders, palette, hours] = await Promise.all([
      this.liveStatusService.listLive(),
      this.farmDispatchService.listStatus(),
      this.heartfeltSyncService.listOrders(false),
      this.heartfeltSyncService.palette(),
      this.orderForecastService.attendedHours(),
    ]);
    const farmById = new Map(farm.map((f) => [f.printerId, f]));
    // Units already on a printer (including one that just finished and is not marked printed yet, and one on a printer
    // that dropped offline: it may well be printing on)
    const onPrinter = new Set(live.flatMap((p) => (p.order ?? p.lastPrint?.order)?.units.map((u) => u.ref) ?? []));
    // Units the operator sent to a printer from the slicer go to that printer, and that printer needs no suggestion
    const sentTo = new Set<number>();
    for (const o of orders) {
      for (const u of o.units) if (u.sentToPrinterId && !u.removed) sentTo.add(u.sentToPrinterId);
    }
    // Orders with a unit printed, queued or on a printer: their other units come first
    const started = new Set(live.flatMap((p) => (p.order ? [p.order.orderNumber] : [])));
    for (const o of orders) {
      const begun = o.units.some(
        (u) => u.printStatus === "printed" || ["QUEUED", "PRINTING", "PAUSED"].includes(u.jobStatus ?? ""),
      );
      if (begun) started.add(o.number);
    }
    // One unit still to print that is late makes the order late: its units print together
    const late = new Set(
      orders
        .filter((o) =>
          o.units.some(
            (u) =>
              !u.removed &&
              u.printStatus !== "printed" &&
              u.printStatus !== "printing" &&
              isLateToStart(o.shipBy, u.printSeconds, now),
          ),
        )
        .map((o) => o.number),
    );
    const candidates: NextPrintCandidate[] = orders
      .filter((o) => o.status === "paid")
      .flatMap((o) =>
        o.units
          .filter(
            (u) =>
              !u.removed &&
              // A failed print stays at Printing on the website: it needs printing again
              (u.stage === "ready_for_print" || (u.stage === "printing" && u.printStatus === "failed")) &&
              u.fileState === "ready" &&
              (u.printStatus === null || u.printStatus === "failed") &&
              !["QUEUED", "PRINTING", "PAUSED"].includes(u.jobStatus ?? "") &&
              !onPrinter.has(u.ref) &&
              !u.sentToPrinterId,
          )
          .map((u) => ({
            ref: u.ref,
            orderNumber: o.number,
            customerName: o.customerName,
            itemName: u.itemName,
            shortName: u.shortName,
            engraving: u.engraving,
            shipBy: o.shipBy,
            express: o.priority === "express",
            lateToStart: late.has(o.number),
            operationsUrl: u.operationsUrl,
            needsSlicing: u.printFile?.kind === "project",
            unsliced: u.printFile?.kind === "project",
            printerModel: u.printerModel,
            filaments: u.filaments,
            colourCount: u.colourCount,
            orderStarted: started.has(o.number),
            printSeconds: u.printSeconds,
            printSecondsFrom: u.printSecondsFrom,
          })),
      );
    return assignNextPrints(
      live
        .filter((p) => !sentTo.has(p.printerId))
        .map((p) => ({
          printerId: p.printerId,
          name: p.name,
          enabled: p.enabled,
          online: p.online,
          state: p.state,
          remainingSeconds: p.remainingSeconds,
          printerModel: farmById.get(p.printerId)?.printerModel ?? null,
          bedClear: farmById.get(p.printerId)?.bedClear ?? false,
          minColours: farmById.get(p.printerId)?.minColours ?? null,
          maxColours: farmById.get(p.printerId)?.maxColours ?? null,
          loaded: p.filaments,
          currentOrder: p.order?.orderNumber ?? null,
        })),
      candidates,
      palette,
      { now, hours },
    );
  }
}
