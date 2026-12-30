import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: the questions put to the AI, with their answers and use of tokens. */
export class AddFarmAiQuestions1796400000019 implements MigrationInterface {
  name = "AddFarmAiQuestions1796400000019";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_ai_question" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "askedAt" datetime NOT NULL, "question" varchar NOT NULL, "answer" varchar, "model" varchar NOT NULL, "inputTokens" integer NOT NULL DEFAULT (0), "cachedTokens" integer NOT NULL DEFAULT (0), "outputTokens" integer NOT NULL DEFAULT (0))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_farm_ai_question_asked_at" ON "farm_ai_question" ("askedAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_farm_ai_question_asked_at"`);
    await queryRunner.query(`DROP TABLE "farm_ai_question"`);
  }
}
