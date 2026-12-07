import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: printers kept for single-colour prints, even with an AMS fitted. */
export class AddPrinterSingleColour1796400000008 implements MigrationInterface {
  name = "AddPrinterSingleColour1796400000008";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "singleColour" boolean NOT NULL DEFAULT (0)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "singleColour"`);
  }
}
