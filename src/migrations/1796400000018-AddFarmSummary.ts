import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: the morning and evening summaries that were sent. */
export class AddFarmSummary1796400000018 implements MigrationInterface {
  name = "AddFarmSummary1796400000018";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_summary" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "kind" varchar NOT NULL, "dueAt" datetime NOT NULL, "title" varchar NOT NULL, "body" varchar NOT NULL, "sentAt" datetime)`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_farm_summary_due_at" ON "farm_summary" ("dueAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_farm_summary_due_at"`);
    await queryRunner.query(`DROP TABLE "farm_summary"`);
  }
}
