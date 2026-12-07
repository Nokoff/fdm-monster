import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn, type Relation } from "typeorm";
import { Printer } from "@/entities/printer.entity";

/**
 * Farm fork: per-printer automation state. Kept out of the upstream Printer entity to keep the fork's
 * diff small. A printer is only auto-dispatched to when an operator has confirmed the bed is clear.
 */
@Entity()
export class PrinterFarmState {
  @PrimaryColumn()
  printerId: number;

  @OneToOne(() => Printer, { onDelete: "CASCADE" })
  @JoinColumn({ name: "printerId" })
  printer?: Relation<Printer>;

  @Column({ default: false })
  bedClear: boolean;

  @Column({ default: false })
  autoDispatch: boolean;

  /** Only offered single-colour prints, even when an AMS or several toolheads are fitted */
  @Column({ default: false })
  singleColour: boolean;

  /** Slicer printer model this printer accepts from the farm pool, e.g. "Bambu Lab P1S" or "Snapmaker U1" */
  @Column({ type: "varchar", nullable: true })
  printerModel: string | null;

  @Column({ type: "datetime", nullable: true })
  bedStateChangedAt: Date | null;

  @Column({ type: "varchar", nullable: true })
  bedStateReason: string | null;

  /** Average power draw while printing; null uses the farm default */
  @Column({ type: "real", nullable: true })
  powerWatts: number | null;

  /** Depreciation + maintenance per printing hour; null uses the farm default */
  @Column({ type: "real", nullable: true })
  machineHourlyRate: number | null;
}
