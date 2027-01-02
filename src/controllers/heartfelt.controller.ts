import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { isGuestOnly } from "@/constants/guest-access.constants";
import { validateInput } from "@/handlers/validators";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { HeartfeltStatusService } from "@/services/heartfelt/heartfelt-status.service";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { suggestPrinters } from "@/services/heartfelt/printer-suggestion";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { FileStorageService } from "@/services/file-storage.service";
import { NotFoundException } from "@/exceptions/runtime.exceptions";
import { readPreviewImage } from "@/services/heartfelt/unit-thumbnail.util";
import { HeartfeltClient } from "@/services/heartfelt/heartfelt.client";
import { existsSync } from "node:fs";

const refParam = z.object({ ref: z.string().regex(/^ORD-\d+-\d+$/, "Expected a unit reference like ORD-0040-1") });
const listQuery = z.object({ open: z.enum(["true", "false"]).optional() });
const eventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });
const printStatusSchema = z.object({ printStatus: z.enum(["printed", "failed"]).nullable() });
const checksSchema = z.object({ checks: z.array(z.string().trim().max(300)).max(50) });
const sentToSchema = z.object({ printerId: z.number().int().positive().nullable() });

/** Farm fork: Heartfelt Creations website orders (Phase 1 pull API). */
@route(AppConstants.apiRoute + "/integrations/heartfelt")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class HeartfeltController {
  constructor(
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly liveStatusService: LiveStatusService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly heartfeltStatusService: HeartfeltStatusService,
    private readonly fileStorageService: FileStorageService,
    private readonly heartfeltClient: HeartfeltClient,
    private readonly orderForecastService: OrderForecastService,
    private readonly nextPrintService: NextPrintService,
  ) {}

  @GET()
  @route("/status")
  async status(_req: Request, res: Response) {
    res.send(await this.heartfeltSyncService.status());
  }

  @POST()
  @route("/sync")
  async sync(_req: Request, res: Response) {
    const poll = await this.heartfeltSyncService.poll();
    const status = await this.heartfeltStatusService.flush();
    res.send({ ...poll, statusSent: status.sent, statusRejected: status.rejected });
  }

  /** Print status events sent (or waiting to be sent) to the website, newest first */
  @GET()
  @route("/status-events")
  async statusEvents(req: Request, res: Response) {
    const { limit } = await validateInput(req.query, eventsQuery);
    res.send(await this.heartfeltStatusService.listEvents(limit ?? 50));
  }

  @GET()
  @route("/orders")
  async orders(req: Request, res: Response) {
    const { open } = await validateInput(req.query, listQuery);
    const orders = await this.heartfeltSyncService.listOrders(open !== "true");
    // Guests see what Live shows; order notes and the website's admin links stay with staff
    res.send(
      isGuestOnly(req.roles)
        ? orders.map((o) => ({ ...o, notes: null, units: o.units.map((u) => ({ ...u, operationsUrl: null })) }))
        : orders,
    );
  }

  @GET()
  @route("/palette")
  async palette(_req: Request, res: Response) {
    res.send(await this.heartfeltSyncService.palette());
  }

  @POST()
  @route("/units/:ref/download")
  async download(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    await this.heartfeltSyncService.downloadUnit(ref);
    res.send(await this.unitDto(ref));
  }

  @POST()
  @route("/units/:ref/queue")
  async queue(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    await this.heartfeltSyncService.queueUnit(ref);
    res.send(await this.unitDto(ref));
  }

  /**
   * Admins only: start a unit before Ready to Print (Mesh + Texture Approved, Preparing Print File or Awaiting Final Approval).
   * The client confirms first; the farm records who did it on the unit and the job.
   */
  @POST()
  @route("/units/:ref/print-early")
  @before([authorizeRoles([ROLES.ADMIN])])
  async printEarly(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const by = req.user?.username?.trim() || (req.user?.id ? `user ${req.user.id}` : "admin (no login)");
    await this.heartfeltSyncService.printEarly(ref, by);
    res.send(await this.unitDto(ref));
  }

  @POST()
  @route("/units/:ref/print-status")
  async printStatus(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { printStatus } = await validateInput(req.body, printStatusSchema);
    await this.heartfeltSyncService.setPrintStatus(ref, printStatus);
    res.send(await this.unitDto(ref));
  }

  /** Orders with everything printed, ready to put together, and the bases still to print */
  @GET()
  @route("/assembly")
  async assembly(_req: Request, res: Response) {
    res.send(await this.heartfeltSyncService.assembly());
  }

  /** The unit's base; the website is not told */
  @POST()
  @route("/units/:ref/base-status")
  async baseStatus(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { printStatus } = await validateInput(req.body, printStatusSchema);
    await this.heartfeltSyncService.setBaseStatus(ref, printStatus);
    res.send(await this.unitDto(ref));
  }

  @GET()
  @route("/units/:ref/checklist")
  async checklist(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    res.send(await this.heartfeltSyncService.checklist(ref));
  }

  /** The checks that are ticked for this unit: the whole list each time */
  @POST()
  @route("/units/:ref/checklist")
  async checksDone(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { checks } = await validateInput(req.body, checksSchema);
    res.send(await this.heartfeltSyncService.setChecksDone(ref, checks, req.user?.username ?? null));
  }

  /** The checks of this unit's product, for all its units: the whole list each time */
  @POST()
  @route("/units/:ref/product-checks")
  async productChecks(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { checks } = await validateInput(req.body, checksSchema);
    res.send(await this.heartfeltSyncService.setProductChecks(ref, checks, req.user?.username ?? null));
  }

  /**
   * The printer the operator sent this unit to from the slicer (Live: a Ready to Print card dropped on a printer).
   * Only recorded here; the farm sends nothing. `{ printerId: null }` clears it.
   */
  @POST()
  @route("/units/:ref/sent-to")
  async sentTo(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { printerId } = await validateInput(req.body, sentToSchema);
    await this.heartfeltSyncService.setSentTo(ref, printerId);
    res.send(await this.unitDto(ref));
  }

  /** Sends the unit's downloaded 3MF so the operator can open it in the slicer or copy it to a printer */
  @GET()
  @route("/units/:ref/file")
  async file(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const unit = await this.heartfeltSyncService.getUnit(ref);
    if (!unit.fileStorageId || this.heartfeltSyncService.fileState(unit) !== "ready") {
      throw new NotFoundException(`${ref} has no downloaded print file yet`);
    }
    const path = this.fileStorageService.getFilePath(unit.fileStorageId);
    if (!existsSync(path)) throw new NotFoundException(`The stored print file for ${ref} is missing`);
    // The website's file name, or the unit reference, never anything from the request
    const name = (unit.printFile?.name ?? "").replace(/[^\w .()#-]/g, "_").trim() || ref;
    res.download(path, /\.(3mf|gcode|bgcode)$/i.test(name) ? name : `${name}.3mf`);
  }

  /** Small picture of the model for the Live page's "Print next" suggestions */
  @GET()
  @route("/units/:ref/thumbnail")
  async thumbnail(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const unit = await this.heartfeltSyncService.getUnit(ref);
    if (unit.removed || unit.order?.status !== "paid") throw new NotFoundException(`No model preview for ${ref}`);
    let image: { contentType: string; body: Buffer } | null = null;
    if (unit.fileStorageId && this.heartfeltSyncService.fileState(unit) === "ready") {
      image = readPreviewImage(this.fileStorageService.getFilePath(unit.fileStorageId));
      if (!image) {
        const body = await this.fileStorageService.getThumbnail(unit.fileStorageId, 0);
        if (body) image = { contentType: body[0] === 0xff ? "image/jpeg" : "image/png", body };
      }
    }
    image ??= await this.heartfeltClient.unitPreview(ref);
    if (!image) throw new NotFoundException(`No model preview for ${ref}`);
    res.type(image.contentType).send(image.body);
  }

  @GET()
  @route("/units/:ref/suggestions")
  async suggestions(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const unit = await this.heartfeltSyncService.getUnit(ref);
    const [live, farm, palette, sent] = await Promise.all([
      this.liveStatusService.listLive(),
      this.farmDispatchService.listStatus(),
      this.heartfeltSyncService.palette(),
      // Units already sent to a printer from the slicer print before this one
      this.heartfeltSyncService.sentBacklog(ref),
    ]);
    const farmById = new Map(farm.map((f) => [f.printerId, f]));
    res.send(
      suggestPrinters(
        {
          printerModel: unit.printerModel,
          filaments: unit.filaments ?? [],
          // From the stored order too, so a unit stored without a count still gets the website's
          colourCount: (await this.unitDto(ref))?.colourCount ?? unit.colourCount,
          unsliced: unit.printFile?.kind === "project",
        },
        live.map((p) => ({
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
          sentWaiting: sent.get(p.printerId) ?? null,
        })),
        palette,
      ),
    );
  }

  /**
   * For every enabled, online printer that is printing, paused, finished or idle: the one website unit to print
   * on it next, by how many of the colours it already has loaded. No two printers get the same unit.
   * Keyed by printer id.
   */
  @GET()
  @route("/next-prints")
  async nextPrints(_req: Request, res: Response) {
    const assigned = await this.nextPrintService.nextPrints();
    // A list per printer, as the client expects; it holds that printer's one unit
    res.send(Object.fromEntries(Object.entries(assigned).map(([printerId, s]) => [printerId, [s]])));
  }

  /** Orders that will miss their ship-by date at the current pace, earliest ship-by first */
  @GET()
  @route("/at-risk")
  async atRisk(_req: Request, res: Response) {
    res.send(await this.orderForecastService.forecast());
  }

  private async unitDto(ref: string) {
    const orders = await this.heartfeltSyncService.listOrders();
    return orders.flatMap((o) => o.units).find((u) => u.ref === ref) ?? null;
  }
}
