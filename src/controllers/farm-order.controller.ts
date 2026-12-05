import { before, DELETE, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { FarmOrderService } from "@/services/farm/farm-order.service";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const orderSchema = z.object({
  customerName: z.string().trim().min(1).max(120),
  customerContact: z.string().trim().max(200).nullable().optional(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "dueDate must be YYYY-MM-DD")
    .nullable()
    .optional(),
  notes: z.string().max(4000).nullable().optional(),
  items: z
    .array(
      z.object({
        fileStorageId: z.string().trim().min(1),
        quantity: z.number().int().min(1).max(500),
        unitPrice: z.number().min(0).max(1_000_000).nullable().optional(),
      }),
    )
    .max(100),
});
const statusSchema = z.object({ status: z.enum(["queued", "done", "delivered", "cancelled"]) });
const listQuery = z.object({ status: z.string().max(20).optional() });

/** Farm fork: customer orders whose items are printed through the farm pool. */
@route(AppConstants.apiRoute + "/farm/orders")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class FarmOrderController {
  constructor(private readonly farmOrderService: FarmOrderService) {}

  @GET()
  @route("/")
  async list(req: Request, res: Response) {
    const { status } = await validateInput(req.query, listQuery);
    const orders = await this.farmOrderService.list(status);
    res.send(await Promise.all(orders.map((o) => this.farmOrderService.toDto(o))));
  }

  @GET()
  @route("/export.csv")
  async exportCsv(_req: Request, res: Response) {
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="orders.csv"' });
    res.send(await this.farmOrderService.exportCsv());
  }

  @GET()
  @route("/:id")
  async get(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    res.send(await this.farmOrderService.toDto(await this.farmOrderService.get(id)));
  }

  @POST()
  @route("/")
  async create(req: Request, res: Response) {
    const input = await validateInput(req.body, orderSchema);
    res.send(await this.farmOrderService.toDto(await this.farmOrderService.create(input)));
  }

  @PUT()
  @route("/:id")
  async update(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const input = await validateInput(req.body, orderSchema);
    res.send(await this.farmOrderService.toDto(await this.farmOrderService.update(id, input)));
  }

  @POST()
  @route("/:id/status")
  async setStatus(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { status } = await validateInput(req.body, statusSchema);
    res.send(await this.farmOrderService.toDto(await this.farmOrderService.setStatus(id, status)));
  }

  @DELETE()
  @route("/:id")
  async delete(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    await this.farmOrderService.delete(id);
    res.status(204).send();
  }
}
