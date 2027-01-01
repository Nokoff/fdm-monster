import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { generate } from "selfsigned";
import { bambuIds, hostOf, idsFrom, moonrakerIds, privateSubnet, withHost } from "@/services/farm/printer-address";

// Made-up addresses and serial numbers only
describe("a printer's address and identity", () => {
  it("searches home and office networks only", () => {
    expect(privateSubnet("192.168.0.12")).toBe("192.168.0");
    expect(privateSubnet("172.20.1.4")).toBe("172.20.1");
    for (const other of ["8.8.8.8", "172.32.0.1", "127.0.0.1", "printer.local", ""]) {
      expect(privateSubnet(other)).toBeNull();
    }
  });

  it("changes only the host", () => {
    expect(withHost("http://192.168.0.12:7125", "192.168.0.99")).toBe("http://192.168.0.99:7125");
    expect(withHost("http://192.168.0.12/webcam/?action=stream", "192.168.0.99")).toBe(
      "http://192.168.0.99/webcam/?action=stream",
    );
    expect(hostOf("192.168.0.12")).toBe("192.168.0.12");
    expect(hostOf("http://")).toBeNull();
  });

  it("goes by real network cards and a real serial number", () => {
    const info = {
      network: {
        wlan0: { mac_address: "AA:BB:CC:00:00:01" },
        eth0: { mac_address: "00:00:00:00:00:00" },
        docker0: { mac_address: "02:42:00:00:00:01" },
      },
      cpu_info: { serial_number: "0000000000000000" },
    };
    expect(idsFrom(info)).toEqual(["mac:aa:bb:cc:00:00:01"]);
    expect(idsFrom({ cpu_info: { serial_number: "ABCDEF0123" } })).toEqual(["cpu:abcdef0123"]);
    expect(idsFrom(undefined)).toEqual([]);
  });

  it("asks a Klipper printer, without a key", async () => {
    const headers: object[] = [];
    const server = createServer((req, res) => {
      headers.push(req.headers);
      res.end(JSON.stringify({ result: { system_info: { network: { eth0: { mac_address: "aa:bb:cc:00:00:02" } } } } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await moonrakerIds(url, 1000)).toEqual(["mac:aa:bb:cc:00:00:02"]);
    expect(headers[0]).not.toHaveProperty("x-api-key");
    server.close();
    expect(await moonrakerIds(url, 300)).toEqual([]);
  });

  it("reads a Bambu printer's serial number from its certificate", async () => {
    const pems: any = await generate([{ name: "commonName", value: "01P00demo0001" }], { keySize: 2048 });
    let sent = 0;
    const server = tls.createServer({ key: pems.private, cert: pems.cert }, (s) => {
      s.on("error", () => {});
      s.on("data", (d) => (sent += d.length));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(await bambuIds("127.0.0.1", 2000, port)).toEqual(["bambu:01P00DEMO0001"]);
    expect(sent).toBe(0);
    await new Promise((r) => server.close(r));
    expect(await bambuIds("127.0.0.1", 500, port)).toEqual([]);
  });
});
