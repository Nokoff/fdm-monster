import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn, type Relation } from "typeorm";
import { Printer } from "@/entities/printer.entity";

/** Farm fork: what tells a Klipper printer apart wherever it is on the network (printer-address.ts). */
@Entity()
export class PrinterIdentity {
  @PrimaryColumn()
  printerId: number;

  @OneToOne(() => Printer, { onDelete: "CASCADE" })
  @JoinColumn({ name: "printerId" })
  printer?: Relation<Printer>;

  /** Its network cards and board, e.g. "mac:aa:bb:cc:dd:ee:ff" */
  @Column({ type: "simple-json" })
  ids: string[];

  /** The address it had then: another one was typed in by a person, and is believed */
  @Column({ type: "varchar" })
  printerURL: string;
}
