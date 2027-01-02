import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: working hours per weekday, days off, and alerts put off on every screen. */
export class AddDaysOffAndSnooze1796400000025 implements MigrationInterface {
  name = "AddDaysOffAndSnooze1796400000025";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "attendedDays" text`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "daysOff" text`);
    await queryRunner.query(
      `CREATE TABLE "farm_alert_snooze" ("key" varchar PRIMARY KEY NOT NULL, "until" datetime, "reason" varchar NOT NULL, "by" varchar, "at" datetime NOT NULL)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "farm_alert_snooze"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "daysOff"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "attendedDays"`);
  }
}
