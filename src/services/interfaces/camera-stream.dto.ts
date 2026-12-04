export class CameraStreamDto {
  id: number;
  name?: string;
  streamURL: string;
  printerId: number | null;
  aspectRatio: string;
  rotationClockwise: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
  sourceType: string;
}

export class CreateCameraStreamDto {
  streamURL: string;
  name: string;
  printerId?: number;
  sourceType?: string;
}

export class UpdateCameraStreamDto {
  streamURL: string;
  name: string;
  printerId: number;
  sourceType?: string;
}
