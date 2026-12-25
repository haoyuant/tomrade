import { inputMimes, systemText, type InputModality, type OutputModality, type MediaData, type ChatEvent, type ChatModel, type ChatRequest, type StopReason } from "./model.js";
import { LlmError, MediaRefused, NativeMediaRefused, NativeSearchRefused, brokenOff, mediaRefusal } from "./errors.js";
import { fitsResponses, readResponses, replaysSearches, responsesBody, searchesOnResponses } from "./responses.js";
import { errorMessage } from "@tomradex/contracts";

export interface OpenAiConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  inputModalities?: InputModality[];
  outputModalities?: OutputModality[];
  /** Tries after the first for a 429, a 5xx or a dropped connection, before any reply has streamed. Default 2. */
  retries?: number;
  /** The first wait between tries; each later one is three times longer. Default 1000. */
  retryDelayMs?: number;
  /**
   * Whether the model searches the web on its own: through the Responses API by default (OpenAI's
   * current models and DeepSeek's v4-pro unless said otherwise); "chat" keeps it on chat/completions,
   * where `body` sets the vendor's own flag.
   */
  webSearch?: boolean | "chat";
  /** The last word on each chat/completions body: a vendor's own fields. */
  body?: (body: Record<string, unknown>, request: ChatRequest) => Record<string, unknown>;
  /** The last word on each Responses body, as `body` is on chat/completions. */
  responses?: (body: Record<string, unknown>, request: ChatRequest) => Record<string, unknown>;
  /** The headers of each try in place of the bearer key: a vendor's own key header, a token that expires, a signature over the URL and body. */
  headers?: (request: { url: string; body: string }) => Record<string, string> | Promise<Record<string, string>>;
}

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | Record<string, unknown>[];
  tool_call_id?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
}

function toMessages(request: ChatRequest): OpenAiMessage[] {
  const out: OpenAiMessage[] = [{ role: "system", content: systemText(request) }];
  for (const message of request.messages) {
    if (message.role === "user") {
      // Tool results must directly follow the assistant turn that asked for them.
      for (const block of message.content) {
        if (block.type === "tool_result") out.push({ role: "tool", tool_call_id: block.id, content: block.content });
      }
      const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      const media = message.content.filter(b => b.type === "media");
      if (media.length) out.push({ role: "user", content: [
        ...(text ? [{ type: "text", text }] : []),
        ...media.map(({ media: m }) => {
          const url = `data:${m.mime};base64,${m.base64}`;
          if (m.mime.startsWith("image/")) return { type: "image_url", image_url: { url } };
          if (m.mime.startsWith("audio/")) return { type: "input_audio", input_audio: { data: m.base64, format: m.mime === "audio/mpeg" ? "mp3" : "wav" } };
          if (m.mime.startsWith("video/")) return { type: "video_url", video_url: { url } };
          return { type: "file", file: { filename: m.name, file_data: url } };
        })
      ] });
      else if (text) out.push({ role: "user", content: text });
    } else {
      const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      const calls = message.content.filter((b) => b.type === "tool_call");
      const row: OpenAiMessage = { role: "assistant", content: text || null };
      if (calls.length) row.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
      out.push(row);
    }
  }
  return out;
}

/** Reads until the end; a connection that drops on the way is a reply broken off, unless the caller stopped it. */
export async function* unbroken<T>(stream: AsyncIterable<T>, signal?: AbortSignal): AsyncGenerator<T> {
  try {
    yield* stream;
  } catch (err) {
    // A socket's failure is undici's TypeError or carries a code; the SDK's own errors say what the provider said.
    if (!signal?.aborted && (err instanceof TypeError || typeof (err as { code?: unknown } | null)?.code === "string")) throw brokenOff(err);
    throw err;
  }
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** A body that is no event stream but one JSON document saying what went wrong; null for anything else. */
function errorBody(text: string): string | null {
  const body = parsed(text) as { error?: unknown; object?: unknown } | null | undefined;
  return body?.error || body?.object === "error" ? text : null;
}

/** The data of a server-sent stream, and an error sent in place of one: an `error:` line (llama.cpp), or a plain JSON body under a 200. */
export async function* sseData(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let streamed = false;
  let plain = "";
  const read = (raw: string): string | null => {
    const line = raw.trim();
    if (line.startsWith("data:")) {
      streamed = true;
      return line.slice(5).trim();
    }
    if (line.startsWith("error:")) return JSON.stringify({ error: parsed(line.slice(6)) ?? line.slice(6).trim() });
    if (!streamed && !line.startsWith(":") && plain.length < 20_000) plain += `${raw}\n`;
    return null;
  };
  for await (const chunk of unbroken(body as unknown as AsyncIterable<Uint8Array>, signal)) {
    buffer += decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const data = read(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (data !== null) yield data;
    }
  }
  // Some servers close right after the last line, without its newline.
  const last = read(buffer) ?? (streamed ? null : errorBody(plain));
  if (last !== null) yield last;
}

const parseArgs = (raw: string): unknown => {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return { __raw: raw };
  }
};

interface StreamChunk {
  /** A failure once the reply is under way comes in the stream, under a 200; vLLM's older one is the chunk itself. */
  error?: unknown;
  object?: string;
  /** Cached input, by provider: OpenAI and OpenRouter `prompt_tokens_details.cached_tokens`, DeepSeek `prompt_cache_hit_tokens`, Kimi `cached_tokens`. */
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null; prompt_cache_hit_tokens?: number; cached_tokens?: number } | null;
  choices?: {
    finish_reason?: string | null;
    error?: unknown;
    delta?: { content?: string | { type: string; text?: string; image_url?: { url: string } }[] | null; images?: { image_url: { url: string }; index?: number }[]; audio?: { data?: string; transcript?: string }; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] };
  }[];
}

/** Finish reasons that say the provider gave up: OpenRouter's, GLM's, and DeepSeek's, whose own name would read as the account being out of credit. */
const GAVE_UP = new Map([
  ["error", "the provider stopped mid-reply"],
  ["network_error", "the provider stopped mid-reply (network_error)"],
  ["insufficient_system_resource", "service unavailable, the provider ran out of capacity mid-reply"]
]);

/** What a chunk says went wrong, in the provider's words; null for one of a reply going well. */
function streamFailure(chunk: StreamChunk): LlmError | null {
  const choice = chunk.choices?.[0];
  const error = [chunk.error, choice?.error, chunk.object === "error" ? chunk : null].find((e) => (e && typeof e === "object" ? Object.values(e).some(Boolean) : e));
  if (!error) {
    const why = GAVE_UP.get(choice?.finish_reason ?? "");
    return why ? new LlmError(`LLM request failed: ${why}`) : null;
  }
  const code = Number((error as { code?: unknown }).code);
  return new LlmError(`LLM request failed${code >= 400 && code < 600 ? ` ${code}` : ""}: ${(typeof error === "string" ? error : JSON.stringify(error)).slice(0, 300)}`);
}

/** Any chat/completions endpoint: DeepSeek, OpenAI, Kimi, OpenRouter, Ollama, vLLM, LM Studio… */
/** Statuses worth one more try: the request was fine, the moment was not. */
const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504, 529]);

/** What a failed fetch says about itself: undici hides the socket error in `cause`. */
export const fetchFailure = (err: unknown): string => {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  return cause?.code ?? cause?.message ?? errorMessage(err);
};

export const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

/** A failed request as its error: a refusal of the media it carried says so, so the caller can go on without it. */
function refusal(res: Response, url: string, text: string, request: ChatRequest): LlmError {
  const requestId = res.headers.get("x-request-id") ?? res.headers.get("request-id") ?? undefined;
  const response = { status: res.status, url: res.url || url, ...(requestId ? { requestId } : {}), body: text.slice(0, 8000) };
  const kinds = mediaRefusal(res.status, text, request);
  if (kinds) return new MediaRefused(`The model refused ${kinds.join(", ")} input (${res.status}): ${text.slice(0, 300)}`, kinds, undefined, response);
  return new LlmError(`LLM request failed ${res.status}: ${text.slice(0, 300)}`, undefined, response);
}

export class OpenAiCompatible implements ChatModel {
  /** The provider turned its search down; later turns search through a plugin from the start. */
  private searchRefused = false;

  get capabilities() {
    return {
      tools: true,
      streaming: true,
      json: true,
      mediaInput: inputMimes(this.config.inputModalities ?? []),
      mediaOutput: this.config.outputModalities ?? [],
      nativeWebSearch: !this.searchRefused && (this.config.webSearch === undefined ? searchesOnResponses(this.config.baseURL, this.config.model) : !!this.config.webSearch)
    };
  }

  /**
   * OpenAI's newer models take only `max_completion_tokens` and only the default
   * temperature; most other compatible endpoints still want `max_tokens`. OpenAI
   * gets the new name from the start, and any endpoint that refuses a parameter
   * this way is asked again without it, remembered for later requests. gpt-5.5
   * on chat/completions also refuses a reasoning effort beside function tools:
   * a step with tools then goes at the model's own effort.
   */
  private tokenField: "max_tokens" | "max_completion_tokens";
  private omitTemperature = false;
  private omitEffortWithTools = false;

  constructor(private readonly config: OpenAiConfig) {
    this.tokenField = /^https?:\/\/api\.openai\.com(\/|$)/i.test(config.baseURL) ? "max_completion_tokens" : "max_tokens";
  }

  /** Whether a 400 named a parameter this model will not take, now adjusted for. */
  private adjustTo(refusal: string): boolean {
    if (this.tokenField === "max_tokens" && /'max_tokens'[^"]*'max_completion_tokens'/.test(refusal)) {
      this.tokenField = "max_completion_tokens";
      return true;
    }
    if (!this.omitTemperature && /Unsupported (value|parameter): 'temperature'/.test(refusal)) {
      this.omitTemperature = true;
      return true;
    }
    if (!this.omitEffortWithTools && /Function tools with reasoning_effort are not supported/i.test(refusal)) {
      this.omitEffortWithTools = true;
      return true;
    }
    return false;
  }

  /**
   * One hiccup — a rate limit, an overloaded server, a dropped connection — no
   * longer ends a run twenty steps in: it is tried again, after Retry-After when
   * the server names one. Only before the reply streams, so nothing is said twice.
   */
  private async *post(url: string, body: string, signal?: AbortSignal): AsyncGenerator<ChatEvent, Response> {
    const retries = this.config.retries ?? 2;
    const wait = (attempt: number) => (this.config.retryDelayMs ?? 1000) * 3 ** (attempt - 1);
    for (let attempt = 1; ; attempt += 1) {
      // asked again for every try: a token may expire, and a signature carries the time
      const headers = new Headers({ "Content-Type": "application/json" });
      for (const [name, value] of Object.entries(this.config.headers ? await this.config.headers({ url, body }) : { Authorization: "Bearer " + this.config.apiKey })) headers.set(name, value);
      let res: Response;
      try {
        res = await fetch(url, { method: "POST", headers, body, signal });
      } catch (err) {
        if (signal?.aborted || attempt > retries) throw err;
        yield { type: "retry", attempt, max: retries, reason: fetchFailure(err), delayMs: wait(attempt) };
        await pause(wait(attempt), signal);
        continue;
      }
      if (!TRANSIENT.has(res.status) || attempt > retries) return res;
      const after = Number(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => {});
      const delayMs = Number.isFinite(after) && after > 0 && after <= 20 ? after * 1000 : wait(attempt);
      yield { type: "retry", attempt, max: retries, reason: `HTTP ${res.status}`, delayMs };
      await pause(delayMs, signal);
    }
  }

  async *chat(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    for (const message of request.messages) for (const block of message.content) {
      if (block.type === "media" && !this.capabilities.mediaInput.includes(block.media.mime)) throw new LlmError(`This model profile does not accept ${block.media.mime}`);
    }
    // The model's own search lives on the Responses API; only a request that asks for it goes there.
    if (request.webSearch && this.capabilities.nativeWebSearch && this.config.webSearch !== "chat" && fitsResponses(request)) {
      yield* this.respond(request, signal);
      return;
    }
    const messages = toMessages(request);
    // Only a request that asks for media carries `modalities`: an audio-out model would otherwise speak every reply.
    const media = (request.mediaOutput ?? []).filter((kind) => this.config.outputModalities?.includes(kind));
    const body = (): Record<string, unknown> => {
      const out: Record<string, unknown> = {
        model: this.config.model,
        stream: true,
        stream_options: { include_usage: true },
        messages
      };
      if (media.length) out.modalities = ["text", ...media];
      if (media.includes("audio")) out.audio = { voice: "alloy", format: "pcm16" };
      if (request.temperature !== undefined && !this.omitTemperature) out.temperature = request.temperature;
      if (request.maxTokens !== undefined) out[this.tokenField] = request.maxTokens;
      if (request.effort && !(this.omitEffortWithTools && request.tools?.length)) out.reasoning_effort = request.effort;
      if (request.tools?.length) {
        out.tools = request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
        const choice = request.toolChoice;
        if (choice) out.tool_choice = typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } };
      }
      if (request.json) out.response_format = { type: "json_object" };
      return this.config.body ? this.config.body(out, request) : out;
    };

    const url = this.config.baseURL.replace(/\/$/, "") + "/chat/completions";
    let res: Response;
    for (let adjusted = 0; ; adjusted += 1) {
      res = yield* this.post(url, JSON.stringify(body()), signal);
      if (res.ok) break;
      const text = await res.text().catch(() => "");
      if (res.status === 400 && adjusted < 3 && this.adjustTo(text)) continue;
      if (media.length && (res.status === 400 || res.status === 422)) throw new NativeMediaRefused(`The model's ${media.join(" and ")} output was refused (${res.status}): ${text.slice(0, 300)}`);
      throw refusal(res, url, text, request);
    }
    if (!res.body) throw new LlmError("LLM response had no body");

    const calls = new Map<number, { id: string; name: string; args: string }>();
    const images = new Set<string>();
    const audio: Buffer[] = [];
    const image = (url: string): MediaData => {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(url);
      if (!match) throw new LlmError("Model returned an image without inline bytes; configure base64 image output");
      return { name: `image-${images.size}.${match[1].split("/")[1].replace("+xml", "")}`, mime: match[1], base64: match[2] };
    };
    let stop: StopReason = "end";
    let ended = false;
    let reasoned = false;
    for await (const data of sseData(res.body, signal)) {
      if (data === "[DONE]") {
        ended = true;
        break;
      }
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(data) as StreamChunk;
      } catch {
        continue;
      }
      const failure = streamFailure(chunk);
      if (failure) throw failure;
      if (chunk.usage) {
        const u = chunk.usage;
        const cached = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens;
        yield { type: "usage", inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, ...(cached != null ? { cacheReadTokens: cached } : {}) };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) yield { type: "text", delta: delta.content };
      const parts = Array.isArray(delta.content) ? delta.content : [];
      for (const part of parts) if (part.type === "text" && part.text) yield { type: "text", delta: part.text };
      for (const url of [...(delta.images ?? []).map(i => i.image_url.url), ...parts.filter(p => p.type === "image_url" && p.image_url).map(p => p.image_url!.url)]) {
        if (!images.has(url)) { images.add(url); yield { type: "media", media: image(url) }; }
      }
      if (delta.audio?.data) audio.push(Buffer.from(delta.audio.data, "base64"));
      if (delta.audio?.transcript) yield { type: "text", delta: delta.audio.transcript };
      for (const tc of delta.tool_calls ?? []) {
        const slot = calls.get(tc.index) ?? { id: "", name: "", args: "" };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
        calls.set(tc.index, slot);
      }
      if (choice.finish_reason) ended = reasoned = true;
      if (choice.finish_reason === "tool_calls") stop = "tool_use";
      else if (choice.finish_reason === "length") stop = "max_tokens";
      else if (choice.finish_reason === "content_filter") stop = "refusal";
    }
    // A gateway may write [DONE] over a reply that died: a call whose arguments never came was not whole.
    if (!ended || (!reasoned && [...calls.values()].some((call) => !call.args))) throw brokenOff();
    let n = 0;
    for (const [, call] of [...calls.entries()].sort(([a], [b]) => a - b)) {
      yield { type: "tool_call", id: call.id || `call_${n}`, name: call.name, args: parseArgs(call.args) };
      n += 1;
    }
    if (n > 0 && stop === "end") stop = "tool_use";
    if (audio.length) {
      const pcm = Buffer.concat(audio);
      const header = Buffer.alloc(44);
      header.write("RIFF"); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
      header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
      header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
      header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
      yield { type: "media", media: { name: "response.wav", mime: "audio/wav", base64: Buffer.concat([header, pcm]).toString("base64") } };
    }
    yield { type: "stop", reason: stop };
  }

  private async *respond(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    const url = this.config.baseURL.replace(/\/$/, "") + "/responses";
    const body = responsesBody(this.config.model, request, replaysSearches(this.config.baseURL));
    const res = yield* this.post(url, JSON.stringify(this.config.responses ? this.config.responses(body, request) : body), signal);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // An endpoint, model or account without the search refuses it (Ark says 403 when its search is off): the caller searches another way.
      if ([400, 403, 404, 422].includes(res.status) && !mediaRefusal(res.status, text, request)) {
        this.searchRefused = true;
        throw new NativeSearchRefused(`The model's web search was refused (${res.status}): ${text.slice(0, 300)}`);
      }
      throw refusal(res, url, text, request);
    }
    if (!res.body) throw new LlmError("LLM response had no body");
    yield* readResponses(sseData(res.body, signal), replaysSearches(this.config.baseURL));
  }
}
