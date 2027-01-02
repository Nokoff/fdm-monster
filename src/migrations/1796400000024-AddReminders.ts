import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: remind once when a stopped printer still waits for someone after this many minutes (0 = never). */
export class AddReminders1796400000024 implements MigrationInterface {
  name = "AddReminders1796400000024";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "remindMinutes" integer NOT NULL DEFAULT (30)`,
    );
    await queryRunner.query(`ALTER TABLE "farm_alert" ADD COLUMN "remindedAt" datetime`);
    // What has been open since before the update is no news
    await queryRunner.query(`UPDATE "farm_alert" SET "remindedAt" = datetime('now') WHERE "endedAt" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_alert" DROP COLUMN "remindedAt"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "remindMinutes"`);
  }
}
