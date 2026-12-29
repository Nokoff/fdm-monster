import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: orders the forecast expected to miss their ship-by date, and when someone was told. */
export class AddHeartfeltOrderRisk1796400000015 implements MigrationInterface {
  name = "AddHeartfeltOrderRisk1796400000015";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "heartfelt_order_risk" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "orderId" varchar NOT NULL, "orderNumber" varchar NOT NULL, "shipBy" varchar NOT NULL, "cause" varchar NOT NULL, "expectedAt" varchar, "detectedAt" datetime NOT NULL, "notifiedAt" datetime, "clearedAt" datetime, CONSTRAINT "UQ_heartfelt_order_risk_order_ship_by" UNIQUE ("orderId", "shipBy"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "heartfelt_order_risk"`);
  }
}
