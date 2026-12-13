import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { lastPause, TangleResumer } from "@/services/farm/tangle-resume";
import type { MoonrakerTarget } from "@/services/farm/power-loss-resume";
import type TestAgent from "supertest/lib/agent";
import type { Test } from "supertest";

const target: MoonrakerTarget = { printerId: 3, name: "U1", printerURL: "http://u1.test:7125" };
const PAUSE_AT = 1_800_000_000; // console times are Unix seconds

// Console lines as a Snapmaker U1 logs a tangle alert on extruder[2] and the pause it causes
function tangleConsole(extruder = 2, gap = 0.2) {
  return [
    { message: "// Activating extruder extruder2", time: PAUSE_AT - 30, type: "response" },
    {
      message: `// [filament_entangle_detect] extruder[${extruder}] filament has tangled!`,
      time: PAUSE_AT - gap,
      type: "response",
    },
    { message: "// Pausing...", time: PAUSE_AT, type: "response" },
  ];
}

function fakeMoonraker(store: { message: string; time: number }[]) {
  const printer = { state: "paused", store };
  const posts: string[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    const path = url.replace(target.printerURL, "");
    if (init?.method === "POST") {
      posts.push(path);
      return new Response(JSON.stringify({ result: "ok" }));
    }
    if (path.startsWith("/printer/objects/query")) {
      return new Response(
        JSON.stringify({
          result: { status: { print_stats: { state: printer.state }, virtual_sdcard: { progress: 0.42 } } },
        }),
      );
    }
    if (path.startsWith("/server/gcode_store")) {
      return new Response(JSON.stringify({ result: { gcode_store: printer.store } }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { printer, posts, http };
}

describe("lastPause", () => {
  it("links a pause to the tangle alert just before it", () => {
    expect(lastPause(tangleConsole())).toMatchObject({
      time: PAUSE_AT,
      resumedAfter: false,
      extruder: 2,
      cause: "[filament_entangle_detect] extruder[2] filament has tangled!",
    });
  });

  it("links an alert several seconds before the pause, past a temperature line each second", () => {
    // Kitchen Counter, 2026-12-10: alert 5.36 s before the pause, with a temperature report each second between
    const store = [
      { message: "// [filament_entangle_detect] extruder[2] filament has tangled!", time: PAUSE_AT - 5.36 },
      ...Array.from({ length: 12 }, (_, i) => ({
        message: "B:65.0 /65.0 T2:219.8 /65.0",
        time: PAUSE_AT - 5 + i * 0.4,
      })),
      { message: "// Pausing...", time: PAUSE_AT },
    ];
    expect(lastPause(store)).toMatchObject({ extruder: 2, alert: { extruder: 2 } });
  });

  it("does not take an alert from before an earlier pause or resume", () => {
    const store = [
      ...tangleConsole(2, 10).slice(0, 2),
      { message: "// Resuming...", time: PAUSE_AT - 5 },
      { message: "// Pausing...", time: PAUSE_AT },
    ];
    expect(lastPause(store)).toMatchObject({ extruder: null, alert: null });
  });

  it("ignores an alert long before the pause, and notices a resume after it", () => {
    const late = lastPause(tangleConsole(2, 60));
    expect(late?.extruder).toBeNull();
    expect(late?.alert).toMatchObject({ extruder: 2, secondsBefore: 60 });
    expect(lastPause(tangleConsole(2, 300))?.alert).toBeNull();
    const resumed = [...tangleConsole(), { message: "// Resuming...", time: PAUSE_AT + 40 }];
    expect(lastPause(resumed)?.resumedAfter).toBe(true);
    expect(lastPause([{ message: "ok", time: 1 }])).toBeNull();
  });
});

describe("TangleResumer", () => {
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    clock = PAUSE_AT * 1000 + 5_000;
  });

  it("resumes a tangle pause on a chosen toolhead after the grace period, once", async () => {
    const { posts, http } = fakeMoonraker(tangleConsole());
    const resumer = new TangleResumer({ graceMs: 15_000 }, now, http);
    expect(await resumer.check(target, { tangle: [2] })).toBeNull(); // 5 s after the pause: wait
    clock += 11_000;
    const event = await resumer.check(target, { tangle: [2] });
    expect(event?.action).toBe("resume");
    expect(event?.message).toContain("extruder[2]");
    expect(event?.message).toContain("42.0%");
    expect(posts).toEqual(["/printer/print/resume"]);
    clock += 30_000;
    expect(await resumer.check(target, { tangle: [2] })).toBeNull(); // same pause: not again
    expect(posts).toHaveLength(1);
  });

  it("resumes a pause caused by the feeder wheel speed fault on a chosen toolhead", async () => {
    const store = [
      { message: "// extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!", time: PAUSE_AT - 2 },
      { message: "// Pausing...", time: PAUSE_AT },
    ];
    expect(lastPause(store)).toMatchObject({ extruder: 3, kind: "feeder", label: "feeder wheel speed alert" });
    const { posts, http } = fakeMoonraker(store);
    clock += 11_000;
    expect(await new TangleResumer({}, now, http).check(target, { feeder: [3] })).toMatchObject({ action: "resume" });
    expect(posts).toEqual(["/printer/print/resume"]);
    const notChosen = fakeMoonraker(store);
    expect((await new TangleResumer({}, now, notChosen.http).check(target, { feeder: [2] }))?.message).toBe(
      "Paused by a feeder wheel speed alert on T3, which is not chosen: left for you.",
    );
    expect(notChosen.posts).toEqual([]);
  });

  it("tries again when the printer could not carry out the resume", async () => {
    // Seen on a U1: the resume failed on the same fault, with no second "Pausing..."
    const fault = "!! extruder[2]: state: load_feeding, error: wheel_speed!raw msg:logic error!";
    const paused = [
      { message: fault, time: PAUSE_AT },
      { message: "// Pausing...", time: PAUSE_AT },
    ];
    const { printer, posts, http } = fakeMoonraker(paused);
    const resumer = new TangleResumer({ graceMs: 15_000 }, now, http);
    clock = (PAUSE_AT + 16) * 1000;
    expect((await resumer.check(target, { feeder: [2] }))?.action).toBe("resume");

    const failed = [
      ...paused,
      { message: "// Resuming...", time: PAUSE_AT + 47 },
      { message: "// !! Resumes error!", time: PAUSE_AT + 79 },
      { message: "// Success: Set action code IDLE", time: PAUSE_AT + 79 },
      { message: fault, time: PAUSE_AT + 79 },
    ];
    printer.store = failed;
    expect(lastPause(failed)).toMatchObject({
      time: PAUSE_AT + 79,
      resumedAfter: false,
      extruder: 2,
      cause: "extruder[2]: state: load_feeding, error: wheel_speed!raw msg:logic error!",
    });
    clock = (PAUSE_AT + 84) * 1000;
    expect(await resumer.check(target, { feeder: [2] })).toBeNull(); // the wait starts again
    clock = (PAUSE_AT + 95) * 1000;
    expect((await resumer.check(target, { feeder: [2] }))?.action).toBe("resume");
    expect(posts).toHaveLength(2);

    // A resume that fails for some other reason is left alone
    const other = fakeMoonraker([
      ...paused,
      { message: "// Resuming...", time: PAUSE_AT + 47 },
      { message: "// !! Resumes error!", time: PAUSE_AT + 79 },
    ]);
    expect((await new TangleResumer({}, now, other.http).check(target, { feeder: [2] }))?.action).toBe("left");
    expect(other.posts).toEqual([]);
  });

  it("keeps the tangle and feeder choices apart", async () => {
    const feederStore = [
      { message: "// extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!", time: PAUSE_AT - 2 },
      { message: "// Pausing...", time: PAUSE_AT },
    ];
    clock += 11_000;
    // The tangle choice does not cover a feeder fault on the same toolhead, and the other way round
    const feederOnTangle = fakeMoonraker(feederStore);
    expect(await new TangleResumer({}, now, feederOnTangle.http).check(target, { tangle: [3] })).toMatchObject({
      action: "left",
    });
    const tangleOnFeeder = fakeMoonraker(tangleConsole(3));
    expect(await new TangleResumer({}, now, tangleOnFeeder.http).check(target, { feeder: [3] })).toMatchObject({
      action: "left",
    });
    // Both on: each resumes its own
    const both = fakeMoonraker(feederStore);
    expect(await new TangleResumer({}, now, both.http).check(target, { tangle: [3], feeder: [3] })).toMatchObject({
      action: "resume",
    });
    expect([...feederOnTangle.posts, ...tangleOnFeeder.posts]).toEqual([]);
    expect(both.posts).toEqual(["/printer/print/resume"]);
  });

  it("leaves a tangle on a toolhead that was not chosen, and other pauses, alone, saying so once", async () => {
    const other = fakeMoonraker(tangleConsole(1));
    clock += 60_000;
    const otherResumer = new TangleResumer({}, now, other.http);
    expect(await otherResumer.check(target, { tangle: [2] })).toMatchObject({
      action: "left",
      message: "Paused by a tangle alert on T1, which is not chosen: left for you.",
    });
    expect(await otherResumer.check(target, { tangle: [2] })).toBeNull(); // same pause: not again
    const manual = fakeMoonraker([{ message: "// Pausing...", time: PAUSE_AT }]);
    expect((await new TangleResumer({}, now, manual.http).check(target, { tangle: [0, 1, 2, 3] }))?.message).toBe(
      "Paused, not by a tangle alert or feeder fault: left for you.",
    );
    const early = fakeMoonraker(tangleConsole(2, 45));
    expect((await new TangleResumer({}, now, early.http).check(target, { tangle: [2] }))?.message).toContain(
      "45 s after a tangle alert on T2",
    );
    const none = fakeMoonraker(tangleConsole());
    expect(await new TangleResumer({}, now, none.http).check(target, { tangle: [] })).toBeNull();
    expect([...other.posts, ...manual.posts, ...early.posts, ...none.posts]).toEqual([]);
  });

  it("does nothing while printing", async () => {
    const { printer, posts, http } = fakeMoonraker(tangleConsole());
    printer.state = "printing";
    clock += 60_000;
    expect(await new TangleResumer({}, now, http).check(target, { tangle: [2] })).toBeNull();
    expect(posts).toEqual([]);
  });

  it("gives up after too many resumes in an hour and leaves that pause for a person", async () => {
    const { printer, posts, http } = fakeMoonraker(tangleConsole());
    const resumer = new TangleResumer({ graceMs: 0, maxPerHour: 2 }, now, http);
    for (let i = 0; i < 2; i++) {
      const t = PAUSE_AT + i * 600;
      printer.store = [
        { message: "// [filament_entangle_detect] extruder[2] filament has tangled!", time: t - 0.2 },
        { message: "// Pausing...", time: t },
      ];
      clock = t * 1000 + 1000;
      expect((await resumer.check(target, { tangle: [2] }))?.action).toBe("resume");
    }
    const t = PAUSE_AT + 1200;
    printer.store = [
      { message: "// [filament_entangle_detect] extruder[2] filament has tangled!", time: t - 0.2 },
      { message: "// Pausing...", time: t },
    ];
    clock = t * 1000 + 1000;
    expect((await resumer.check(target, { tangle: [2] }))?.action).toBe("gave-up");
    clock += 3 * 3600_000; // the hour has long passed: still not this pause
    expect(await resumer.check(target, { tangle: [2] })).toBeNull();
    expect(posts).toHaveLength(2);
  });
});

describe("Live tangle auto-resume switch", () => {
  let request: TestAgent<Test>;
  const route = `${AppConstants.apiRoute}/farm/live/tangle-resume`;

  beforeAll(async () => {
    ({ request } = await setupTestApp(true));
  });

  it("is off by default, switches on and off, and stores toolheads per Moonraker printer", async () => {
    expect((await request.get(route).expect(200)).body).toMatchObject({ enabled: false, events: [] });
    expect((await request.put(route).send({ enabled: true }).expect(200)).body.enabled).toBe(true);

    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://u1-tangle.test:7125",
      printerType: 1,
      name: "Tangle U1",
      apiKey: "",
    });
    const id = created.body.id;
    const after = (
      await request
        .put(`${route}/printers/${id}`)
        .send({ extruders: [2, 2] })
        .expect(200)
    ).body;
    expect(after.printers.find((p: { printerId: number }) => p.printerId === id)).toEqual({
      printerId: id,
      name: "Tangle U1",
      extruders: [2],
    });
    const cleared = (await request.put(`${route}/printers/${id}`).send({ extruders: [] }).expect(200)).body;
    expect(cleared.printers.find((p: { printerId: number }) => p.printerId === id).extruders).toEqual([]);

    // The power-loss switch is a separate setting
    expect((await request.get(`${AppConstants.apiRoute}/farm/live/power-loss-resume`).expect(200)).body.enabled).toBe(
      false,
    );
    expect((await request.put(route).send({ enabled: false }).expect(200)).body.enabled).toBe(false);
  });

  it("stores how long each auto-resume waits", async () => {
    const live = `${AppConstants.apiRoute}/farm/live`;
    const delayOf = async (kind: string) => (await request.get(`${live}/${kind}`).expect(200)).body.delaySeconds;
    expect(await delayOf("power-loss-resume")).toBe(20);
    expect(await delayOf("tangle-resume")).toBe(15);

    expect((await request.put(route).send({ delaySeconds: 5 }).expect(200)).body).toMatchObject({
      enabled: false,
      delaySeconds: 5,
    });
    await request.put(`${live}/feeder-resume`).send({ delaySeconds: 0 }).expect(200);
    await request.put(`${live}/power-loss-resume`).send({ delaySeconds: 8 }).expect(200);
    expect(await delayOf("tangle-resume")).toBe(5);
    expect(await delayOf("feeder-resume")).toBe(0);
    expect(await delayOf("power-loss-resume")).toBe(8);

    await request.put(route).send({ delaySeconds: -1 }).expect(400);
    await request.put(route).send({ delaySeconds: 601 }).expect(400);
    await request.put(route).send({}).expect(400);
  });

  it("keeps the feeder switch and its toolheads apart from the tangle ones", async () => {
    const feeder = `${AppConstants.apiRoute}/farm/live/feeder-resume`;
    expect((await request.get(feeder).expect(200)).body).toMatchObject({ enabled: false });
    expect((await request.put(feeder).send({ enabled: true }).expect(200)).body.enabled).toBe(true);
    expect((await request.get(route).expect(200)).body.enabled).toBe(false);

    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://u1-feeder.test:7125",
      printerType: 1,
      name: "Feeder U1",
      apiKey: "",
    });
    const id = created.body.id;
    const status = (
      await request
        .put(`${feeder}/printers/${id}`)
        .send({ extruders: [3] })
        .expect(200)
    ).body;
    expect(status.printers.find((p: { printerId: number }) => p.printerId === id).extruders).toEqual([3]);
    const tangle = (await request.get(route).expect(200)).body;
    expect(tangle.printers.find((p: { printerId: number }) => p.printerId === id).extruders).toEqual([]);
    await request.put(feeder).send({ enabled: false }).expect(200);
  });

  it("rejects bad toolheads and unknown printers", async () => {
    await request
      .put(`${route}/printers/99999`)
      .send({ extruders: [2] })
      .expect(404);
    await request
      .put(`${route}/printers/1`)
      .send({ extruders: [-1] })
      .expect(400);
  });
});
