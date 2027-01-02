import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
  UpdateDateColumn,
} from "typeorm";
import type { ChecksDone, WebsiteChecklist } from "@/services/heartfelt/print-checklist";

/** Signed print file as listed by the website (units[].print_file). */
export interface HeartfeltPrintFile {
  url: string;
  name: string;
  version: number;
  approved: boolean;
  size_bytes?: number | null;
  sha256?: string | null;
  kind?: "sliced" | "project" | string | null;
  printer_model?: string | null;
}

/** A filament the downloaded print file uses, read from the file itself. */
export interface HeartfeltFilament {
  slot: number;
  color: string | null;
  type: string | null;
  grams: number | null;
}

/** Farm fork: a paid order pulled from the Heartfelt Creations website (Phase 1 pull API). */
@Entity()
export class HeartfeltOrder {
  /** The website's order id, e.g. hc_0040 */
  @PrimaryColumn({ type: "varchar" })
  id: string;

  /** Order number as shown to the customer and in file labels, e.g. 0040 */
  @Column({ type: "varchar" })
  number: string;

  @Column({ type: "integer" })
  version: number;

  /** paid | cancelled */
  @Column({ type: "varchar" })
  status: string;

  @Column({ type: "varchar" })
  customerName: string;

  @Column({ type: "varchar", nullable: true })
  paidAt: string | null;

  @Column({ type: "varchar", nullable: true })
  shipBy: string | null;

  @Column({ type: "varchar", nullable: true })
  priority: string | null;

  @Column({ type: "text", nullable: true })
  notes: string | null;

  /** The website's updated_at for this version */
  @Column({ type: "varchar", nullable: true })
  remoteUpdatedAt: string | null;

  /** The order object as last received (signed links included) */
  @Column({ type: "json", nullable: false, default: "{}" })
  payload: Record<string, any>;

  @OneToMany(() => HeartfeltUnit, (unit) => unit.order, { cascade: true })
  units: Relation<HeartfeltUnit>[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

/** One physical piece of a website order, identified by its stable unit reference (ORD-0040-1). */
@Entity()
export class HeartfeltUnit {
  @PrimaryColumn({ type: "varchar" })
  ref: string;

  @Column({ type: "varchar" })
  orderId: string;

  @ManyToOne(() => HeartfeltOrder, (order) => order.units, { onDelete: "CASCADE" })
  @JoinColumn({ name: "orderId" })
  order?: Relation<HeartfeltOrder>;

  @Column({ type: "varchar" })
  lineId: string;

  @Column({ type: "varchar", nullable: true })
  sku: string | null;

  @Column({ type: "varchar", nullable: true })
  itemName: string | null;

  @Column({ type: "integer", nullable: true })
  colourCount: number | null;

  /** Place in line order; matches the production file labels ("0040 - 3. …"). Can shift after amendments. */
  @Column({ type: "integer", nullable: true })
  labelSeq: number | null;

  @Column({ type: "varchar" })
  fileBase: string;

  @Column({ type: "varchar" })
  stage: string;

  @Column({ type: "json", nullable: true })
  personalisation: Record<string, unknown> | null;

  /** The unit is no longer in the order (amended away) */
  @Column({ type: "boolean", default: false })
  removed: boolean;

  @Column({ type: "json", nullable: true })
  printFile: HeartfeltPrintFile | null;

  /** Farm file storage id of the downloaded print file */
  @Column({ type: "varchar", nullable: true })
  fileStorageId: string | null;

  /** print_file.version that fileStorageId holds */
  @Column({ type: "integer", nullable: true })
  fileVersion: number | null;

  @Column({ type: "text", nullable: true })
  fileError: string | null;

  /** SHA-256 of the downloaded copy, so a changed file under the same version is noticed too */
  @Column({ type: "varchar", nullable: true })
  fileSha256: string | null;

  @Column({ type: "json", nullable: false, default: "[]" })
  filaments: HeartfeltFilament[];

  /** Printer the file was sliced for (print_file.printer_model or the file's own metadata) */
  @Column({ type: "varchar", nullable: true })
  printerModel: string | null;

  /** Farm pool job created when the operator queued the unit */
  @Column({ type: "integer", nullable: true })
  jobId: number | null;

  /** printing | printed | failed, worked out from the printers' current file names */
  @Column({ type: "varchar", nullable: true })
  printStatus: string | null;

  @Column({ type: "integer", nullable: true })
  printerId: number | null;

  @Column({ type: "varchar", nullable: true })
  printedFileName: string | null;

  @Column({ type: "datetime", nullable: true })
  printedAt: Date | null;

  /** The unit's website stage when its current/last print started (to flag prints before Ready to Print) */
  @Column({ type: "varchar", nullable: true })
  printStartStage: string | null;

  /** Set when an admin started this unit early (before Ready to Print) */
  @Column({ type: "json", nullable: true })
  earlyPrint: HeartfeltEarlyPrint | null;

  /**
   * The printer the operator sent this unit's file to from the slicer (dragged onto its card on Live).
   * Cleared once the unit starts printing anywhere, or is marked printed.
   */
  @Column({ type: "integer", nullable: true })
  sentToPrinterId: number | null;

  @Column({ type: "datetime", nullable: true })
  sentToAt: Date | null;

  /** printing | printed | failed: the unit's base, when it is printed on its own. Never sent to the website. */
  @Column({ type: "varchar", nullable: true })
  basePrintStatus: string | null;

  @Column({ type: "integer", nullable: true })
  basePrinterId: number | null;

  @Column({ type: "varchar", nullable: true })
  basePrintedFileName: string | null;

  @Column({ type: "datetime", nullable: true })
  basePrintedAt: Date | null;

  /** The product's checks ticked for one version of the file */
  @Column({ type: "json", nullable: true })
  checksDone: ChecksDone | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

/** Who started a unit before Ready to Print, and with what */
export interface HeartfeltEarlyPrint {
  by: string;
  at: string;
  stage: string;
  fileVersion: number;
  approved: boolean;
  jobId: number;
}

/** Single-row poll state for the website integration. */
@Entity()
export class HeartfeltSyncState {
  @PrimaryColumn({ type: "integer" })
  id: number;

  /** The last reply's `at`, passed as the next updated_since */
  @Column({ type: "varchar", nullable: true })
  cursor: string | null;

  @Column({ type: "datetime", nullable: true })
  lastPollAt: Date | null;

  @Column({ type: "datetime", nullable: true })
  lastSuccessAt: Date | null;

  @Column({ type: "text", nullable: true })
  lastError: string | null;

  @Column({ type: "json", nullable: false, default: "[]" })
  palette: { name: string; hex: string; material: string; brand?: string | null }[];

  @Column({ type: "datetime", nullable: true })
  paletteAt: Date | null;

  /** The website's pre-print checklist, read with the palette; null when it does not send one */
  @Column({ type: "json", nullable: true })
  checklist: WebsiteChecklist | null;
}

/**
 * Farm fork: an order the forecast expected to miss its ship-by date. One row per order and ship-by date, kept after
 * the risk is over, so what goes wrong and how early it was seen can be looked back on.
 */
@Entity()
@Unique(["orderId", "shipBy"])
export class HeartfeltOrderRisk {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "varchar" })
  orderId: string;

  @Column({ type: "varchar" })
  orderNumber: string;

  @Column({ type: "varchar" })
  shipBy: string;

  /** too_late | queue | not_ready | no_printer | printing, as last forecast */
  @Column({ type: "varchar" })
  cause: string;

  /** When its last unit should be printed, as last forecast; null when no printer can take it */
  @Column({ type: "varchar", nullable: true })
  expectedAt: string | null;

  @Column({ type: "datetime" })
  detectedAt: Date;

  /** When a notification about it went out; null when no channel has taken one yet */
  @Column({ type: "datetime", nullable: true })
  notifiedAt: Date | null;

  /** When the forecast had it on time again, or it was printed or cancelled */
  @Column({ type: "datetime", nullable: true })
  clearedAt: Date | null;
}

/** Farm fork: a print status event waiting for, or already sent to, POST /api/print-farm/status. */
@Entity()
export class HeartfeltStatusEvent {
  /** event_id; reused on every retry so the website applies it once */
  @PrimaryColumn({ type: "varchar" })
  id: string;

  @Column({ type: "varchar" })
  unitRef: string;

  @Column({ type: "varchar" })
  orderId: string;

  /** printing | printed | failed */
  @Column({ type: "varchar" })
  status: string;

  /** print_file.version printed; null when the print was matched by its label only */
  @Column({ type: "integer", nullable: true })
  fileVersion: number | null;

  @Column({ type: "varchar", nullable: true })
  printer: string | null;

  @Column({ type: "varchar", nullable: true })
  fileName: string | null;

  /** Queue order: epoch milliseconds, strictly increasing (createdAt only has whole seconds) */
  @Column({ type: "integer" })
  seq: number;

  /** When it happened on the farm, ISO 8601 with offset */
  @Column({ type: "varchar" })
  at: string;

  /** pending | sent | rejected */
  @Column({ type: "varchar", default: "pending" })
  state: string;

  @Column({ type: "integer", default: 0 })
  attempts: number;

  @Column({ type: "datetime", nullable: true })
  nextAttemptAt: Date | null;

  /** Why the last attempt failed (network, HTTP) or why the website rejected the event */
  @Column({ type: "text", nullable: true })
  lastError: string | null;

  /** The website's result for this event */
  @Column({ type: "json", nullable: true })
  result: Record<string, any> | null;

  @Column({ type: "datetime", nullable: true })
  sentAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;
}
