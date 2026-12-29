import { describe, expect, it } from "vitest";
import { shownRemote } from "@tomradex/git";

describe("a remote as it is shown", () => {
  it.each([
    ["https://github.com/me/app.git", "https://github.com/me/app.git"],
    ["https://me:SECRET@github.com/me/app", "https://github.com/me/app"],
    ["https://me@corp.example:SECRET@host.example/x", "https://host.example/x"],
    ["https://me:SEC/RET@host.example/x", "https://host.example/x"],
    ["https://host.example:8443/@me/app", "https://host.example:8443/@me/app"],
    ["https://evil.example/x@github.com/me/app", "https://evil.example/x@github.com/me/app"],
    ["https://host.example/x?u=a@b&token=SECRET", "https://host.example/x"],
    [" \u200bhttps://me:SECRET@host.example/x", "https://host.example/x"],
    ["ssh://git@host.example:22/x", "ssh://git@host.example:22/x"],
    ["ssh://git:SECRET@host.example/x", "ssh://host.example/x"],
    ["git@github.com:me/app.git", "git@github.com:me/app.git"],
    ["SECRET@github.com:me/app.git", "github.com:me/app.git"],
    ["me:SECRET@host.example:me/app", "host.example:me/app"],
    ["nas:/srv/git/app.git", "nas:/srv/git/app.git"],
    ["me:SECRET@github.com/me/app.git", "github.com/me/app.git"],
    ["//me:SECRET@host.example/x", "//host.example/x"],
    ["https//me:SECRET@host.example/x", "https:…"],
    ["//server/share/app.git", "//server/share/app.git"],
    ["https:/me:SECRET@host.example/x", "https:…"],
    ["ext::sh -c SECRET", "ext:…"],
    ["C:\\\\repos\\\\app.git", "C:\\\\repos\\\\app.git"],
    ["/srv/git/app.git", "/srv/git/app.git"]
  ])("%s", (remote, shown) => expect(shownRemote(remote)).toBe(shown));
});
