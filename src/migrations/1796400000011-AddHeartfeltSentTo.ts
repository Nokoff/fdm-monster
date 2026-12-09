import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: the printer a unit was sent to from the slicer (dragged onto a printer card on Live). */
export class AddHeartfeltSentTo1796400000011 implements MigrationInterface {
  name = "AddHeartfeltSentTo1796400000011";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "sentToPrinterId" integer`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "sentToAt" datetime`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "sentToAt"`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "sentToPrinterId"`);
  }
}
