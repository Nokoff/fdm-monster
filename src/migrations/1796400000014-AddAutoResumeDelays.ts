import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: how long each auto-resume on the Live page waits before it acts. */
export class AddAutoResumeDelays1796400000014 implements MigrationInterface {
  name = "AddAutoResumeDelays1796400000014";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "powerLossDelaySeconds" integer NOT NULL DEFAULT (20)`,
    );
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "tangleDelaySeconds" integer NOT NULL DEFAULT (15)`,
    );
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "feederDelaySeconds" integer NOT NULL DEFAULT (15)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "feederDelaySeconds"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "tangleDelaySeconds"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "powerLossDelaySeconds"`);
  }
}
