/**
 * A reply that breaks off mid-stream is an error with the provider's words, never a finished answer: each adapter knows
 * the ending its API promises. A reply cut at the output limit says so though it holds calls.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicModel, GeminiModel, OpenAiCompatible, collect, probe, userMessage, withPromptTools, type ChatEvent, type ChatModel, type ChatRequest } from "@tomradex/llm";
import { modelErrorKind } from "@tomradex/domain/model-errors";

type Event = Record<string, unknown>;
const ask: ChatRequest = { system: "s", messages: [userMessage("hi")] };
const lines = (events: (Event | string)[]) =>
  events.map((e) => (typeof e === "string" ? `data: ${e}\n\n` : `event: ${e.type ?? e.event_type ?? "message"}\ndata: ${JSON.stringify(e)}\n\n`)).join("");
const serve = (body: string | ReadableStream) => vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
afterEach(() => vi.unstubAllGlobals());

/** What came before the end, and how it ended. */
async function drain(model: ChatModel, request: ChatRequest, signal?: AbortSignal): Promise<{ events: ChatEvent[]; error: Error | null }> {
  const events: ChatEvent[] = [];
  try {
    for await (const event of model.chat(request, signal)) events.push(event);
    return { events, error: null };
  } catch (err) {
    return { events, error: err as Error };
  }
}

const chat = new OpenAiCompatible({ baseURL: "http://localhost/v1", apiKey: "k", model: "m", retries: 0 });
const delta = (d: Event, finish: string | null = null): Event => ({ choices: [{ delta: d, finish_reason: finish }] });
const chatCall = delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: '{"path":"a"}' } }] });

const adapters: { name: string; make: () => ChatModel; request: ChatRequest; text: Event[]; call: Event[]; ending: Event[]; cut: Event[]; failed: Event }[] = [
  {
    name: "chat/completions",
    make: () => chat,
    request: ask,
    text: [delta({ content: "Half an" })],
    call: [chatCall],
    ending: [delta({}, "stop")],
    cut: [delta({}, "length")],
    failed: { error: { code: 502, message: "backend hiccup" }, choices: [{ delta: { content: "" }, finish_reason: "error" }] }
  },
  {
    name: "Responses",
    make: () => new OpenAiCompatible({ baseURL: "https://api.openai.com/v1", apiKey: "k", model: "gpt-5.5", retries: 0 }),
    request: { ...ask, webSearch: true },
    text: [{ type: "response.output_text.delta", delta: "Half an" }],
    call: [{ type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "write_file", arguments: '{"path":"a"}' } }],
    ending: [{ type: "response.completed", response: {} }],
    cut: [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }],
    failed: { type: "response.failed", response: { error: { message: "backend hiccup" } } }
  },
  {
    name: "Gemini",
    make: () => new GeminiModel({ apiKey: "k", model: "models/gemini-3.8-flash", retries: 0 }),
    request: ask,
    text: [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "Half an" } }
    ],
    call: [
      { event_type: "step.start", index: 1, step: { type: "function_call", id: "c1", name: "write_file", arguments: { path: "a" } } },
      { event_type: "step.stop", index: 1 }
    ],
    ending: [{ event_type: "interaction.completed", interaction: { status: "completed" } }],
    cut: [{ event_type: "interaction.completed", interaction: { status: "incomplete" } }],
    failed: { event_type: "error", error: { message: "backend hiccup" } }
  },
  {
    name: "Anthropic",
    make: () => new AnthropicModel({ baseURL: "http://localhost", apiKey: "k", model: "claude" }),
    request: ask,
    text: [
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half an" } },
      { type: "content_block_stop", index: 0 }
    ],
    call: [
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c1", name: "write_file", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
      { type: "content_block_stop", index: 1 }
    ],
    ending: [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }],
    cut: [{ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 1 } }, { type: "message_stop" }],
    failed: { type: "error", error: { type: "overloaded_error", message: "backend hiccup" } }
  }
];

describe.each(adapters)("$name", ({ make, request, text, call, ending, cut, failed }) => {
  it("fails when the stream closes without its ending, after the words it had", async () => {
    serve(lines([...text, ...call]));
    const { events, error } = await drain(make(), request);
    expect(events).toContainEqual({ type: "text", delta: "Half an" });
    expect(events.some((e) => e.type === "stop")).toBe(false);
    expect(error?.message).toBe("LLM request failed: connection error, the stream closed before the reply was finished");
    expect(modelErrorKind(error!.message)).toBe("network");
    serve("");
    expect((await drain(make(), request)).error?.message).toMatch(/before the reply was finished/);
  });

  it("fails the same way when the connection drops", async () => {
    let first = true;
    serve(
      new ReadableStream({
        pull(controller) {
          if (first) controller.enqueue(new TextEncoder().encode(lines([...text, ...call])));
          else controller.error(Object.assign(new TypeError("terminated"), { cause: new Error("other side closed") }));
          first = false;
        }
      })
    );
    const { events, error } = await drain(make(), request);
    expect(events).toContainEqual({ type: "text", delta: "Half an" });
    expect(events.some((e) => e.type === "stop")).toBe(false);
    expect(error).toMatchObject({ message: "LLM request failed: connection error, the stream closed before the reply was finished", cause: { message: "terminated" } });
  });

  it("fails with the provider's words when it reports an error on the way", async () => {
    serve(lines([...text, ...call, failed]));
    const { events, error } = await drain(make(), request);
    expect(events.some((e) => e.type === "stop")).toBe(false);
    expect(error?.message).toMatch(/backend hiccup/);
  });

  it("ends as finished with its ending, and says a reply with calls was cut at the limit", async () => {
    serve(lines([...text, ...ending]));
    expect(await collect(make().chat(request))).toMatchObject({ text: "Half an", stop: "end" });
    serve(lines([...text, ...call, ...ending]));
    expect(await collect(make().chat(request))).toMatchObject({ toolCalls: [{ name: "write_file", args: { path: "a" } }], stop: "tool_use" });
    serve(lines([...text, ...call, ...cut]));
    expect(await collect(make().chat(request))).toMatchObject({ toolCalls: [{ name: "write_file" }], stop: "max_tokens" });
  });
});

describe("chat/completions endings", () => {
  it.each([
    ["[DONE] and no finish reason", lines([delta({ content: "ok" }), "[DONE]"])],
    ["a finish reason and no [DONE]", lines([delta({ content: "ok" }), delta({}, "stop")])],
    ["a last line without its newline", lines([delta({ content: "ok" })]) + `data: ${JSON.stringify(delta({}, "stop"))}`]
  ])("takes %s", async (_what, body) => {
    serve(body);
    expect(await collect(chat.chat(ask))).toMatchObject({ text: "ok", stop: "end" });
  });

  it.each([
    ["with its status, so the kind of trouble is known", { error: { code: 429, message: "slow down" } }, /^LLM request failed 429: .*slow down/, "rate"],
    ["as a bare string", { error: "out of memory" }, /^LLM request failed: out of memory$/, "other"],
    ["as vLLM's older chunk", { object: "error", message: "engine died", code: 500 }, /^LLM request failed 500: .*engine died/, "server"],
    ["inside the choice", { choices: [{ error: { message: "upstream gone" } }] }, /upstream gone/, "other"],
    ["as DeepSeek's finish reason", delta({}, "insufficient_system_resource"), /ran out of capacity mid-reply$/, "server"],
    ["as GLM's finish reason", delta({}, "network_error"), /network_error/, "network"]
  ])("reads an error %s", async (_how, chunk, said, kind) => {
    serve(lines([delta({ content: "Half an" }), chatCall, chunk, "[DONE]"]));
    const { events, error } = await drain(chat, ask);
    expect(events.map((e) => e.type)).toEqual(["text"]);
    expect(error?.message).toMatch(said);
    expect(modelErrorKind(error!.message)).toBe(kind);
  });

  it.each([
    ["a JSON body in place of a stream", '{\n  "error": {"message": "Your account is on hold"}\n}'],
    ["llama.cpp's error line", lines([delta({ content: "Half an" })]) + 'error: {"code":500,"message":"Your account is on hold"}\n\n'],
    ["a JSON body after a comment", ': PROCESSING\n\n{"error":{"message":"Your account is on hold"}}'],
    ["vLLM's error as the whole body", '{"object":"error","message":"Your account is on hold"}'],
    ["an error line in plain words", lines([delta({ content: "Half an" })]) + "error: Your account is on hold\n\ndata: [DONE]\n\n"]
  ])("reads an error from %s", async (_how, body) => {
    serve(body);
    expect((await drain(chat, ask)).error?.message).toMatch(/Your account is on hold/);
  });

  it("does not call a model that answers a test with an error working", async () => {
    serve('{"error":{"code":402,"message":"no balance"}}');
    expect(await probe(chat)).toMatchObject({ ok: false, kind: "quota" });
  });

  it("does not take [DONE] for the end of a call that had only begun", async () => {
    const begun = delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "sync", arguments: "" } }] });
    serve(lines([delta({ content: "Half an" }), begun, "[DONE]"]));
    expect((await drain(chat, ask)).error?.message).toMatch(/before the reply was finished/);
    serve(lines([chatCall, "[DONE]"]));
    expect(await collect(chat.chat(ask))).toMatchObject({ toolCalls: [{ args: { path: "a" } }], stop: "tool_use" });
    serve(lines([begun, delta({}, "tool_calls")]));
    expect(await collect(chat.chat(ask))).toMatchObject({ toolCalls: [{ name: "sync", args: {} }], stop: "tool_use" });
  });

  it.each([null, "", {}, { message: "", code: null }])("goes on past an error field that says nothing: %j", async (error) => {
    serve(lines([{ ...delta({ content: "ok" }, "stop"), error }]));
    expect(await collect(chat.chat(ask))).toMatchObject({ text: "ok", stop: "end" });
  });
});

it.each([1, 2])("keeps an error that is only a string", async (n) => {
  serve('{"error":"out of memory"}');
  expect((await drain(adapters[n]!.make(), adapters[n]!.request)).error?.message).toBe("LLM request failed: out of memory");
});

it("does not take a reply the Responses API calls incomplete for a finished one", async () => {
  serve(lines([{ type: "response.output_text.delta", delta: "Half an" }, { type: "response.incomplete", response: { incomplete_details: { reason: "server_shutdown" } } }]));
  expect((await drain(adapters[1]!.make(), adapters[1]!.request)).error?.message).toBe("LLM request failed: the provider stopped mid-reply (server_shutdown)");
});

it("does not take a cancelled Gemini interaction for a finished one", async () => {
  serve(lines([...adapters[2]!.text, { event_type: "interaction.completed", interaction: { status: "cancelled" } }]));
  expect((await drain(adapters[2]!.make(), ask)).error?.message).toBe("Gemini could not finish the reply (status cancelled)");
});

it("says a stopped Claude reply was stopped, not broken off", async () => {
  const abort = new AbortController();
  const { text, make } = adapters[3]!;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(lines(text)));
        init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
      }
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  setTimeout(() => abort.abort(), 50);
  const { events, error } = await drain(make(), ask, abort.signal);
  expect(events).toContainEqual({ type: "text", delta: "Half an" });
  expect(error?.name).toBe("AbortError");
});

it.each([
  ["the call", "Adding it.\n```tool_", 'call\n{"name":"create_item","args":{}}\n```', "Adding it."],
  ["its first line", "Adding it.\n```to", "ol_c", "Adding it."],
  ["nothing of a code block", "Run:\n```\nls\n", "```", "Run:\n```\nls\n```"]
])("shows the words a model without native tools had before it broke off, without %s", async (_what, one, two, said) => {
  const model = withPromptTools({ capabilities: { ...chat.capabilities, tools: false }, chat: (request, signal) => chat.chat(request, signal) });
  serve(lines([delta({ content: one }), delta({ content: two })]));
  const { events, error } = await drain(model, { ...ask, tools: [{ name: "create_item", description: "", inputSchema: {} }] });
  expect(events).toEqual([{ type: "text", delta: said }]);
  expect(error?.message).toMatch(/before the reply was finished/);
});
