import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmAiQuestion } from "@/entities/farm-ai-question.entity";
import type { FarmAiService } from "@/services/farm-ai/farm-ai.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";

// Claude is played by a fake connection: these tests never reach the internet
const reply = (content: object[], stop_reason = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 10 },
});
const text = (t: string) => ({ type: "text", text: t });

describe("farm AI", () => {
  const url = `${AppConstants.apiRoute}/farm-ai`;
  let request: Awaited<ReturnType<typeof setupTestApp>>["request"];
  let rows: Repository<FarmAiQuestion>;
  let service: FarmAiService;
  const claude = vi.fn();
  const sent = (call: number) => JSON.parse(claude.mock.calls[call][1].body);
  const answers = (status: number, body: object) =>
    claude.mockImplementationOnce(
      async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    );
  const ask = async (question = "What first?", history?: object[]) =>
    (await request.post(`${url}/ask`).send({ question, history }).expect(200)).body;

  beforeAll(async () => {
    const app = await setupTestApp(true);
    request = app.request;
    service = app.container.resolve(DITokens.farmAiService);
    service.fetch = claude as unknown as typeof fetch;
    rows = app.container.resolve<TypeormService>(DITokens.typeormService).getDataSource().getRepository(FarmAiQuestion);
  });
  beforeEach(async () => {
    claude.mockReset();
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("FARM_AI_DAILY_LIMIT", "3");
    await rows.clear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers from the farm's state and what it looks up, and keeps the question", async () => {
    answers(200, reply([{ type: "tool_use", id: "t1", name: "print_history", input: { days: 7 } }], "tool_use"));
    answers(200, reply([text("Clear P1.")]));
    expect(await ask("What first?", [{ question: "Hi", answer: "Hello" }])).toEqual({ answer: "Clear P1.", left: 2 });

    expect(claude).toHaveBeenCalledTimes(2);
    const first = sent(0);
    expect(first).toMatchObject({ model: "claude-opus-5-6", fallbacks: "default" });
    expect(first.thread).toBeUndefined();
    expect(first.messages.slice(0, 2).map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(first.messages[2])).toMatch(/farm_now.*workingHours.*What first\?/);
    // Only tools that look things up
    expect(first.tools.map((t: any) => t.name)).toEqual([
      "list_open_orders",
      "suggest_next_prints",
      "day_plan",
      "assembly",
      "print_history",
      "alert_history",
      "recurring_problems",
      "repair_history",
      "filament_needed",
      "week_ahead",
      "what_if_printer_out",
      "week_figures",
    ]);
    const result = sent(1).messages.at(-1).content[0];
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
    expect(result.is_error).toBeFalsy();
    expect(await rows.find()).toMatchObject([
      { question: "What first?", answer: "Clear P1.", inputTokens: 300, cachedTokens: 60, outputTokens: 20 },
    ]);
  });

  it("can look up everything it is offered", async () => {
    const calls = ["list_open_orders", "suggest_next_prints", "print_history", "alert_history", "recurring_problems"];
    const input = (name: string) => (name.endsWith("history") ? { days: 30 } : {});
    answers(
      200,
      reply(
        calls.map((name) => ({ type: "tool_use", id: name, name, input: input(name) })),
        "tool_use",
      ),
    );
    answers(200, reply([text("Done")]));
    await ask();
    const results = sent(1).messages.at(-1).content;
    expect(results.map((r: any) => [r.tool_use_id, !!r.is_error])).toEqual(calls.map((c) => [c, false]));
  });

  it("stops at the daily limit, and is off without a key", async () => {
    for (let i = 0; i < 3; i++) {
      answers(200, reply([text("Yes")]));
      await ask();
    }
    expect((await ask()).error).toMatch(/limit of 3/);
    expect((await request.get(url).expect(200)).body).toEqual({ configured: true, limit: 3, left: 0 });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await ask()).error).toMatch(/not set up/);
    expect(claude).toHaveBeenCalledTimes(3);
  });

  it("says what is wrong, and does not count a question that never got through", async () => {
    answers(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    expect((await ask()).error).toMatch(/does not accept the key/);
    answers(400, { type: "error", error: { type: "invalid_request_error", message: "Out of credit" } });
    expect((await ask()).error).toBe("Claude reported a problem: Out of credit");
    expect(await rows.count()).toBe(0);

    answers(200, reply([], "refusal"));
    expect((await ask()).error).toMatch(/declined/);
    expect(await rows.find()).toMatchObject([{ answer: null, inputTokens: 150 }]);
  });

  it("writes advice for the summary, or says why not, or nothing", async () => {
    answers(200, reply([text("- Clear P1 first")]));
    expect(await service.advice("evening")).toBe("Claude's advice:\n- Clear P1 first");
    expect(JSON.stringify(sent(0).messages)).toMatch(/farm_now.*evening summary/);
    expect(await rows.find()).toMatchObject([
      { question: "(Advice for the evening summary)", answer: "- Clear P1 first" },
    ]);

    answers(200, reply([text("NONE.")]));
    expect(await service.advice("morning")).toBeNull();

    // Whole lines only
    answers(200, reply([text(`- ${"a".repeat(400)}\n- ${"b".repeat(400)}`)]));
    expect(await service.advice("morning")).toBe(`Claude's advice:\n- ${"a".repeat(400)}`);

    expect(await service.advice("morning")).toBe("No advice from Claude: Today's limit of 3 questions is used up");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(await service.advice("morning")).toBeNull();
    expect(claude).toHaveBeenCalledTimes(3);
  });

  it("does not hold the summary up when Claude is slow", async () => {
    claude.mockImplementation(
      (_url, init) => new Promise((_, no) => init.signal.addEventListener("abort", () => no(new Error("aborted")))),
    );
    const usual = service.adviceTimeoutMs;
    service.adviceTimeoutMs = 300;
    try {
      expect(await service.advice("morning")).toBe("No advice from Claude: it took too long");
    } finally {
      service.adviceTimeoutMs = usual;
    }
    expect(await rows.count()).toBe(0);
  });

  it("answers one question at a time and refuses an empty one", async () => {
    let finish!: (r: Response) => void;
    claude.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const first = ask();
    await vi.waitFor(() => expect(claude).toHaveBeenCalled());
    expect((await ask()).error).toMatch(/another question/);
    finish(new Response(JSON.stringify(reply([text("Yes")])), { headers: { "content-type": "application/json" } }));
    expect((await first).answer).toBe("Yes");
    await request.post(`${url}/ask`).send({ question: " " }).expect(400);
  });
});
