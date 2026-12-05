import { Column, Entity, PrimaryColumn } from "typeorm";

/** Farm fork: single-row table (id = 1) with the farm-wide costing defaults. */
@Entity()
export class FarmCostSettings {
  @PrimaryColumn({ default: 1 })
  id: number;

  @Column({ type: "varchar", default: "ZAR" })
  currency: string;

  /** Default filament price per kilogram, used when a job has no spool-specific price */
  @Column({ type: "real", default: 350 })
  filamentCostPerKg: number;

  @Column({ type: "real", default: 3.5 })
  electricityCostPerKwh: number;

  /** Fixed handling/labour cost added per print (removal, packing, post-processing) */
  @Column({ type: "real", default: 10 })
  labourCostPerPrint: number;

  /** Added to cover failed prints, e.g. 10 = +10% */
  @Column({ type: "real", default: 10 })
  failureMarkupPercent: number;

  /** Profit margin on top of the cost, e.g. 50 = price is 1.5 × cost */
  @Column({ type: "real", default: 50 })
  profitMarginPercent: number;

  /** Defaults for printers without their own rates */
  @Column({ type: "real", default: 150 })
  defaultPrinterPowerWatts: number;

  @Column({ type: "real", default: 8 })
  defaultMachineHourlyRate: number;
}
