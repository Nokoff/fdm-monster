import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: farm-wide Live page switches (power-loss auto-resume). */
export class AddFarmLiveSettings1796400000009 implements MigrationInterface {
  name = "AddFarmLiveSettings1796400000009";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "farm_live_settings"
      (
        "id"                  integer PRIMARY KEY NOT NULL DEFAULT (1),
        "powerLossAutoResume" boolean NOT NULL DEFAULT (0)
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "farm_live_settings"`);
  }
}
