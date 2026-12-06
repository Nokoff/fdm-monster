import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { HeartfeltStatusService } from "@/services/heartfelt/heartfelt-status.service";
import { suggestPrinters } from "@/services/heartfelt/printer-suggestion";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";

const refParam = z.object({ ref: z.string().regex(/^ORD-\d+-\d+$/, "Expected a unit reference like ORD-0040-1") });
const listQuery = z.object({ open: z.enum(["true", "false"]).optional() });
const eventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });
const printStatusSchema = z.object({ printStatus: z.enum(["printed", "failed"]).nullable() });

/** Farm fork: Heartfelt Creations website orders (Phase 1 pull API). */
@route(AppConstants.apiRoute + "/integrations/heartfelt")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class HeartfeltController {
  constructor(
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly liveStatusService: LiveStatusService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly heartfeltStatusService: HeartfeltStatusService,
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
    res.send(await this.heartfeltSyncService.listOrders(open !== "true"));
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

  @POST()
  @route("/units/:ref/print-status")
  async printStatus(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const { printStatus } = await validateInput(req.body, printStatusSchema);
    await this.heartfeltSyncService.setPrintStatus(ref, printStatus);
    res.send(await this.unitDto(ref));
  }

  @GET()
  @route("/units/:ref/suggestions")
  async suggestions(req: Request, res: Response) {
    const { ref } = await validateInput(req.params, refParam);
    const unit = await this.heartfeltSyncService.getUnit(ref);
    const [live, farm, palette] = await Promise.all([
      this.liveStatusService.listLive(),
      this.farmDispatchService.listStatus(),
      this.heartfeltSyncService.palette(),
    ]);
    const farmById = new Map(farm.map((f) => [f.printerId, f]));
    res.send(
      suggestPrinters(
        { printerModel: unit.printerModel, filaments: unit.filaments ?? [] },
        live.map((p) => ({
          printerId: p.printerId,
          name: p.name,
          enabled: p.enabled,
          online: p.online,
          state: p.state,
          remainingSeconds: p.remainingSeconds,
          printerModel: farmById.get(p.printerId)?.printerModel ?? null,
          bedClear: farmById.get(p.printerId)?.bedClear ?? false,
          loaded: p.filaments,
        })),
        palette,
      ),
    );
  }

  private async unitDto(ref: string) {
    const orders = await this.heartfeltSyncService.listOrders();
    return orders.flatMap((o) => o.units).find((u) => u.ref === ref) ?? null;
  }
}
