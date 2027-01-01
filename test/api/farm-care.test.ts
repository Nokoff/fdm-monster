import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error The package has no types
import Database from "better-sqlite3";
import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { CameraStream } from "@/entities";
import { Printer } from "@/entities/printer.entity";
import type { DatabaseBackupService } from "@/services/farm/database-backup.service";
import type { FarmAlertService } from "@/services/farm/farm-alert.service";
import type { LiveStatusService } from "@/services/farm/live-status.service";
import { bambuId } from "@/services/farm/printer-address";
import type { PrinterAddressService } from "@/services/farm/printer-address.service";
import { BambuType, MoonrakerType } from "@/services/printer-api.interface";
import type { IPrinterService } from "@/services/interfaces/printer.service.interface";
import type { SettingsStore } from "@/state/settings.store";
import type { TypeormService } from "@/services/typeorm/typeorm.service";

// Made-up printers, addresses and serial numbers only
describe("looking after the farm's setup", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  const resolve = <T>(token: string) => app.container.resolve<T>(token);
  beforeAll(async () => void (app = await setupTestApp(true)));
  afterEach(() => vi.restoreAllMocks());

  describe("nightly database copy", () => {
    const at = (day: number, h: number) => new Date(2026, 0, day, h).getTime();
    let backup: DatabaseBackupService;
    let folder: string;
    beforeEach(async () => {
      backup = resolve(DITokens.databaseBackupService);
      folder = await mkdtemp(join(tmpdir(), "farm-backup-"));
      Object.assign(backup, { folder, enabled: true, keep: 3 });
    });
    afterEach(() => rm(folder, { recursive: true, force: true }));

    it("makes one usable copy a night and keeps the last ones, and nobody else's files", async () => {
      await writeFile(join(folder, "mine.sqlite"), "");
      await backup.runIfDue(at(1, 1));
      expect(await readdir(folder)).toEqual(["mine.sqlite"]);
      for (const day of [1, 2, 3, 4]) {
        await backup.runIfDue(at(day, 2));
        await backup.runIfDue(at(day, 12));
      }
      expect((await readdir(folder)).sort()).toEqual([
        "farm-2026-01-02.sqlite",
        "farm-2026-01-03.sqlite",
        "farm-2026-01-04.sqlite",
        "mine.sqlite",
      ]);
      const copy = new Database(join(folder, "farm-2026-01-04.sqlite"), { readonly: true });
      expect(copy.prepare(`select count(*) as n from "migrations"`).get()).toMatchObject({ n: expect.any(Number) });
      expect(copy.prepare(`select name from sqlite_master where name = 'printer_address_change'`).all()).toHaveLength(
        1,
      );
      copy.close();

      const res = await app.request.get(`${AppConstants.apiRoute}/farm/backups`).expect(200);
      expect(res.body).toMatchObject({ keep: 3, error: null, backups: [{ name: "farm-2026-01-04.sqlite" }, {}, {}] });
    });

    it("warns when a copy fails, and tries again later", async () => {
      await writeFile(join(folder, "file"), "");
      backup.folder = join(folder, "file");
      await backup.runIfDue(at(5, 2));
      expect(backup.failing()).toMatchObject({ since: at(5, 2) });
      const alerts = resolve<FarmAlertService>(DITokens.farmAlertService);
      expect(await alerts.listOpen()).toContainEqual(expect.objectContaining({ id: "farm:backup-failed" }));
      expect(alerts.silentFailures().map((a) => a.id)).toContain("farm:backup-failed");

      backup.folder = folder;
      await backup.runIfDue(at(5, 2) + 60_000);
      expect(backup.failing()).not.toBeNull();
      await backup.runIfDue(at(5, 3));
      expect(backup.failing()).toBeNull();
      expect((await alerts.listOpen()).map((a) => a.id)).not.toContain("farm:backup-failed");
    });
  });

  describe("printers that change address", () => {
    const MINUTE = 60_000;
    let address: PrinterAddressService;
    let printers: IPrinterService;
    let source: Repository<Printer>["manager"];
    let now: number;
    /** Who answers where */
    let network: Record<string, string[]>;
    let online: Set<number>;
    const host = (url: string) => new URL(url).hostname;
    const add = (name: string, ip: string, printerType: number, username = "") =>
      source.save(Printer, {
        name,
        printerURL: `http://${ip}`,
        printerType,
        username,
        password: username && "12345678",
        enabled: true,
        dateAdded: 0,
      });
    const url = async (p: Printer) => (await printers.get(p.id)).printerURL;
    const check = async (after = 0) => address.check((now += after));

    beforeEach(async () => {
      source = resolve<TypeormService>(DITokens.typeormService).getDataSource().manager;
      await source.clear(CameraStream);
      await source.createQueryBuilder().delete().from(Printer).execute();
      await resolve<SettingsStore>(DITokens.settingsStore).setExperimentalBambuSupport(true);
      printers = resolve(DITokens.printerService);
      address = resolve(DITokens.printerAddressService);
      (address as any).lost.clear();
      (address as any).checkedAt.clear();
      now = 1_000_000_000;
      network = {};
      online = new Set();
      address.readMoonraker = vi.fn(async (u: string) => network[host(u)]?.filter((id) => id.startsWith("mac:")) ?? []);
      address.readBambu = vi.fn(async (h: string) => network[h]?.filter((id) => id.startsWith("bambu:")) ?? []);
      vi.spyOn(resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockImplementation(
        async () =>
          (await printers.list()).map((p) => ({ printerId: p.id, name: p.name, online: online.has(p.id) })) as never,
      );
    });

    it("follows a Klipper printer to its new address, with its camera", async () => {
      const p = await add("P1", "192.168.0.10:7125", MoonrakerType);
      const camera = { name: "c", printerId: p.id, streamURL: "http://192.168.0.10/webcam", sourceType: "url" };
      await source.save(CameraStream, camera);
      online.add(p.id);
      network["192.168.0.10"] = ["mac:1"];
      await check();

      online.clear();
      network = { "192.168.0.10": ["mac:9"], "192.168.0.63": ["mac:1"] };
      await check(MINUTE);
      await check(MINUTE);
      expect(await url(p)).toBe("http://192.168.0.10:7125");
      await check(MINUTE);
      expect(await url(p)).toBe("http://192.168.0.63:7125");
      expect((await source.find(CameraStream))[0].streamURL).toBe("http://192.168.0.63/webcam");
      expect(await address.changesSince(now - MINUTE)).toMatchObject([
        { printerName: "P1", fromHost: "192.168.0.10", toHost: "192.168.0.63" },
      ]);
      expect(await address.changesSince(now)).toEqual([]);
    });

    it("follows a Bambu printer by its serial number, and searches ever less often", async () => {
      const p = await add("P2", "192.168.0.20", BambuType, "01p00demo");
      await check();
      await check(2 * MINUTE);
      expect(address.readBambu).toHaveBeenCalledTimes(254);
      await check(MINUTE);
      expect(address.readBambu).toHaveBeenCalledTimes(254);
      await check(10 * MINUTE);
      await check(20 * MINUTE);
      expect(address.readBambu).toHaveBeenCalledTimes(2 * 254);
      network["192.168.0.77"] = [bambuId("01P00DEMO")];
      await check(10 * MINUTE);
      expect(await url(p)).toBe("http://192.168.0.77");
      expect(address.readMoonraker).not.toHaveBeenCalled();
    });

    it("puts two printers right that swapped addresses", async () => {
      const a = await add("P3", "192.168.0.30", MoonrakerType);
      const b = await add("P4", "192.168.0.31", MoonrakerType);
      online.add(a.id).add(b.id);
      network = { "192.168.0.30": ["mac:a"], "192.168.0.31": ["mac:b"] };
      await check();
      network = { "192.168.0.30": ["mac:b"], "192.168.0.31": ["mac:a"] };
      await check(11 * MINUTE);
      await check(3 * MINUTE);
      expect([await url(a), await url(b)]).toEqual(["http://192.168.0.31", "http://192.168.0.30"]);
      await check(11 * MINUTE);
      await check(3 * MINUTE);
      expect([await url(a), await url(b)]).toEqual(["http://192.168.0.31", "http://192.168.0.30"]);
    });

    it("leaves alone what it cannot be sure of", async () => {
      const same = [await add("P5", "192.168.0.50", MoonrakerType), await add("P6", "192.168.0.51", MoonrakerType)];
      const off = await add("P7", "10.0.0.5", MoonrakerType);
      const outside = await add("P8", "203.0.113.5", BambuType, "01pdemo8");
      for (const p of same) online.add(p.id);
      network = { "192.168.0.50": ["mac:x"], "192.168.0.51": ["mac:x"] };
      await check();
      online.clear();
      network = { "192.168.0.60": ["mac:x"], "10.0.0.9": [bambuId("01pdemo8")] };
      await check(MINUTE);
      await check(5 * MINUTE);
      // Two with the same identity, one never seen, one that is not on this network
      expect(await Promise.all([...same, off, outside].map(url))).toEqual(
        [...same, off, outside].map((p) => p.printerURL),
      );
      expect(address.readBambu).not.toHaveBeenCalled();
    });

    it("believes an address that a person typed in", async () => {
      const p = await add("P9", "192.168.0.90", MoonrakerType);
      online.add(p.id);
      network = { "192.168.0.90": ["mac:p"], "192.168.0.91": ["mac:q"] };
      await check();
      await printers.update(p.id, { printerURL: "http://192.168.0.91" });
      await check(MINUTE);
      await check(MINUTE);
      await check(30 * MINUTE);
      expect(await url(p)).toBe("http://192.168.0.91");
    });
  });
});
