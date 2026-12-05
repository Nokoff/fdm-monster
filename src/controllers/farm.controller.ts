import { before, DELETE, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const bedClearSchema = z.object({ clear: z.boolean(), reason: z.string().trim().max(200).optional() });
const settingsSchema = z.object({
  autoDispatch: z.boolean().optional(),
  printerModel: z.string().trim().max(120).nullable().optional(),
});
const fromFileSchema = z.object({ fileStorageId: z.string().trim().min(1) });
const reorderSchema = z.object({ jobIds: z.array(z.number().int().positive()) });

/** Farm fork: bed-clear gate, auto-dispatch settings and the farm-wide job pool. */
@route(AppConstants.apiRoute + "/farm")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class FarmController {
  constructor(private readonly farmDispatchService: FarmDispatchService) {}

  @GET()
  @route("/printers")
  async listPrinters(_req: Request, res: Response) {
    res.send(await this.farmDispatchService.listStatus());
  }

  @PUT()
  @route("/printers/:id")
  async updatePrinter(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const settings = await validateInput(req.body, settingsSchema);
    res.send(await this.farmDispatchService.updateSettings(id, settings));
  }

  @POST()
  @route("/printers/:id/bed-clear")
  async setBedClear(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { clear, reason } = await validateInput(req.body, bedClearSchema);
    res.send(await this.farmDispatchService.setBedClear(id, clear, reason));
  }

  @GET()
  @route("/pool")
  async listPool(_req: Request, res: Response) {
    const jobs = await this.farmDispatchService.listPool();
    res.send(
      jobs.map((j) => ({
        id: j.id,
        fileName: j.fileName,
        queuePosition: j.queuePosition,
        printerModel: (j.metadata as any)?.printerModel ?? null,
        estimatedTimeSeconds: j.metadata?.gcodePrintTimeSeconds ?? null,
        filamentGrams: j.metadata?.totalFilamentUsedGrams ?? j.metadata?.filamentUsedGrams ?? null,
        createdAt: j.createdAt,
      })),
    );
  }

  @POST()
  @route("/pool/from-file")
  async addFileToPool(req: Request, res: Response) {
    const { fileStorageId } = await validateInput(req.body, fromFileSchema);
    const job = await this.farmDispatchService.addFileToPool(fileStorageId);
    res.send({ id: job.id, fileName: job.fileName, status: job.status, queuePosition: job.queuePosition });
  }

  @POST()
  @route("/pool/reorder")
  async reorderPool(req: Request, res: Response) {
    const { jobIds } = await validateInput(req.body, reorderSchema);
    await this.farmDispatchService.reorderPool(jobIds);
    res.send();
  }

  @POST()
  @route("/pool/:id")
  async moveToPool(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const job = await this.farmDispatchService.moveJobToPool(id);
    res.send({ id: job.id, status: job.status, queuePosition: job.queuePosition });
  }

  @DELETE()
  @route("/pool/:id")
  async removeFromPool(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    await this.farmDispatchService.removeFromPool(id);
    res.status(204).send();
  }

  @POST()
  @route("/dispatch")
  async dispatchNow(_req: Request, res: Response) {
    res.send(await this.farmDispatchService.dispatchReadyPrinters());
  }
}
