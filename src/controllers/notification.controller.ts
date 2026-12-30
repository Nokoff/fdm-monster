import { before, DELETE, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { NotificationService } from "@/services/notifications/notification.service";
import {
  notificationChannelSchema,
  notificationEventKeys,
  notificationIdParamSchema,
} from "@/services/notifications/notification.constants";

/** Farm fork: admin-only management of Telegram / ntfy / webhook / WhatsApp call notification channels. */
@route(AppConstants.apiRoute + "/notifications")
@before([authenticate(), authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
export class NotificationController {
  constructor(private readonly notificationService: NotificationService) {}

  @GET()
  @route("/events")
  async events(_req: Request, res: Response) {
    res.send(notificationEventKeys);
  }

  @GET()
  @route("/channels")
  async list(_req: Request, res: Response) {
    const channels = await this.notificationService.list();
    res.send(channels.map((c) => this.notificationService.toDto(c)));
  }

  @POST()
  @route("/channels")
  async create(req: Request, res: Response) {
    const input = await validateInput(req.body, notificationChannelSchema);
    const channel = await this.notificationService.create(input);
    res.send(this.notificationService.toDto(channel));
  }

  @PUT()
  @route("/channels/:id")
  async update(req: Request, res: Response) {
    const { id } = await validateInput(req.params, notificationIdParamSchema);
    const input = await validateInput(req.body, notificationChannelSchema);
    const channel = await this.notificationService.update(id, input);
    res.send(this.notificationService.toDto(channel));
  }

  @DELETE()
  @route("/channels/:id")
  async delete(req: Request, res: Response) {
    const { id } = await validateInput(req.params, notificationIdParamSchema);
    await this.notificationService.delete(id);
    res.status(204).send();
  }

  @POST()
  @route("/channels/:id/test")
  async test(req: Request, res: Response) {
    const { id } = await validateInput(req.params, notificationIdParamSchema);
    res.send(await this.notificationService.sendTest(id));
  }
}
