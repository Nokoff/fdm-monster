import { before, GET, route } from "awilix-express";
import type { Request, Response } from "express";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { ParamId } from "@/middleware/param-converter.middleware";
import { AuthenticationError } from "@/exceptions/runtime.exceptions";
import { SettingsStore } from "@/state/settings.store";
import { CameraHubService } from "@/services/camera/camera-hub.service";
import { CameraTicketService } from "@/services/camera/camera-ticket.service";

/**
 * Farm fork: serves printer-native cameras (Bambu LAN camera, Snapmaker U1) through the server.
 * Stream/snapshot endpoints authenticate with a short-lived ticket so they work in <img> tags.
 */
@route(`${AppConstants.apiRoute}/camera-proxy`)
export class CameraProxyController {
  constructor(
    private readonly cameraHubService: CameraHubService,
    private readonly cameraTicketService: CameraTicketService,
    private readonly settingsStore: SettingsStore,
  ) {}

  @GET()
  @route("/:id/ticket")
  @before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN, ROLES.GUEST]), ParamId("id")])
  async ticket(req: Request, res: Response) {
    const id = req.local.id;
    const { ticket, expiresAt } = this.cameraTicketService.issue(id);
    const base = `${AppConstants.apiRoute}/camera-proxy/${id}`;
    res.send({
      ticket,
      expiresAt,
      mjpegUrl: `${base}/mjpeg?ticket=${ticket}`,
      snapshotUrl: `${base}/snapshot?ticket=${ticket}`,
    });
  }

  @GET()
  @route("/:id/status")
  @before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN, ROLES.GUEST]), ParamId("id")])
  async status(req: Request, res: Response) {
    res.send(this.cameraHubService.getStatus(req.local.id) ?? { cameraId: req.local.id, running: false });
  }

  @GET()
  @route("/:id/mjpeg")
  @before([ParamId("id")])
  async mjpeg(req: Request, res: Response) {
    await this.requireTicket(req);
    await this.cameraHubService.addViewer(req.local.id, res);
  }

  @GET()
  @route("/:id/snapshot")
  @before([ParamId("id")])
  async snapshot(req: Request, res: Response) {
    await this.requireTicket(req);
    const frame = await this.cameraHubService.snapshot(req.local.id);
    res.set({ "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
    res.send(frame);
  }

  private async requireTicket(req: Request) {
    if (!(await this.settingsStore.getLoginRequired())) return;
    if (!this.cameraTicketService.isValid(req.query.ticket, req.local.id)) {
      throw new AuthenticationError("Missing or expired camera ticket");
    }
  }
}
