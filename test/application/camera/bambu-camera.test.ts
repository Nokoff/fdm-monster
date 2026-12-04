import {
  BambuFrameParser,
  BambuFrameProtocolError,
  buildBambuCameraAuthPacket,
  encodeBambuFrame,
} from "@/services/camera/bambu-camera.protocol";
import { BambuCameraSource } from "@/services/camera/bambu-camera.source";
import { Backoff } from "@/services/camera/frame-source.interface";
import { fakeJpeg, startMockBambuCamera } from "./camera-test.utils";

describe("Bambu camera protocol", () => {
  it("builds the 80 byte auth packet", () => {
    const packet = buildBambuCameraAuthPacket("12345678");
    expect(packet.length).toBe(80);
    expect(packet.readUInt32LE(0)).toBe(0x40);
    expect(packet.readUInt32LE(4)).toBe(0x3000);
    expect(packet.readUInt32LE(8)).toBe(0);
    expect(packet.subarray(16, 20).toString()).toBe("bblp");
    expect(packet[20]).toBe(0);
    expect(packet.subarray(48, 56).toString()).toBe("12345678");
  });

  it("parses frames split across arbitrary chunk boundaries", () => {
    const parser = new BambuFrameParser();
    const wire = Buffer.concat([encodeBambuFrame(fakeJpeg(1, 100)), encodeBambuFrame(fakeJpeg(2, 300))]);
    const frames: Buffer[] = [];
    for (let i = 0; i < wire.length; i += 7) frames.push(...parser.push(wire.subarray(i, i + 7)));
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual(fakeJpeg(1, 100));
    expect(frames[1]).toEqual(fakeJpeg(2, 300));
  });

  it("returns multiple frames from one chunk and keeps the remainder", () => {
    const parser = new BambuFrameParser();
    const third = encodeBambuFrame(fakeJpeg(3, 50));
    const wire = Buffer.concat([
      encodeBambuFrame(fakeJpeg(1, 10)),
      encodeBambuFrame(fakeJpeg(2, 10)),
      third.subarray(0, 20),
    ]);
    expect(parser.push(wire)).toHaveLength(2);
    expect(parser.push(third.subarray(20))).toEqual([fakeJpeg(3, 50)]);
  });

  it("rejects garbage headers and non-JPEG payloads", () => {
    const header = Buffer.alloc(16);
    header.writeUInt32LE(0xffffffff, 0);
    expect(() => new BambuFrameParser().push(header)).toThrow(BambuFrameProtocolError);
    expect(() => new BambuFrameParser().push(encodeBambuFrame(Buffer.alloc(32, 1)))).toThrow(BambuFrameProtocolError);
  });

  it("extracts the host from printer URLs", () => {
    expect(BambuCameraSource.hostFromPrinterURL("http://192.168.1.50")).toBe("192.168.1.50");
    expect(BambuCameraSource.hostFromPrinterURL(" https://p1s.local:8883/x ")).toBe("p1s.local");
    expect(BambuCameraSource.hostFromPrinterURL("10.0.0.2")).toBe("10.0.0.2");
  });
});

describe(BambuCameraSource.name, () => {
  it("authenticates against a mock printer and receives frames", async () => {
    const mock = await startMockBambuCamera("12345678");
    const source = new BambuCameraSource({ host: "127.0.0.1", port: mock.port, accessCode: "12345678" });
    try {
      const frames: Buffer[] = [];
      await new Promise<void>((resolve) =>
        source.start({
          onFrame: (f) => {
            frames.push(f);
            if (frames.length === 3) resolve();
          },
        }),
      );
      expect(mock.authPackets[0].subarray(16, 20).toString()).toBe("bblp");
      expect(source.status()).toMatchObject({ connected: true, framesReceived: 3 });
    } finally {
      source.stop();
      await mock.close();
    }
  });

  it("reports an error and retries when the access code is wrong", async () => {
    const mock = await startMockBambuCamera("12345678");
    const source = new BambuCameraSource({
      host: "127.0.0.1",
      port: mock.port,
      accessCode: "wrong!!!",
      backoff: new Backoff(20, 40),
    });
    try {
      source.start({ onFrame: () => {} });
      await vi.waitFor(() => expect(mock.connections).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      expect(source.status().connected).toBe(false);
      expect(source.status().framesReceived).toBe(0);
    } finally {
      source.stop();
      await mock.close();
    }
  });
});
