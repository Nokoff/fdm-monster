import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { PowerLossResumer, type MoonrakerTarget } from "@/services/farm/power-loss-resume";
import type TestAgent from "supertest/lib/agent";
import type { Test } from "supertest";

// Shape of a real Snapmaker U1's /printer/info after a power cut while the host board stayed up
const POWER_LOSS_MESSAGE =
  '{"coded": "0003-0522-0000-0017", "msg":"mcu: Power loss triggered", "oneshot": 0}\n' +
  'Once the underlying issue is corrected, use the\n"FIRMWARE_RESTART" command to reset the firmware...\nPrinter is shutdown\n';

const target: MoonrakerTarget = { printerId: 7, name: "U1", printerURL: "http://u1.test:7125/" };

/** A fake Moonraker: the test sets its state, and every request is recorded. */
function fakeMoonraker() {
  const printer = {
    state: "shutdown",
    message: POWER_LOSS_MESSAGE,
    plEnvValid: false,
    printState: "paused",
    filename: "0001 - 1. Sample Studio_PLA_2h.gcode",
  };
  const posts: string[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    const path = url.replace("http://u1.test:7125", "");
    if (init?.method === "POST") {
      posts.push(decodeURIComponent(path));
      return new Response(JSON.stringify({ result: "ok" }));
    }
    if (path.startsWith("/printer/info")) {
      return new Response(JSON.stringify({ result: { state: printer.state, state_message: printer.message } }));
    }
    if (path.startsWith("/printer/objects/query")) {
      return new Response(
        JSON.stringify({
          result: {
            status: {
              virtual_sdcard: { pl_env_valid: printer.plEnvValid },
              print_stats: { state: printer.printState, filename: printer.filename },
            },
          },
        }),
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { printer, posts, http };
}

describe("PowerLossResumer", () => {
  let clock: number;
  const now = () => clock;
  const advance = (ms: number) => (clock += ms);

  beforeEach(() => {
    clock = 1_000_000;
  });

  it("restarts Klipper after a power cut, then restores the saved print once", async () => {
    const { printer, posts, http } = fakeMoonraker();
    const resumer = new PowerLossResumer({ graceMs: 20_000 }, now, http);

    // Grace period: a person gets a chance first
    expect(await resumer.check(target)).toBeNull();
    advance(10_000);
    expect(await resumer.check(target)).toBeNull();
    advance(11_000);
    const restart = await resumer.check(target);
    expect(restart?.action).toBe("restart");
    expect(restart?.message).toContain("mcu: Power loss triggered");
    expect(posts).toEqual(["/printer/firmware_restart"]);

    // Klipper comes back with the firmware's power-loss save waiting, print_stats back in standby
    printer.state = "ready";
    printer.message = "Printer is ready";
    printer.plEnvValid = true;
    printer.printState = "standby";
    advance(5_000);
    expect(await resumer.check(target)).toBeNull();
    advance(21_000);
    const restore = await resumer.check(target);
    expect(restore?.action).toBe("restore");
    expect(restore?.message).toContain("Sample Studio");
    expect(posts[1]).toBe("/printer/gcode/script?script=SDCARD_PRINT_PL_RESTORE");

    // The restore takes a minute to get printing; it must not be sent twice meanwhile
    advance(30_000);
    expect(await resumer.check(target)).toBeNull();
    printer.plEnvValid = false;
    printer.printState = "printing";
    advance(30_000);
    expect(await resumer.check(target)).toBeNull();
    expect(posts).toHaveLength(2);
  });

  it("leaves any other shutdown alone", async () => {
    const { printer, posts, http } = fakeMoonraker();
    printer.message = "MCU 'mcu' shutdown: Timer too close\nPrinter is shutdown";
    const resumer = new PowerLossResumer({ graceMs: 0 }, now, http);
    advance(60_000);
    expect(await resumer.check(target)).toBeNull();
    expect(posts).toEqual([]);
  });

  it("gives up after the restart limit when the printer stays down", async () => {
    const { printer, posts, http } = fakeMoonraker();
    const resumer = new PowerLossResumer({ graceMs: 0, restartCooldownMs: 60_000, maxRestarts: 2 }, now, http);

    expect((await resumer.check(target))?.action).toBe("restart");
    // After our restart the MCU still has no power: Klipper reports an error without "power loss" in it
    printer.state = "error";
    printer.message = "mcu 'mcu': Unable to connect";
    advance(30_000);
    expect(await resumer.check(target)).toBeNull(); // cooldown
    advance(31_000);
    expect((await resumer.check(target))?.action).toBe("restart");
    advance(61_000);
    expect((await resumer.check(target))?.action).toBe("gave-up");
    advance(61_000);
    expect(await resumer.check(target)).toBeNull();
    expect(posts).toEqual(["/printer/firmware_restart", "/printer/firmware_restart"]);
  });

  it("restores after a full reboot, when Klipper comes up ready with a save waiting", async () => {
    const { printer, posts, http } = fakeMoonraker();
    printer.state = "ready";
    printer.plEnvValid = true;
    printer.printState = "standby";
    const resumer = new PowerLossResumer({ graceMs: 20_000 }, now, http);
    expect(await resumer.check(target)).toBeNull();
    advance(20_000);
    expect((await resumer.check(target))?.action).toBe("restore");
    expect(posts).toEqual(["/printer/gcode/script?script=SDCARD_PRINT_PL_RESTORE"]);
  });

  it("does nothing on a printer that is ready with no power-loss save", async () => {
    const { printer, posts, http } = fakeMoonraker();
    printer.state = "ready";
    printer.printState = "paused"; // e.g. paused for a runout: not ours to resume
    const resumer = new PowerLossResumer({ graceMs: 0 }, now, http);
    advance(60_000);
    expect(await resumer.check(target)).toBeNull();
    expect(posts).toEqual([]);
  });
});

describe("Live power-loss auto-resume switch", () => {
  let request: TestAgent<Test>;
  const route = `${AppConstants.apiRoute}/farm/live/power-loss-resume`;

  beforeAll(async () => {
    ({ request } = await setupTestApp(true));
  });

  it("is off by default and can be switched on and off", async () => {
    expect((await request.get(route).expect(200)).body).toEqual({ enabled: false, delaySeconds: 20, events: [] });
    expect((await request.put(route).send({ enabled: true }).expect(200)).body.enabled).toBe(true);
    expect((await request.get(route).expect(200)).body.enabled).toBe(true);
    expect((await request.put(route).send({ enabled: false }).expect(200)).body.enabled).toBe(false);
  });

  it("rejects a missing value", async () => {
    await request.put(route).send({}).expect(400);
  });
});
