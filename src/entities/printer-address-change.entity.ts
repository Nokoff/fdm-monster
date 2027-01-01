import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";

/** Farm fork: one row each time a printer was found at a new address and followed there. */
@Entity()
export class PrinterAddressChange {
  @PrimaryGeneratedColumn()
  id: number;

  /** No relation: the history outlives the printer */
  @Column({ type: "integer" })
  printerId: number;

  @Column({ type: "varchar" })
  printerName: string;

  @Column({ type: "varchar" })
  fromHost: string;

  @Column({ type: "varchar" })
  toHost: string;

  @Column({ type: "datetime" })
  changedAt: Date;
}
