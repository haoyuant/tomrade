import { describe, expect, it } from "vitest";
import { DETAILS_MAX_CHARS, describeFailure, readableError } from "@tomradex/agent";
import { redactSecrets } from "@tomradex/domain";

describe("describeFailure", () => {
  it("names each section and leaves the empty ones out", () => {
    expect(describeFailure({ error: undefined, stderr: "" })).toBeUndefined();
    const text = describeFailure({ response: { stopReason: "refusal", _meta: { reason: "upstream said no" } }, stderr: "  warn: slow\n" })!;
    expect(text).toContain("── response ──\n{\n  \"stopReason\": \"refusal\"");
    expect(text).toContain("upstream said no");
    expect(text).toContain("── stderr ──\nwarn: slow");
  });

  it("keeps an error's own fields, its causes and where it was thrown", () => {
    const error = Object.assign(new Error("request failed", { cause: new TypeError("socket hang up") }), {
      status: 502,
      response: { url: "https://api.example.com/v1/chat/completions", body: "{\"error\":\"bad gateway\"}" },
      headers: new Map([["x-request-id", "req_1"]])
    });
    const text = describeFailure({ error })!;
    expect(text).toMatch(/^── error ──\nError: request failed/);
    expect(text).toContain("status: 502");
    expect(text).toContain("bad gateway");
    expect(text).toContain("\"x-request-id\": \"req_1\"");
    expect(text).toContain("caused by TypeError: socket hang up");
    expect(text).toContain("failure.test.ts");
  });

  it("never shows a key or token", () => {
    const leaked = 'Authorization: Bearer abcdefghijklmnop sk-ant-api03-0123456789abcdef {"api_key": "s3cr3tvalue"} ghp_0123456789abcdefghij token=abcdef123456';
    const clean = redactSecrets(leaked);
    for (const secret of ["abcdefghijklmnop", "0123456789abcdef", "s3cr3tvalue", "0123456789abcdefghij", "abcdef123456"]) expect(clean).not.toContain(secret);
    expect(describeFailure({ stderr: leaked })).not.toContain("s3cr3tvalue");
  });

  it("knows the shapes a command's output shows them in, leaves a test run's words alone, and is quick on any text", () => {
    const aws = `AKIA${"Q7".repeat(8)}`;
    const jwt = `eyJ${"h".repeat(12)}.${"p".repeat(12)}.${"s".repeat(12)}`;
    const shown = [`DB_PASSWORD=hunter2hunter2`, `AWS_SECRET_ACCESS_KEY=abc123def456`, `OPENAI_API_KEY="plainvalue99"`, `key ${aws}`, `xoxb-${"1234567890"}-abcdef`, `postgres://me:pa55word@db/app`, jwt, `-----BEGIN RSA PRIVATE KEY-----\nMIIEabcdef\n-----END RSA PRIVATE KEY-----`, "redis://:r3dispass@cache", "Authorization: Basic dXNlcjpwYXNz", `https://${"gt0k3n".repeat(5)}@git.example.com/x`, `glpat-${"lab".repeat(8)}`, "SECRET_KEY_1=numbered77", "SECRET_KEY_BASE=railsbase99", "DB_PASSWORD_PROD=prodpass99", '"SecretAccessKey": "awscliout99"'].join("\n");
    const clean = redactSecrets(shown);
    for (const secret of ["hunter2", "abc123def456", "plainvalue99", "Q7Q7", "1234567890", "pa55word", "pppp", "MIIEabcdef", "r3dispass", "dXNlcjpwYXNz", "gt0k3n", "lablab", "numbered77", "railsbase99", "prodpass99", "awscliout99"]) expect(clean).not.toContain(secret);
    const output = "✔ rejects a bad token (0.4ms)\nℹ tests 41\nℹ pass 41\n✓ password-reset: passed\n✓ password-test: passed\nsecret-scan: success\ntoken_count: 123456\ntoken_endpoint: https://auth.example.com/oauth\nSee https://example.com:8080/a@b and http://localhost:5173?email=me@x.com";
    expect(redactSecrets(output)).toBe(output);
    const began = Date.now();
    for (const piece of ["a-", "token-", "secret_", "eyJ", "eyJ-", "://a:", "://", "npm_", "-----BEGIN PRIVATE KEY-----"]) redactSecrets(piece.repeat(20_000));
    expect(Date.now() - began).toBeLessThan(2000);
  });

  it("keeps the head and the tail of something long", () => {
    const text = describeFailure({ stderr: `first line\n${"x".repeat(DETAILS_MAX_CHARS * 2)}\nlast line` })!;
    expect(text.length).toBeLessThan(DETAILS_MAX_CHARS + 100);
    expect(text).toContain("first line");
    expect(text).toContain("last line");
    expect(text).toMatch(/characters left out/);
  });
});

describe("readableError", () => {
  it("reads a provider's error body as its message, keeping the status in front", () => {
    const raw = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage."},"request_id":"req_1"}';
    expect(readableError(raw)).toBe("400 Third-party apps now draw from your extra usage.");
    expect(readableError('{"error":"bad gateway"}')).toBe("bad gateway");
    expect(readableError('{"message":"Rate limit reached"}')).toBe("Rate limit reached");
  });

  it("leaves anything else as it was", () => {
    expect(readableError("socket hang up")).toBe("socket hang up");
    expect(readableError("bad {json")).toBe("bad {json");
    expect(readableError('500 {"status":"down"}')).toBe('500 {"status":"down"}');
  });
});
