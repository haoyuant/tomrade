import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LinkedPathError, refuseLinks, refuseLinksOut, writeFileAtomic } from "@tomradex/contracts";

// Not the real path: on macOS the temporary folder itself lies behind a link, and that is nobody's fault.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-links-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir);
  return dir;
};
const linkDir = (to: string, at: string) => fs.symlinkSync(to, at, "junction");

describe("a temporary file that is there already", () => {
  it.skipIf(process.platform === "win32")("is made anew when it is a link, and what it leads to stays as it is", () => {
    const dir = tmp("p");
    const outside = path.join(tmp("outside"), "keep.txt");
    fs.writeFileSync(outside, "keep");
    const nowhere = path.join(path.dirname(outside), "nowhere.txt");
    for (const [file, to] of [["a.json", outside], ["b.json", nowhere]] as const) {
      fs.symlinkSync(to, path.join(dir, `${file}.tmp`));
      writeFileAtomic(path.join(dir, file), "new");
      expect(fs.readFileSync(path.join(dir, file), "utf8")).toBe("new");
      expect(fs.lstatSync(path.join(dir, file)).isSymbolicLink()).toBe(false);
    }
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
    expect(fs.existsSync(nowhere)).toBe(false);
  });

  it("is taken over when a crash left it", () => {
    const file = path.join(tmp("p"), "a.json");
    fs.writeFileSync(`${file}.tmp`, "half of a longer one");
    writeFileAtomic(file, "new", { mode: 0o600 });
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("a link on the way", () => {
  it("is refused wherever it leads, but not above the folder asked about", () => {
    const dir = tmp("p");
    fs.mkdirSync(path.join(dir, "real", "deep"), { recursive: true });
    linkDir(path.join(dir, "real"), path.join(dir, "link"));
    const front = path.join(root, `front-${n++}`);
    linkDir(dir, front);
    expect(() => refuseLinks(dir, path.join(dir, "real", "deep", "not-there-yet"))).not.toThrow();
    expect(() => refuseLinks(front, path.join(front, "real", "deep"))).not.toThrow();
    expect(() => refuseLinks(dir, path.join(dir, "link", "deep"))).toThrow(LinkedPathError);
  });

  it("is let through by the softer check only while it stays in the folder", () => {
    const dir = tmp("p");
    const outside = tmp("outside");
    fs.mkdirSync(path.join(dir, "docs", "adr"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
    linkDir(path.join(dir, "docs"), path.join(dir, "in"));
    linkDir(outside, path.join(dir, "out"));
    linkDir(outside, path.join(dir, "docs", "adr", "out"));
    linkDir(path.join(dir, ".git", "hooks"), path.join(dir, "hooks"));
    linkDir(path.join(root, "nowhere"), path.join(dir, "gone"));
    expect(() => refuseLinksOut(dir, path.join(dir, "in", "adr", "0001.md"))).not.toThrow();
    for (const at of ["out/x", "in/adr/out/x", "hooks/pre-commit", "gone/x"]) expect(() => refuseLinksOut(dir, path.join(dir, at)), at).toThrow(LinkedPathError);
  });
});
