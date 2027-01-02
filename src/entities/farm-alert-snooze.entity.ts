import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: an alert someone put off on every screen. Gone once the alert is over or the time has passed. */
@Entity()
export class FarmAlertSnooze {
  /** FarmAlertItem's id */
  @PrimaryColumn({ type: "varchar" })
  key: string;

  /** Null = until the alert is over */
  @Column({ type: "datetime", nullable: true })
  until: Date | null;

  /** Typed by a person, so it stays in the app: never in a message and never sent to the AI */
  @Column({ type: "varchar" })
  reason: string;

  @Column({ type: "varchar", nullable: true })
  by: string | null;

  @Column({ type: "datetime" })
  at: Date;
}
