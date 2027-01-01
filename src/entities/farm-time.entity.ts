import { Column, Entity, PrimaryGeneratedColumn, Unique } from "typeorm";

/** Farm fork: how long each printer spent on what, per day (farm-time.ts). Kept, so weeks can be compared. */
@Entity()
@Unique(["day", "printerId", "cause"])
export class FarmTime {
  @PrimaryGeneratedColumn()
  id: number;

  /** Server time, "2026-01-05" */
  @Column({ type: "varchar" })
  day: string;

  /** No relation: the history outlives the printer */
  @Column({ type: "integer" })
  printerId: number;

  @Column({ type: "varchar" })
  printerName: string;

  @Column({ type: "varchar" })
  cause: string;

  @Column({ type: "integer" })
  seconds: number;
}
