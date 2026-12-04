/**
 * Bambu Lab A1/P1-series LAN camera protocol (TLS, port 6000).
 *
 * Reverse engineered by the community (ha-bambulab / pybambu, Bambuddy, bambu-farm):
 *  - client sends an 80 byte auth packet:
 *      u32le 0x40, u32le 0x3000, u32le 0, u32le 0, username[32] ("bblp"), access_code[32]
 *  - printer then streams frames: a 16 byte header (u32le payload size, then 12 reserved bytes)
 *    followed by a complete JPEG image.
 */
export const BAMBU_CAMERA_PORT = 6000;
export const BAMBU_CAMERA_USERNAME = "bblp";
const HEADER_SIZE = 16;
const MAX_FRAME_SIZE = 5 * 1024 * 1024;

export function buildBambuCameraAuthPacket(accessCode: string, username = BAMBU_CAMERA_USERNAME): Buffer {
  const buf = Buffer.alloc(80);
  buf.writeUInt32LE(0x40, 0);
  buf.writeUInt32LE(0x3000, 4);
  buf.write(username, 16, 32, "ascii");
  buf.write(accessCode, 48, 32, "ascii");
  return buf;
}

export function isCompleteJpeg(buf: Buffer): boolean {
  return (
    buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9
  );
}

export class BambuFrameProtocolError extends Error {}

/** Incremental parser: feed raw TLS chunks in, get complete JPEG frames out. */
export class BambuFrameParser {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: Buffer[] = [];
    while (this.pending.length >= HEADER_SIZE) {
      const size = this.pending.readUInt32LE(0);
      if (size === 0 || size > MAX_FRAME_SIZE) {
        this.reset();
        throw new BambuFrameProtocolError(`Invalid Bambu camera frame size ${size}`);
      }
      if (this.pending.length < HEADER_SIZE + size) {
        break;
      }
      const frame = Buffer.from(this.pending.subarray(HEADER_SIZE, HEADER_SIZE + size));
      this.pending = this.pending.subarray(HEADER_SIZE + size);
      if (!isCompleteJpeg(frame)) {
        this.reset();
        throw new BambuFrameProtocolError("Bambu camera payload is not a JPEG image");
      }
      frames.push(frame);
    }
    return frames;
  }

  reset() {
    this.pending = Buffer.alloc(0);
  }
}

/** Builds one wire frame, used by tests and the mock printer. */
export function encodeBambuFrame(jpeg: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32LE(jpeg.length, 0);
  return Buffer.concat([header, jpeg]);
}
