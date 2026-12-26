/**
 * What is left behind a model profile's key: each provider's own endpoint and
 * answer, and the key going nowhere but the provider's own hosts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settleQuota } from "@tomradex/contracts";
import { Llm, type ModelProfile } from "@tomradex/llm";
import { Settings } from "@tomradex/settings";
import { fresh } from "@tomradex/testkit";

afterEach(() => vi.unstubAllGlobals());

const profile = (provider: string, over: Partial<ModelProfile> = {}): ModelProfile => ({ id: "p", title: "", provider, apiKey: "sk-1", model: "m", ...over });

async function ask(saved: ModelProfile, reply: () => Response | Promise<Response>) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-quota-")), "settings.json");
  fs.writeFileSync(file, JSON.stringify({ models: { profiles: [saved], roles: { worker: "" } } }));
  const { ctx } = await fresh({ plugins: [[Settings, { path: file }], Llm] });
  const sent: { url: string; auth: string | null; redirect?: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    new Headers(init.headers);
    // only the balance request counts: the service also lists models when it starts
    if (!/\/models(\?|$)/.test(String(url))) sent.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    return /\/models(\?|$)/.test(String(url)) ? new Response("{}", { status: 404 }) : reply();
  });
  return { view: await (ctx.llm as Llm).quota(saved.id), sent };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

describe("the balance behind a key", () => {
  it("reads DeepSeek's, one per currency", async () => {
    const { view, sent } = await ask(profile("deepseek"), json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "110.00" }, { currency: "USD", total_balance: "0.00" }] }));
    expect(sent).toEqual([{ url: "https://api.deepseek.com/user/balance", auth: "Bearer sk-1", redirect: "error" }]);
    expect(view.reading).toEqual({ ok: true, windows: [], balances: [{ amount: 110, currency: "CNY" }, { amount: 0, currency: "USD" }] });
    expect(view.page).toMatch(/^https:\/\/platform\.deepseek\.com\//);
  });

  it("reads Kimi's on the profile's own host, in that host's currency", async () => {
    const body = json({ code: 0, data: { available_balance: 49.5, voucher_balance: 46.5, cash_balance: 3 } });
    const cn = await ask(profile("kimi"), body);
    expect(cn.sent[0]!.url).toBe("https://api.moonshot.cn/v1/users/me/balance");
    expect(cn.view.reading).toMatchObject({ balances: [{ amount: 49.5, currency: "CNY" }] });
    const intl = await ask(profile("kimi", { baseURL: "https://api.moonshot.ai/v1" }), body);
    expect(intl.sent[0]!.url).toBe("https://api.moonshot.ai/v1/users/me/balance");
    expect(intl.view.reading).toMatchObject({ balances: [{ amount: 49.5, currency: "USD" }] });
  });

  it("reads an OpenRouter key's cap, capped or not, and claims no account balance", async () => {
    const capped = await ask(profile("openrouter"), json({ data: { usage: 30, limit: 10, limit_remaining: 4 } }));
    expect(capped.sent[0]!.url).toBe("https://openrouter.ai/api/v1/key");
    expect(capped.view.reading).toEqual({ ok: true, windows: [], balances: [], key: { used: 30, limit: 10, remaining: 4, currency: "USD" } });
    const open = await ask(profile("openrouter"), json({ data: { usage: 1.5, limit: null, limit_remaining: null } }));
    expect(open.view.reading).toMatchObject({ key: { used: 1.5, limit: null, remaining: null } });
  });

  it("sends the key to no address but the provider's own, over https", async () => {
    for (const baseURL of ["https://proxy.example/v1", "http://api.deepseek.com", "https://api.deepseek.com.evil.example", "https://api.deepseek.com:8443", "https://api.deepseek.com@evil.example/", "not a url"]) {
      const { view, sent } = await ask(profile("deepseek", { baseURL }), json({}));
      expect(sent, baseURL).toEqual([]);
      expect(view.reading, baseURL).toEqual({ ok: false, why: "address" });
    }
  });

  it("tells a refused or missing key from a service that failed", async () => {
    expect((await ask(profile("deepseek"), json({}, 401))).view.reading).toMatchObject({ ok: false, why: "key" });
    const none = await ask(profile("deepseek", { apiKey: " " }), json({}));
    expect(none.view.reading).toEqual({ ok: false, why: "key" });
    expect(none.sent).toEqual([]);
    expect((await ask(profile("deepseek"), json({}, 500))).view.reading).toMatchObject({ ok: false, why: "failed" });
    expect((await ask(profile("deepseek"), json({ balance: 3 }))).view.reading).toMatchObject({ ok: false, why: "failed" });
    for (const total_balance of [null, ""]) expect((await ask(profile("deepseek"), json({ balance_infos: [{ currency: "CNY", total_balance }] }))).view.reading).toMatchObject({ ok: false, why: "failed" });
    expect((await ask(profile("deepseek"), () => { throw new Error("offline"); })).view.reading).toEqual({ ok: false, why: "failed", detail: "the service could not be reached" });
  });

  it("never quotes the key or the answer in what it says went wrong", async () => {
    // what fetch throws for a key with a line break in it
    const broken = await ask(profile("deepseek", { apiKey: "sk-secret\nrest" }), json({}));
    const page = await ask(profile("deepseek"), () => new Response("<html>account 42</html>"));
    for (const { view } of [broken, page]) {
      expect(view.reading).toMatchObject({ ok: false, why: "failed" });
      expect(JSON.stringify(view.reading)).not.toMatch(/secret|html|account/);
    }
  });

  it("asks nothing of a provider without a way to ask, and still names its page", async () => {
    const { view, sent } = await ask(profile("anthropic"), json({}));
    expect(sent).toEqual([]);
    expect(view.reading).toEqual({ ok: false, why: "unsupported" });
    expect(view.page).toMatch(/^https:\/\//);
    expect((await ask(profile("openai-compatible", { baseURL: "http://127.0.0.1:11434/v1" }), json({}))).view).toEqual({ reading: { ok: false, why: "unsupported" } });
  });
});

it("a source that never answers is a failed reading", async () => {
  expect(await settleQuota(() => new Promise(() => {}), 20)).toMatchObject({ ok: false, why: "failed" });
});
