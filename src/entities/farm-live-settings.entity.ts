import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: single-row table (id = 1) with farm-wide switches shown on the Live page. */
@Entity()
export class FarmLiveSettings {
  @PrimaryColumn({ default: 1 })
  id: number;

  /** Restart Klipper and resume the saved print after a power cut (Moonraker printers such as the U1) */
  @Column({ default: false })
  powerLossAutoResume: boolean;

  /** Resume prints paused by a filament tangle alert on the toolheads chosen per printer (false positives) */
  @Column({ default: false })
  tangleAutoResume: boolean;

  /** Resume prints paused by the U1 feeder's wheel_speed fault on the toolheads chosen per printer (false positives) */
  @Column({ default: false })
  feederAutoResume: boolean;

  /** Seconds each auto-resume waits before it acts */
  @Column({ default: 20 })
  powerLossDelaySeconds: number;

  @Column({ default: 15 })
  tangleDelaySeconds: number;

  @Column({ default: 15 })
  feederDelaySeconds: number;

  /** The hours of the day someone can clear a bed and start a print: whole hours, `to` up to 24 (Settings > Working hours) */
  @Column({ default: 7 })
  attendedFrom: number;

  @Column({ default: 21 })
  attendedTo: number;

  /** Weekdays (0 = Sunday) with other hours than those; null for a day = nobody is there */
  @Column({ type: "simple-json", nullable: true })
  attendedDays: Record<string, { from: number; to: number } | null> | null;

  /** Dates nobody is there, "2027-01-15" */
  @Column({ type: "simple-json", nullable: true })
  daysOff: string[] | null;

  /** Low utilisation alert: below this percentage of enabled printers printing while work waits (0 = off)... */
  @Column({ default: 50 })
  lowUseBelow: number;

  /** ...for this many minutes */
  @Column({ default: 10 })
  lowUseMinutes: number;

  /** Remind once when a stopped printer still waits for someone after this many minutes (0 = never) */
  @Column({ default: 30 })
  remindMinutes: number;

  /** Guest access level per page (GuestPageAccess); null means the defaults (Live view only) */
  @Column({ type: "simple-json", nullable: true })
  guestPageAccess: Record<string, string> | null;
}
