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

  /**
   * The fewest and most colours a print may use to go to this printer, set on the Farm page; null = no limit.
   * E.g. a P1S kept for single colour takes 1 to 1, a Snapmaker U1 2 to 4. (Replaces the old singleColour
   * column, which is no longer read.)
   */
  @Column({ type: "integer", nullable: true })
  minColours: number | null;

  @Column({ type: "integer", nullable: true })
  maxColours: number | null;

  /** Slicer printer model this printer accepts from the farm pool, e.g. "Bambu Lab P1S" or "Snapmaker U1" */
  @Column({ type: "varchar", nullable: true })
  printerModel: string | null;

  /** Toolhead indexes (extruder[N]) whose tangle alerts are auto-resumed, comma separated, e.g. "2" */
  @Column({ type: "varchar", nullable: true })
  tangleResumeExtruders: string | null;

  /** Toolhead indexes (extruder[N]) whose feeder wheel_speed faults are auto-resumed, comma separated, e.g. "3" */
  @Column({ type: "varchar", nullable: true })
  feederResumeExtruders: string | null;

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
