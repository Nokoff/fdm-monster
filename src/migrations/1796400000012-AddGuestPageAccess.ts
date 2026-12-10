import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: which pages users with only the GUEST role may see and use (Settings > Guest access). */
export class AddGuestPageAccess1796400000012 implements MigrationInterface {
  name = "AddGuestPageAccess1796400000012";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" ADD COLUMN "guestPageAccess" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "farm_live_settings" DROP COLUMN "guestPageAccess"`);
  }
}
