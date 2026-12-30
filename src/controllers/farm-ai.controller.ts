import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { FarmAiError, FarmAiService } from "@/services/farm-ai/farm-ai.service";

const askSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  history: z
    .array(z.object({ question: z.string().trim().min(1).max(1000), answer: z.string().trim().min(1).max(20_000) }))
    .max(10)
    .optional(),
});

/** Farm fork: questions about the farm, answered by Claude. Staff only: each question costs money. */
@route(AppConstants.apiRoute + "/farm-ai")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class FarmAiController {
  constructor(private readonly farmAiService: FarmAiService) {}

  @GET()
  @route("/")
  async status(_req: Request, res: Response) {
    res.send(await this.farmAiService.status());
  }

  @POST()
  @route("/ask")
  async ask(req: Request, res: Response) {
    const { question, history } = await validateInput(req.body, askSchema);
    try {
      res.send(await this.farmAiService.ask(question, history ?? []));
    } catch (e) {
      if (!(e instanceof FarmAiError)) throw e;
      // The request itself was fine: the page shows this in place of an answer
      res.send({ error: e.message });
    }
  }
}
