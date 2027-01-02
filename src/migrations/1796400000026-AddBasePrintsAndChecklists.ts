import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: base prints per unit, and the print checklist (the website's and the farm's own per product). */
export class AddBasePrintsAndChecklists1796400000026 implements MigrationInterface {
  name = "AddBasePrintsAndChecklists1796400000026";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "basePrintStatus" varchar`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "basePrinterId" integer`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "basePrintedFileName" varchar`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "basePrintedAt" datetime`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "checksDone" text`);
    await queryRunner.query(`ALTER TABLE "heartfelt_sync_state" ADD COLUMN "checklist" text`);
    await queryRunner.query(
      `CREATE TABLE "product_checklist" ("productKey" varchar PRIMARY KEY NOT NULL, "productName" varchar, "checks" text NOT NULL DEFAULT ('[]'), "by" varchar, "updatedAt" datetime NOT NULL)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "product_checklist"`);
    await queryRunner.query(`ALTER TABLE "heartfelt_sync_state" DROP COLUMN "checklist"`);
    for (const column of ["checksDone", "basePrintedAt", "basePrintedFileName", "basePrinterId", "basePrintStatus"])
      await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "${column}"`);
  }
}
