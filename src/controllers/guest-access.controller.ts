import { before, GET, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { GUEST_ACCESS_LEVELS, GUEST_PAGE_KEYS } from "@/constants/guest-access.constants";
import { GuestAccessService } from "@/services/farm/guest-access.service";

const level = z.enum(GUEST_ACCESS_LEVELS);
const pageAccessSchema = z
  .object(
    Object.fromEntries(GUEST_PAGE_KEYS.map((key) => [key, level.optional()])) as Record<
      string,
      z.ZodOptional<typeof level>
    >,
  )
  .strict();

/** Farm fork: which pages guests may see (view) and use. Everyone signed in can read it, so the menu can hide pages. */
@route(AppConstants.apiRoute + "/guest-access")
@before([authenticate()])
export class GuestAccessController {
  constructor(private readonly guestAccessService: GuestAccessService) {}

  @GET()
  @route("/")
  async get(req: Request, res: Response) {
    res.send({ pages: await this.guestAccessService.getPageAccess() });
  }

  @PUT()
  @route("/")
  @before([authorizeRoles([ROLES.ADMIN])])
  async update(req: Request, res: Response) {
    const pages = await validateInput(req.body?.pages ?? {}, pageAccessSchema);
    res.send({ pages: await this.guestAccessService.setPageAccess(pages) });
  }
}
