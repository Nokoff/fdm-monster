import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: what to check before printing one product, such as supports or a brim. */
@Entity()
export class ProductChecklist {
  /** The website's sku, or the product's name for a line without its own (print-checklist.ts) */
  @PrimaryColumn({ type: "varchar" })
  productKey: string;

  @Column({ type: "varchar", nullable: true })
  productName: string | null;

  @Column({ type: "json", nullable: false, default: "[]" })
  checks: string[];

  @Column({ type: "varchar", nullable: true })
  by: string | null;

  @Column({ type: "datetime" })
  updatedAt: Date;
}
