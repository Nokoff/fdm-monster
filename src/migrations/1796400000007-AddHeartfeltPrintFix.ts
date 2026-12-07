import { MigrationInterface, QueryRunner } from "typeorm";

/** Farm fork: print fixes and early prints (website stage print_fix, admin "Print early"). */
export class AddHeartfeltPrintFix1796400000007 implements MigrationInterface {
  name = "AddHeartfeltPrintFix1796400000007";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "fileSha256" varchar`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "printStartStage" varchar`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" ADD COLUMN "earlyPrint" json`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "earlyPrint"`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "printStartStage"`);
    await queryRunner.query(`ALTER TABLE "heartfelt_unit" DROP COLUMN "fileSha256"`);
  }
}
