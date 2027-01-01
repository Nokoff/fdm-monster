import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/** Farm fork: one row per morning or evening summary, so none goes out twice and what was reported can be read back. */
@Entity()
export class FarmSummary {
  @PrimaryGeneratedColumn()
  id: number;

  /** "morning", "evening" or "weekly" */
  @Column({ type: "varchar" })
  kind: string;

  /** The moment it was planned for; the next summary covers the time from here on */
  @Index({ unique: true })
  @Column({ type: "datetime" })
  dueAt: Date;

  @Column({ type: "varchar" })
  title: string;

  @Column({ type: "varchar" })
  body: string;

  /** Null when there was nothing worth a message */
  @Column({ type: "datetime", nullable: true })
  sentAt: Date | null;
}
