import { MigrationInterface, QueryRunner } from "typeorm";

export class AddFarmCosting1796400000003 implements MigrationInterface {
  name = "AddFarmCosting1796400000003";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "farm_cost_settings"
      (
        "id"                       integer PRIMARY KEY NOT NULL DEFAULT (1),
        "currency"                 varchar NOT NULL DEFAULT ('ZAR'),
        "filamentCostPerKg"        real    NOT NULL DEFAULT (350),
        "electricityCostPerKwh"    real    NOT NULL DEFAULT (3.5),
        "labourCostPerPrint"       real    NOT NULL DEFAULT (10),
        "failureMarkupPercent"     real    NOT NULL DEFAULT (10),
        "profitMarginPercent"      real    NOT NULL DEFAULT (50),
        "defaultPrinterPowerWatts" real    NOT NULL DEFAULT (150),
        "defaultMachineHourlyRate" real    NOT NULL DEFAULT (8)
      )
    `);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "powerWatts" real`);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "machineHourlyRate" real`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "machineHourlyRate"`);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "powerWatts"`);
    await queryRunner.query(`DROP TABLE "farm_cost_settings"`);
  }
}
