import { BaseService } from "@/services/orm/base.service";
import { CameraStream } from "@/entities";
import { CameraStreamDto, CreateCameraStreamDto } from "@/services/interfaces/camera-stream.dto";
import type { ICameraStreamService } from "@/services/interfaces/camera-stream.service.interface";
import { BadRequestException } from "@/exceptions/runtime.exceptions";
import { CameraSourceType, cameraSourceTypes, isProxiedSource } from "@/services/camera/camera-source.constants";

export class CameraStreamService
  extends BaseService(CameraStream, CameraStreamDto, CreateCameraStreamDto)
  implements ICameraStreamService
{
  toDto(entity: CameraStream): CameraStreamDto {
    // Maps it to original format
    return {
      id: entity.id,
      streamURL: entity.streamURL,
      name: entity.name,
      printerId: entity.printerId,
      aspectRatio: entity.aspectRatio,
      rotationClockwise: entity.rotationClockwise,
      flipHorizontal: entity.flipHorizontal,
      flipVertical: entity.flipVertical,
      sourceType: entity.sourceType ?? CameraSourceType.Url,
    };
  }

  async create(dto: CreateCameraStreamDto) {
    return super.create(this.normalize(dto));
  }

  async update(id: number, dto: CreateCameraStreamDto) {
    const existing = await this.get(id);
    return super.update(id, this.normalize({ sourceType: existing.sourceType, ...dto }));
  }

  /** Validates the farm-fork source fields; printer-native sources need a printer and no URL. */
  private normalize<T extends CreateCameraStreamDto>(dto: T): T {
    const sourceType = dto.sourceType ?? CameraSourceType.Url;
    if (!cameraSourceTypes.includes(sourceType as any)) {
      throw new BadRequestException(`Unknown camera sourceType '${sourceType}'`);
    }
    if (isProxiedSource(sourceType)) {
      if (dto.printerId === undefined || dto.printerId === null) {
        throw new BadRequestException(`Camera source '${sourceType}' requires a linked printer`);
      }
      return { ...dto, sourceType, streamURL: dto.streamURL ?? "" };
    }
    if (!dto.streamURL?.length) {
      throw new BadRequestException("streamURL is required for url camera sources");
    }
    return { ...dto, sourceType };
  }
}
