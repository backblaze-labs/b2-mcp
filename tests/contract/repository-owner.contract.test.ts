import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./support";

describe("repository owner metadata", () => {
  it("uses the current owner in repository URLs outside historical release records", () => {
    const staleUrl = ["github.com", "backblaze-labs", "b2-mcp"].join("/");
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter(Boolean)
      .filter(
        (file) =>
          file !== "CHANGELOG.md" &&
          !file.startsWith(".changes/") &&
          !file.startsWith("tests/fixtures/release-standard/"),
      );
    const stale = files.filter((file) => readFileSync(join(root, file), "utf8").includes(staleUrl));
    expect(stale).toEqual([]);
  });

  it("publishes the current repository URLs in package and server metadata", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const server = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));
    expect(pkg.repository.url).toBe("git+https://github.com/Backblaze/b2-mcp.git");
    expect(pkg.homepage).toBe("https://github.com/Backblaze/b2-mcp#readme");
    expect(pkg.bugs.url).toBe("https://github.com/Backblaze/b2-mcp/issues");
    expect(server.repository.url).toBe("https://github.com/Backblaze/b2-mcp");
  });
});
