export const CameraSourceType = {
  /** Browser loads streamURL directly (classic FDM Monster behaviour) */
  Url: "url",
  /** Bambu Lab A1/P1 LAN camera: JPEG frames over TLS on port 6000, proxied by the server */
  Bambu: "bambu",
  /** Snapmaker U1 stock firmware: monitor.jpg kept fresh with camera.start_monitor, proxied by the server */
  Snapmaker: "snapmaker",
} as const;

export type CameraSourceTypeValue = (typeof CameraSourceType)[keyof typeof CameraSourceType];

export const cameraSourceTypes: CameraSourceTypeValue[] = Object.values(CameraSourceType);

/** Sources that need a linked printer and are served through the server-side camera hub */
export function isProxiedSource(type: string | undefined | null): boolean {
  return type === CameraSourceType.Bambu || type === CameraSourceType.Snapmaker;
}
