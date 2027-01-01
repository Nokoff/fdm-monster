import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: recognise printers that got another address, and keep when that happened. */
export class AddPrinterAddress1796400000022 implements MigrationInterface {
  name = "AddPrinterAddress1796400000022";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "printer_identity" ("printerId" integer PRIMARY KEY NOT NULL, "ids" text NOT NULL, "printerURL" varchar NOT NULL, CONSTRAINT "FK_printer_identity_printer" FOREIGN KEY ("printerId") REFERENCES "printer" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`,
    );
    await queryRunner.query(
      `CREATE TABLE "printer_address_change" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "printerId" integer NOT NULL, "printerName" varchar NOT NULL, "fromHost" varchar NOT NULL, "toHost" varchar NOT NULL, "changedAt" datetime NOT NULL)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "printer_address_change"`);
    await queryRunner.query(`DROP TABLE "printer_identity"`);
  }
}
