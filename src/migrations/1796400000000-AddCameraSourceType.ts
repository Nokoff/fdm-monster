import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Farm fork: camera streams can be backed by a printer-native source (Bambu LAN camera, Snapmaker U1
 * monitor snapshots) instead of only a plain MJPEG URL. Existing rows keep behaving as "url".
 */
export class AddCameraSourceType1796400000000 implements MigrationInterface {
  name = "AddCameraSourceType1796400000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "camera_stream" ADD COLUMN "sourceType" varchar NOT NULL DEFAULT ('url')`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "camera_stream" DROP COLUMN "sourceType"`);
  }
}
