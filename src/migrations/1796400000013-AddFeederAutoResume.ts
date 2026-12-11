import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: auto-resume prints paused by the U1 feeder's wheel_speed fault, with its own switch and toolheads. */
export class AddFeederAutoResume1796400000013 implements MigrationInterface {
  name = "AddFeederAutoResume1796400000013";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "feederAutoResume" boolean NOT NULL DEFAULT (0)`,
    );
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "feederResumeExtruders" varchar`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "feederResumeExtruders"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "feederAutoResume"`);
  }
}
