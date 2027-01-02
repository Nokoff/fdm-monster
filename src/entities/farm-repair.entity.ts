import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";

/** Farm fork: something a person repaired or changed, and the problem it should solve. */
@Entity()
export class FarmRepair {
  @PrimaryGeneratedColumn()
  id: number;

  /** FarmPattern's id: what it should solve; null for other work on a printer */
  @Column({ type: "varchar", nullable: true })
  patternId: string | null;

  /** The problem in words, as it was called then */
  @Column({ type: "varchar", nullable: true })
  problem: string | null;

  /** How often it happened in the 14 days before */
  @Column({ type: "integer", nullable: true })
  timesBefore: number | null;

  /** No relation: the history outlives the printer. Null for a problem that is not one printer's. */
  @Column({ type: "integer", nullable: true })
  printerId: number | null;

  @Column({ type: "varchar", nullable: true })
  printerName: string | null;

  /** What was done, as typed */
  @Column({ type: "varchar" })
  fix: string;

  @Column({ type: "datetime" })
  doneAt: Date;
}
