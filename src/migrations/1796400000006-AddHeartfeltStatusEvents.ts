import { MigrationInterface, QueryRunner } from "typeorm";

export class AddHeartfeltStatusEvents1796400000006 implements MigrationInterface {
  name = "AddHeartfeltStatusEvents1796400000006";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "heartfelt_status_event"
      (
        "id"            varchar PRIMARY KEY NOT NULL,
        "unitRef"       varchar  NOT NULL,
        "orderId"       varchar  NOT NULL,
        "status"        varchar  NOT NULL,
        "fileVersion"   integer,
        "printer"       varchar,
        "fileName"      varchar,
        "seq"           integer  NOT NULL,
        "at"            varchar  NOT NULL,
        "state"         varchar  NOT NULL DEFAULT ('pending'),
        "attempts"      integer  NOT NULL DEFAULT (0),
        "nextAttemptAt" datetime,
        "lastError"     text,
        "result"        json,
        "sentAt"        datetime,
        "createdAt"     datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_heartfelt_status_event_state" ON "heartfelt_status_event" ("state", "seq")`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_heartfelt_status_event_unit" ON "heartfelt_status_event" ("unitRef")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_heartfelt_status_event_unit"`);
    await queryRunner.query(`DROP INDEX "IDX_heartfelt_status_event_state"`);
    await queryRunner.query(`DROP TABLE "heartfelt_status_event"`);
  }
}
