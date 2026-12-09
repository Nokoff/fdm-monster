import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: single-row table (id = 1) with farm-wide switches shown on the Live page. */
@Entity()
export class FarmLiveSettings {
  @PrimaryColumn({ default: 1 })
  id: number;

  /** Restart Klipper and resume the saved print after a power cut (Moonraker printers such as the U1) */
  @Column({ default: false })
  powerLossAutoResume: boolean;
}
