import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: the phone calls made to the owner. */
export class AddFarmCalls1796400000020 implements MigrationInterface {
  name = "AddFarmCalls1796400000020";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_call" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "channelId" integer NOT NULL, "event" varchar NOT NULL, "title" varchar NOT NULL, "at" datetime NOT NULL, "accepted" boolean, "conversationId" varchar, "error" varchar)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_farm_call_at" ON "farm_call" ("at")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_farm_call_at"`);
    await queryRunner.query(`DROP TABLE "farm_call"`);
  }
}
