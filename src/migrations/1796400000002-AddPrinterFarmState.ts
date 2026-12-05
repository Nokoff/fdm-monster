import { MigrationInterface, QueryRunner } from "typeorm";

export class AddPrinterFarmState1796400000002 implements MigrationInterface {
  name = "AddPrinterFarmState1796400000002";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "printer_farm_state"
      (
        "printerId"         integer PRIMARY KEY NOT NULL,
        "bedClear"          boolean  NOT NULL DEFAULT (0),
        "autoDispatch"      boolean  NOT NULL DEFAULT (0),
        "printerModel"      varchar,
        "bedStateChangedAt" datetime,
        "bedStateReason"    varchar,
        CONSTRAINT "FK_printer_farm_state_printer" FOREIGN KEY ("printerId") REFERENCES "printer" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "printer_farm_state"`);
  }
}
