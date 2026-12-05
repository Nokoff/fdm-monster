import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from "typeorm";

export const FarmOrderStatus = {
  Draft: "draft",
  Queued: "queued",
  Done: "done",
  Delivered: "delivered",
  Cancelled: "cancelled",
} as const;

/** Farm fork: a customer order. Items are queued into the farm pool as one print job per copy. */
@Entity()
export class FarmOrder {
  @PrimaryGeneratedColumn()
  id: number;

  /** Human reference, e.g. ORD-0007 */
  @Column({ type: "varchar", unique: true })
  reference: string;

  @Column({ type: "varchar" })
  customerName: string;

  @Column({ type: "varchar", nullable: true })
  customerContact: string | null;

  @Column({ type: "varchar", default: FarmOrderStatus.Draft })
  status: string;

  @Column({ type: "date", nullable: true })
  dueDate: string | null;

  @Column({ type: "text", nullable: true })
  notes: string | null;

  @OneToMany(() => FarmOrderItem, (item) => item.order, { cascade: true })
  items: Relation<FarmOrderItem>[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

@Entity()
export class FarmOrderItem {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  orderId: number;

  @ManyToOne(() => FarmOrder, (order) => order.items, { onDelete: "CASCADE" })
  @JoinColumn({ name: "orderId" })
  order?: Relation<FarmOrder>;

  @Column({ type: "varchar" })
  fileStorageId: string;

  @Column({ type: "varchar" })
  fileName: string;

  @Column({ default: 1 })
  quantity: number;

  /** Overrides the calculated price per copy */
  @Column({ type: "real", nullable: true })
  unitPrice: number | null;

  /** Print job ids created when the order was queued (one per copy) */
  @Column({ type: "json", nullable: false, default: "[]" })
  jobIds: number[];
}
