import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: the hours someone can clear a bed and start a print (Settings > Working hours). */
export class AddAttendedHours1796400000016 implements MigrationInterface {
  name = "AddAttendedHours1796400000016";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "attendedFrom" integer NOT NULL DEFAULT (7)`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "attendedTo" integer NOT NULL DEFAULT (21)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "attendedTo"`);
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "attendedFrom"`);
  }
}
