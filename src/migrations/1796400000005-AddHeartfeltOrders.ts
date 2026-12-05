import { MigrationInterface, QueryRunner } from "typeorm";

export class AddHeartfeltOrders1796400000005 implements MigrationInterface {
  name = "AddHeartfeltOrders1796400000005";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "heartfelt_order"
      (
        "id"              varchar PRIMARY KEY NOT NULL,
        "number"          varchar  NOT NULL,
        "version"         integer  NOT NULL,
        "status"          varchar  NOT NULL,
        "customerName"    varchar  NOT NULL,
        "paidAt"          varchar,
        "shipBy"          varchar,
        "priority"        varchar,
        "notes"           text,
        "remoteUpdatedAt" varchar,
        "payload"         json     NOT NULL DEFAULT ('{}'),
        "createdAt"       datetime NOT NULL DEFAULT (datetime('now')),
        "updatedAt"       datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "heartfelt_unit"
      (
        "ref"             varchar PRIMARY KEY NOT NULL,
        "orderId"         varchar  NOT NULL,
        "lineId"          varchar  NOT NULL,
        "sku"             varchar,
        "itemName"        varchar,
        "colourCount"     integer,
        "labelSeq"        integer,
        "fileBase"        varchar  NOT NULL,
        "stage"           varchar  NOT NULL,
        "personalisation" json,
        "removed"         boolean  NOT NULL DEFAULT (0),
        "printFile"       json,
        "fileStorageId"   varchar,
        "fileVersion"     integer,
        "fileError"       text,
        "filaments"       json     NOT NULL DEFAULT ('[]'),
        "printerModel"    varchar,
        "jobId"           integer,
        "printStatus"     varchar,
        "printerId"       integer,
        "printedFileName" varchar,
        "printedAt"       datetime,
        "createdAt"       datetime NOT NULL DEFAULT (datetime('now')),
        "updatedAt"       datetime NOT NULL DEFAULT (datetime('now')),
        CONSTRAINT "FK_heartfelt_unit_order" FOREIGN KEY ("orderId") REFERENCES "heartfelt_order" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_heartfelt_unit_order" ON "heartfelt_unit" ("orderId")`);
    await queryRunner.query(`
      CREATE TABLE "heartfelt_sync_state"
      (
        "id"            integer PRIMARY KEY NOT NULL,
        "cursor"        varchar,
        "lastPollAt"    datetime,
        "lastSuccessAt" datetime,
        "lastError"     text,
        "palette"       json NOT NULL DEFAULT ('[]'),
        "paletteAt"     datetime
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "heartfelt_sync_state"`);
    await queryRunner.query(`DROP INDEX "IDX_heartfelt_unit_order"`);
    await queryRunner.query(`DROP TABLE "heartfelt_unit"`);
    await queryRunner.query(`DROP TABLE "heartfelt_order"`);
  }
}
