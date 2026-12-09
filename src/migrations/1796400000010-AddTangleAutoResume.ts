import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: auto-resume prints paused by false filament tangle alerts, per printer and toolhead. */
export class AddTangleAutoResume1796400000010 implements MigrationInterface {
  name = "AddTangleAutoResume1796400000010";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "farm_live_settings" ADD COLUMN "tangleAutoResume" boolean NOT NULL DEFAULT (0)`,
    );
    await queryRunner.query(`ALTER TABLE "printer_farm_state" ADD COLUMN "tangleResumeExtruders" varchar`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "printer_farm_state" DROP COLUMN "tangleResumeExtruders"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "tangleAutoResume"`);
  }
}
