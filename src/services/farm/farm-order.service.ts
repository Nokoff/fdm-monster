import { randomUUID } from "node:crypto";
import { In, type Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmOrder, FarmOrderItem, FarmOrderStatus } from "@/entities/farm-order.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { FileStorageService } from "@/services/file-storage.service";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { FarmDispatchService } from "./farm-dispatch.service";
import { FarmCostingService } from "./farm-costing.service";
import { calculateCost } from "./cost-calculator";

export interface OrderItemInput {
  fileStorageId: string;
  quantity: number;
  unitPrice?: number | null;
}

export interface OrderInput {
  customerName: string;
  customerContact?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  items: OrderItemInput[];
}

export interface OrderProgress {
  copies: number;
  completed: number;
  printing: number;
  failed: number;
  waiting: number;
}

export interface OrderItemDto {
  id: number;
  fileStorageId: string;
  fileName: string;
  quantity: number;
  printerModel: string | null;
  unitCost: number | null;
  unitPrice: number | null;
  calculatedUnitPrice: number | null;
  priceOverridden: boolean;
  lineCost: number | null;
  lineTotal: number | null;
  progress: OrderProgress;
}

export interface OrderDto {
  id: number;
  reference: string;
  customerName: string;
  customerContact: string | null;
  status: string;
  dueDate: string | null;
  notes: string | null;
  currency: string;
  items: OrderItemDto[];
  totalCost: number | null;
  totalPrice: number | null;
  progress: OrderProgress;
  createdAt: Date;
  updatedAt: Date;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const FAILED = ["FAILED", "CANCELLED"];

/** Farm fork: customer orders → farm pool jobs, with price/cost totals and print progress. */
export class FarmOrderService {
  private readonly orderRepository: Repository<FarmOrder>;
  private readonly itemRepository: Repository<FarmOrderItem>;
  private readonly jobRepository: Repository<PrintJob>;

  constructor(
    typeormService: TypeormService,
    private readonly fileStorageService: FileStorageService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly farmCostingService: FarmCostingService,
  ) {
    const ds = typeormService.getDataSource();
    this.orderRepository = ds.getRepository(FarmOrder);
    this.itemRepository = ds.getRepository(FarmOrderItem);
    this.jobRepository = ds.getRepository(PrintJob);
  }

  async list(status?: string): Promise<FarmOrder[]> {
    return this.orderRepository.find({
      where: status ? { status } : {},
      relations: ["items"],
      order: { createdAt: "DESC" },
    });
  }

  async get(id: number): Promise<FarmOrder> {
    const order = await this.orderRepository.findOne({ where: { id }, relations: ["items"] });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    return order;
  }

  async create(input: OrderInput): Promise<FarmOrder> {
    const items = await this.buildItems(input.items);
    const order = await this.orderRepository.save(
      this.orderRepository.create({
        reference: `tmp-${randomUUID()}`,
        customerName: input.customerName,
        customerContact: input.customerContact ?? null,
        dueDate: input.dueDate ?? null,
        notes: input.notes ?? null,
        status: FarmOrderStatus.Draft,
        items,
      }),
    );
    order.reference = `ORD-${String(order.id).padStart(4, "0")}`;
    await this.orderRepository.update(order.id, { reference: order.reference });
    return this.get(order.id);
  }

  async update(id: number, input: OrderInput): Promise<FarmOrder> {
    const order = await this.get(id);
    order.customerName = input.customerName;
    order.customerContact = input.customerContact ?? null;
    order.dueDate = input.dueDate ?? null;
    order.notes = input.notes ?? null;
    if (order.status === FarmOrderStatus.Draft) {
      await this.itemRepository.delete({ orderId: id });
      order.items = await this.buildItems(input.items);
    } else if (!this.sameItems(order.items, input.items)) {
      throw new BadRequestException("Items can only be changed while the order is a draft");
    } else {
      // Price overrides may still change after queueing
      for (const item of order.items) {
        const match = input.items.find((i) => i.fileStorageId === item.fileStorageId && i.quantity === item.quantity);
        if (match && match.unitPrice !== undefined) item.unitPrice = match.unitPrice;
      }
    }
    await this.orderRepository.save(order);
    return this.get(id);
  }

  async setStatus(id: number, status: string): Promise<FarmOrder> {
    const order = await this.get(id);
    if (status === FarmOrderStatus.Cancelled) return this.cancel(id);
    if (status === FarmOrderStatus.Queued && order.status === FarmOrderStatus.Draft) return this.queue(id);
    const allowed = [FarmOrderStatus.Done, FarmOrderStatus.Delivered] as string[];
    if (!allowed.includes(status)) throw new BadRequestException(`Cannot set order status to '${status}'`);
    if (order.status === FarmOrderStatus.Draft || order.status === FarmOrderStatus.Cancelled) {
      throw new BadRequestException(`A ${order.status} order cannot become ${status}`);
    }
    order.status = status;
    await this.orderRepository.save(order);
    return this.get(id);
  }

  /** Creates one farm-pool job per copy of every item. */
  async queue(id: number): Promise<FarmOrder> {
    const order = await this.get(id);
    if (order.status !== FarmOrderStatus.Draft) throw new BadRequestException("Only draft orders can be queued");
    if (!order.items.length) throw new BadRequestException("Order has no items");
    for (const item of order.items) {
      const jobIds: number[] = [];
      for (let i = 0; i < item.quantity; i++) {
        const job = await this.farmDispatchService.addFileToPool(item.fileStorageId);
        jobIds.push(job.id);
      }
      item.jobIds = jobIds;
      await this.itemRepository.save(item);
    }
    order.status = FarmOrderStatus.Queued;
    await this.orderRepository.save(order);
    return this.get(id);
  }

  /** Cancels the order and pulls its not-yet-started jobs out of the pool. */
  async cancel(id: number): Promise<FarmOrder> {
    const order = await this.get(id);
    const jobIds = order.items.flatMap((i) => i.jobIds ?? []);
    if (jobIds.length) {
      const waiting = await this.jobRepository.find({ where: { id: In(jobIds), status: "QUEUED" } });
      for (const job of waiting) {
        job.status = "CANCELLED";
        job.queuePosition = null;
        job.statusReason = `Order ${order.reference} cancelled`;
        await this.jobRepository.save(job);
      }
    }
    order.status = FarmOrderStatus.Cancelled;
    await this.orderRepository.save(order);
    return this.get(id);
  }

  async delete(id: number): Promise<void> {
    const order = await this.get(id);
    if (order.status !== FarmOrderStatus.Draft && order.status !== FarmOrderStatus.Cancelled) {
      throw new BadRequestException("Cancel the order before deleting it");
    }
    await this.orderRepository.delete(id);
  }

  async toDto(order: FarmOrder): Promise<OrderDto> {
    const rates = await this.farmCostingService.ratesFor(null);
    const allJobIds = order.items.flatMap((i) => i.jobIds ?? []);
    const jobs = allJobIds.length ? await this.jobRepository.find({ where: { id: In(allJobIds) } }) : [];
    const jobStatus = new Map(jobs.map((j) => [j.id, j.status]));

    const items: OrderItemDto[] = [];
    for (const item of order.items.sort((a, b) => a.id - b.id)) {
      const metadata = await this.fileStorageService.loadMetadata(item.fileStorageId).catch(() => null);
      const grams = metadata?.totalFilamentUsedGrams ?? metadata?.filamentUsedGrams ?? null;
      const seconds = metadata?.gcodePrintTimeSeconds ?? null;
      const cost =
        grams !== null && seconds !== null
          ? calculateCost({ filamentGrams: grams, printSeconds: seconds }, rates)
          : null;
      const calculatedUnitPrice = cost?.unitPrice ?? null;
      const unitPrice = item.unitPrice ?? calculatedUnitPrice;
      items.push({
        id: item.id,
        fileStorageId: item.fileStorageId,
        fileName: item.fileName,
        quantity: item.quantity,
        printerModel: metadata?.printerModel ?? null,
        unitCost: cost?.unitCost ?? null,
        unitPrice,
        calculatedUnitPrice,
        priceOverridden: item.unitPrice !== null && item.unitPrice !== undefined,
        lineCost: cost ? round2(cost.unitCost * item.quantity) : null,
        lineTotal: unitPrice !== null ? round2(unitPrice * item.quantity) : null,
        progress: this.progressFor(item, jobStatus),
      });
    }

    const sum = (vals: (number | null)[]) =>
      vals.some((v) => v === null) ? null : round2(vals.reduce((a, b) => a! + b!, 0)!);
    const progress = items.reduce<OrderProgress>(
      (acc, i) => ({
        copies: acc.copies + i.progress.copies,
        completed: acc.completed + i.progress.completed,
        printing: acc.printing + i.progress.printing,
        failed: acc.failed + i.progress.failed,
        waiting: acc.waiting + i.progress.waiting,
      }),
      { copies: 0, completed: 0, printing: 0, failed: 0, waiting: 0 },
    );

    // An order whose copies have all printed is done
    if (order.status === FarmOrderStatus.Queued && progress.copies > 0 && progress.completed === progress.copies) {
      order.status = FarmOrderStatus.Done;
      await this.orderRepository.update(order.id, { status: order.status });
    }

    return {
      id: order.id,
      reference: order.reference,
      customerName: order.customerName,
      customerContact: order.customerContact,
      status: order.status,
      dueDate: order.dueDate,
      notes: order.notes,
      currency: rates.currency,
      items,
      totalCost: sum(items.map((i) => i.lineCost)),
      totalPrice: sum(items.map((i) => i.lineTotal)),
      progress,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  async exportCsv(): Promise<string> {
    const orders = await Promise.all((await this.list()).map((o) => this.toDto(o)));
    const header = [
      "reference",
      "customer",
      "contact",
      "status",
      "due",
      "items",
      "copies",
      "printed",
      "cost",
      "price",
      "currency",
      "created",
    ];
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = orders.map((o) =>
      [
        o.reference,
        o.customerName,
        o.customerContact,
        o.status,
        o.dueDate,
        o.items.length,
        o.progress.copies || o.items.reduce((a, i) => a + i.quantity, 0),
        o.progress.completed,
        o.totalCost,
        o.totalPrice,
        o.currency,
        new Date(o.createdAt).toISOString(),
      ]
        .map(esc)
        .join(","),
    );
    return [header.join(","), ...rows].join("\r\n") + "\r\n";
  }

  private progressFor(item: FarmOrderItem, jobStatus: Map<number, string>): OrderProgress {
    const ids = item.jobIds ?? [];
    const statuses = ids.map((id) => jobStatus.get(id));
    const completed = statuses.filter((s) => s === "COMPLETED").length;
    const printing = statuses.filter((s) => s === "PRINTING" || s === "PAUSED").length;
    const failed = statuses.filter((s) => s && FAILED.includes(s)).length;
    return {
      copies: ids.length,
      completed,
      printing,
      failed,
      waiting: ids.length - completed - printing - failed,
    };
  }

  private async buildItems(inputs: OrderItemInput[]): Promise<FarmOrderItem[]> {
    const items: FarmOrderItem[] = [];
    for (const input of inputs) {
      if (!(await this.fileStorageService.fileExists(input.fileStorageId))) {
        throw new BadRequestException(`File ${input.fileStorageId} not found in storage`);
      }
      const metadata = await this.fileStorageService.loadMetadata(input.fileStorageId);
      items.push(
        this.itemRepository.create({
          fileStorageId: input.fileStorageId,
          fileName: metadata?._originalFileName || metadata?.fileName || input.fileStorageId,
          quantity: input.quantity,
          unitPrice: input.unitPrice ?? null,
          jobIds: [],
        }),
      );
    }
    return items;
  }

  private sameItems(existing: FarmOrderItem[], inputs: OrderItemInput[]): boolean {
    if (existing.length !== inputs.length) return false;
    const key = (f: string, q: number) => `${f}×${q}`;
    const a = existing.map((i) => key(i.fileStorageId, i.quantity)).sort();
    const b = inputs.map((i) => key(i.fileStorageId, i.quantity)).sort();
    return a.every((v, i) => v === b[i]);
  }
}
