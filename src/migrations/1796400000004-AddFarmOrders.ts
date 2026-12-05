import { MigrationInterface, QueryRunner } from "typeorm";

export class AddFarmOrders1796400000004 implements MigrationInterface {
  name = "AddFarmOrders1796400000004";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "farm_order"
      (
        "id"              integer PRIMARY KEY AUTOINCREMENT NOT NULL,
        "reference"       varchar  NOT NULL,
        "customerName"    varchar  NOT NULL,
        "customerContact" varchar,
        "status"          varchar  NOT NULL DEFAULT ('draft'),
        "dueDate"         date,
        "notes"           text,
        "createdAt"       datetime NOT NULL DEFAULT (datetime('now')),
        "updatedAt"       datetime NOT NULL DEFAULT (datetime('now')),
        CONSTRAINT "UQ_farm_order_reference" UNIQUE ("reference")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "farm_order_item"
      (
        "id"            integer PRIMARY KEY AUTOINCREMENT NOT NULL,
        "orderId"       integer NOT NULL,
        "fileStorageId" varchar NOT NULL,
        "fileName"      varchar NOT NULL,
        "quantity"      integer NOT NULL DEFAULT (1),
        "unitPrice"     real,
        "jobIds"        json    NOT NULL DEFAULT ('[]'),
        CONSTRAINT "FK_farm_order_item_order" FOREIGN KEY ("orderId") REFERENCES "farm_order" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "farm_order_item"`);
    await queryRunner.query(`DROP TABLE "farm_order"`);
  }
}
