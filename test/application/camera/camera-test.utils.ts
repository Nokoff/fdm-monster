import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { generate } from "selfsigned";
import { encodeBambuFrame } from "@/services/camera/bambu-camera.protocol";

export function fakeJpeg(marker: number, size = 2000): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, marker), Buffer.from([0xff, 0xd9])]);
}

export interface MockBambuCamera {
  port: number;
  authPackets: Buffer[];
  connections: number;
  close(): Promise<void>;
}

/** TLS server that speaks the Bambu A1/P1 camera protocol, splitting frames across writes. */
export async function startMockBambuCamera(accessCode = "12345678", intervalMs = 50): Promise<MockBambuCamera> {
  const pems: any = await generate([{ name: "commonName", value: "mock-bambu" }], { keySize: 2048, days: 1 });
  const sockets = new Set<tls.TLSSocket>();
  const state = { authPackets: [] as Buffer[], connections: 0 };
  const server = tls.createServer({ key: pems.private, cert: pems.cert }, (socket) => {
    sockets.add(socket);
    state.connections++;
    socket.on("error", () => {});
    socket.once("data", (auth: Buffer) => {
      state.authPackets.push(auth);
      const code = auth.subarray(48, 80).toString("ascii").replace(/\0+$/, "");
      if (code !== accessCode) return socket.end();
      let n = 0;
      const timer = setInterval(() => {
        const wire = encodeBambuFrame(fakeJpeg(n++ % 255));
        socket.write(wire.subarray(0, 700));
        setTimeout(() => !socket.destroyed && socket.write(wire.subarray(700)), 5);
      }, intervalMs);
      socket.on("close", () => clearInterval(timer));
    });
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    get authPackets() {
      return state.authPackets;
    },
    get connections() {
      return state.connections;
    },
    close: () =>
      new Promise<void>((r) => {
        sockets.forEach((s) => s.destroy());
        server.close(() => r());
      }),
  };
}
