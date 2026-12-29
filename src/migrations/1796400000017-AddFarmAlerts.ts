import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: history of what needed someone, and when too few printers printing counts as an alert. */
export class AddFarmAlerts1796400000017 implements MigrationInterface {
  name = "AddFarmAlerts1796400000017";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_alert" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "key" varchar NOT NULL, "printerId" integer, "printerName" varchar NOT NULL, "severity" varchar NOT NULL, "kind" varchar NOT NULL, "title" varchar NOT NULL, "detail" varchar, "orderNumber" varchar, "unit" varchar, "startedAt" datetime NOT NULL, "endedAt" datetime, "notifiedAt" datetime)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_farm_alert_ended_at" ON "farm_alert" ("endedAt")`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "lowUseBelow" integer NOT NULL DEFAULT (50)`);
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "lowUseMinutes" integer NOT NULL DEFAULT (10)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "lowUseMinutes"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "lowUseBelow"`);
    await queryRunner.query(`DROP INDEX "IDX_farm_alert_ended_at"`);
    await queryRunner.query(`DROP TABLE "farm_alert"`);
  }
}
