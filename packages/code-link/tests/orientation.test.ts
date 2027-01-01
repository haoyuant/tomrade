/** The brief Tomrade writes from a repository's files: nobody reads it over before every agent does. */
import { expect, it } from "vitest";
import { hasSecret } from "@tomradex/domain";
import { factsOf } from "@tomradex/memory";
import { scanBrief } from "@tomradex/code-link";

/** A repository of these files, as git tells of it. */
const scan = (files: Record<string, string>, name = "shop") => {
  const names = Object.keys(files);
  const git = async ([command, , of]: string[]) => ({
    code: 0, stderr: "",
    stdout: command === "ls-tree" ? names.map((name, i) => `100644 blob oid${i}\t${name}\0`).join("") : files[names[Number(of!.slice(3))]!]!
  });
  return scanBrief(git as never, "/repo", { name, defaultBranch: "main" } as never, ["package.json"]);
};

it("leaves out what looks like a key, and keeps the rest of the document", async () => {
  const brief = await scan({ "README.md": "# Shop\nAPI_KEY=your-key-here\nDATABASE_URL=postgres://app:hunter22@localhost:5432/app\nRun it with pnpm dev.", "CLAUDE.md": "Use pnpm." });
  expect(brief).toContain("Run it with pnpm dev.");
  expect(brief).toContain("## CLAUDE.md\nUse pnpm.");
  expect(brief).not.toMatch(/your-key-here|hunter22/);
});

it("ends the code a document was cut in, so that the next document stays a part of its own", async () => {
  const brief = await scan({ "CLAUDE.md": `Run:\n\`\`\`sh\n${"pnpm dev\n".repeat(300)}\`\`\``, "README.md": "A shop.\n\`\`\`\nx\n\`\`\`" });
  expect(factsOf("p", brief, 1).map(({ title }) => title).slice(1)).toEqual(["CLAUDE.md", "README.md"]);
});

it("leaves out a document git left both sides of a conflict in", async () => {
  expect(await scan({ "README.md": "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs" })).not.toContain("README.md");
});

it("leaves out a key with all that belongs to it, whatever the repository is called", async () => {
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const brief = await scan({ "README.md": [
    "# Shop", `| AKIAIOSFODNN7EXAMPLE | ${secret} |`, "before", "-----BEGIN RSA PRIVATE KEY-----", "Proc-Type: 4,ENCRYPTED", "", "MIIEpAIBAAKCAQEA1234", "-----END RSA PRIVATE KEY-----", "after",
    "export API_TOKEN=abcd1234efgh\\", "  ijkl5678mnop", "The password:", "hunter22abc", "| AKIAIOSFODNN7EXAMPLE |", "| --- |", `| ${secret} |`, "export OTHER_TOKEN=abcd1234efgh\\ ", "  qrst5678uvwx", "password: |", "  hunter33abc", "Run it."
  ].join("\n") });
  for (const left of ["AKIA", secret, "MIIE", "abcd1234", "ijkl5678", "hunter22", "qrst5678", "hunter33"]) expect(brief).not.toContain(left);
  for (const kept of ["# Shop", "before", "after", "Run it."]) expect(brief).toContain(kept);
});

it.each(["design-token", "vault-password", "my-api-key", "secret", "token"])("writes a brief that may be kept for a repository named %s", async (name) => {
  expect(hasSecret(await scan({ "README.md": "A shop." }, name))).toBe(false);
});
