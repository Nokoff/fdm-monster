import EventEmitter2 from "eventemitter2";
import {
  BAMBU_UNVERIFIED_COMMAND_CODE,
  BambuMqttAdapter,
  bambuCommandRefusal,
} from "@/services/bambu/bambu-mqtt.adapter";
import { FailedDependencyException } from "@/exceptions/failed-dependency.exception";

const serial = "01P00TEST000000";
const reportTopic = `device/${serial}/report`;

function makeAdapter() {
  const quiet = { log() {}, warn() {}, debug() {}, error() {} };
  const adapter = new BambuMqttAdapter({} as any, (() => quiet) as any, new EventEmitter2());
  const sent: any[] = [];
  const client = {
    connected: true,
    publish(_topic: string, message: string, _opts: unknown, cb: (err?: Error) => void) {
      sent.push(JSON.parse(message));
      cb();
    },
  };
  Object.assign(adapter as any, { mqttClient: client, serial });
  adapter.replyTimeoutMs = 50;
  const report = (print: Record<string, any>) =>
    (adapter as any).handleMessage(reportTopic, Buffer.from(JSON.stringify({ print })));
  return { adapter, sent, report };
}

/** Lets the publish callback run so the command is on the wire before the test replies */
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Bambu control commands", () => {
  it("sends stop with a string sequence id and an empty param", async () => {
    const { adapter, sent, report } = makeAdapter();
    const stop = adapter.stopPrint();
    await tick();

    expect(sent[0].print).toEqual({ command: "stop", param: "", sequence_id: expect.any(String) });
    report({ command: "stop", sequence_id: sent[0].print.sequence_id, result: "success", reason: "success" });
    await expect(stop).resolves.toBeUndefined();
  });

  it("fails with the Developer Mode hint when the printer refuses an unverified command", async () => {
    const { adapter, sent, report } = makeAdapter();
    const stop = adapter.stopPrint();
    await tick();

    report({
      command: "stop",
      sequence_id: sent[0].print.sequence_id,
      result: "failed",
      reason: "mqtt message verify failed",
      err_code: BAMBU_UNVERIFIED_COMMAND_CODE,
    });
    await expect(stop).rejects.toBeInstanceOf(FailedDependencyException);
    await expect(stop).rejects.toThrow(/Developer Mode/);
  });

  it("ignores status pushes and replies to other commands while waiting", async () => {
    const { adapter, sent, report } = makeAdapter();
    adapter.replyTimeoutMs = 200;
    const pause = adapter.pausePrint();
    await tick();
    const seq = sent[0].print.sequence_id;

    report({ command: "push_status", sequence_id: seq, gcode_state: "RUNNING" });
    report({ command: "stop", sequence_id: seq, result: "failed" });
    report({ command: "pause", sequence_id: seq, result: "success" });
    await expect(pause).resolves.toBeUndefined();
  });

  it("fails a stop the printer never answers while it is still printing", async () => {
    const { adapter, report } = makeAdapter();
    report({ command: "push_status", gcode_state: "RUNNING" });

    await expect(adapter.stopPrint()).rejects.toThrow(/still printing/);
  });

  it("accepts a stop the printer never answers once the job has ended", async () => {
    const { adapter, report } = makeAdapter();
    report({ command: "push_status", gcode_state: "FAILED" });

    await expect(adapter.stopPrint()).resolves.toBeUndefined();
  });

  it("reads refusals that carry only a reason or a code", () => {
    expect(bambuCommandRefusal("stop", { result: "success" })).toBeNull();
    expect(bambuCommandRefusal("pause", { result: "fail", reason: "busy" })).toBe(
      "The printer refused to pause (busy).",
    );
    expect(bambuCommandRefusal("resume", { err_code: 1234 })).toBe("The printer refused to resume (code 1234).");
  });
});
