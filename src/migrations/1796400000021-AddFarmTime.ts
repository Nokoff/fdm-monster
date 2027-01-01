import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: how long each printer spent on what, per day. */
export class AddFarmTime1796400000021 implements MigrationInterface {
  name = "AddFarmTime1796400000021";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "farm_time" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "day" varchar NOT NULL, "printerId" integer NOT NULL, "printerName" varchar NOT NULL, "cause" varchar NOT NULL, "seconds" integer NOT NULL, CONSTRAINT "UQ_farm_time_day_printer_cause" UNIQUE ("day", "printerId", "cause"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "farm_time"`);
  }
}
