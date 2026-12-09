import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Farm fork: how many colours a printer takes (from/to, empty = no limit), set on the Farm page. Replaces the
 * "single colour only" switch: a printer that had it on takes 1 to 1 colours. The old column is left in place.
 */
export class AddPrinterColourRange1796400000010 implements MigrationInterface {
  name = "AddPrinterColourRange1796400000010";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "minColours" integer`);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "maxColours" integer`);
    await queryRunner.query(
      `UPDATE "printer_farm_state" SET "minColours" = 1, "maxColours" = 1 WHERE "singleColour" = 1`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "printer_farm_state" SET "singleColour" = 1 WHERE "maxColours" = 1`);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "maxColours"`);
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "minColours"`);
  }
}
