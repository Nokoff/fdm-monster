import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: whether an order could make its ship-by date when it came in. One row per order, also for orders without a date. */
@Entity()
export class HeartfeltOrderCheck {
  @PrimaryColumn({ type: "varchar" })
  orderId: string;

  @Column({ type: "varchar" })
  orderNumber: string;

  @Column({ type: "varchar", nullable: true })
  shipBy: string | null;

  /** Null when there was nothing to say: no ship-by date, or nothing to print */
  @Column({ type: "boolean", nullable: true })
  inTime: boolean | null;

  /** The answer in words, as sent */
  @Column({ type: "varchar", nullable: true })
  text: string | null;

  @Column({ type: "datetime" })
  checkedAt: Date;

  @Column({ type: "datetime", nullable: true })
  notifiedAt: Date | null;
}
