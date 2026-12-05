import { MigrationInterface, QueryRunner } from "typeorm";

export class AddNotificationChannel1796400000001 implements MigrationInterface {
  name = "AddNotificationChannel1796400000001";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "notification_channel"
      (
        "id"             integer PRIMARY KEY AUTOINCREMENT NOT NULL,
        "name"           varchar  NOT NULL,
        "type"           varchar  NOT NULL,
        "enabled"        boolean  NOT NULL DEFAULT (1),
        "config"         json     NOT NULL DEFAULT ('{}'),
        "events"         json     NOT NULL DEFAULT ('[]'),
        "attachSnapshot" boolean  NOT NULL DEFAULT (1),
        "createdAt"      datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "notification_channel"`);
  }
}
