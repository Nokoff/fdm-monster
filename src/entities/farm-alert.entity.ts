import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * Farm fork: one row each time something needed someone (printer fault, pause, bed to clear, idle farm), kept after it
 * is over, so how long things wait and what keeps happening can be looked back on.
 */
@Entity()
export class FarmAlert {
  @PrimaryGeneratedColumn()
  id: number;

  /** FarmAlertItem's id: the same for the same issue, so it can occur in many rows */
  @Column({ type: "varchar" })
  key: string;

  /** No relation: the history outlives the printer */
  @Column({ type: "integer", nullable: true })
  printerId: number | null;

  @Column({ type: "varchar" })
  printerName: string;

  @Column({ type: "varchar" })
  severity: string;

  @Column({ type: "varchar" })
  kind: string;

  @Column({ type: "varchar" })
  title: string;

  @Column({ type: "varchar", nullable: true })
  detail: string | null;

  @Column({ type: "varchar", nullable: true })
  orderNumber: string | null;

  @Column({ type: "varchar", nullable: true })
  unit: string | null;

  @Column({ type: "datetime" })
  startedAt: Date;

  /** Null while it lasts */
  @Index()
  @Column({ type: "datetime", nullable: true })
  endedAt: Date | null;

  /** When FarmAlertTask sent a message about it. Prints, pauses and outages have their own notifications. */
  @Column({ type: "datetime", nullable: true })
  notifiedAt: Date | null;

  /** When FarmAlertTask reminded someone that it still waits */
  @Column({ type: "datetime", nullable: true })
  remindedAt: Date | null;
}
