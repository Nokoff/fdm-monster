import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: repairs with the problem they should solve, and whether each new order could make its date. */
export class AddRepairsAndOrderChecks1796400000023 implements MigrationInterface {
  name = "AddRepairsAndOrderChecks1796400000023";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_repair" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "patternId" varchar, "problem" varchar, "timesBefore" integer, "printerId" integer, "printerName" varchar, "fix" varchar NOT NULL, "doneAt" datetime NOT NULL)`,
    );
    await queryRunner.query(
      `CREATE TABLE "heartfelt_order_check" ("orderId" varchar PRIMARY KEY NOT NULL, "orderNumber" varchar NOT NULL, "shipBy" varchar, "inTime" boolean, "text" varchar, "checkedAt" datetime NOT NULL, "notifiedAt" datetime)`,
    );
    // The orders the farm already has are not new
    await queryRunner.query(
      `INSERT INTO "heartfelt_order_check" ("orderId", "orderNumber", "shipBy", "checkedAt") SELECT "id", "number", "shipBy", datetime('now') FROM "heartfelt_order"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "heartfelt_order_check"`);
    await queryRunner.query(`DROP TABLE "farm_repair"`);
  }
}
