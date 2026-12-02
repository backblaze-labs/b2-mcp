import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function entries(markdown) {
  const result = [];
  let kind = "";
  for (const line of markdown.split("\n")) {
    if (line.startsWith("### ")) kind = line.slice(4);
    else if (line.startsWith("- ")) result.push({ kind, body: line.slice(2) });
    else if (line.startsWith("  ") && result.length) result[result.length - 1].body += `\n${line}`;
  }
  return result;
}

test("Changie reproduces the committed changelog and preserves migrated entries", () => {
  const fixture = mkdtempSync(join(tmpdir(), "b2-mcp-changie-"));
  const changie = (...args) => {
    const result = spawnSync("changie", args, { cwd: fixture, encoding: "utf8" });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  try {
    cpSync(join(root, ".changie.yaml"), join(fixture, ".changie.yaml"));
    cpSync(join(root, ".changes"), join(fixture, ".changes"), { recursive: true });
    const committed = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const generated = changie("merge", "--dry-run");
    assert.ok(generated === committed, "Changie output must match the committed changelog");

    const original = readFileSync(
      join(root, "tests/fixtures/release-standard/changelog-before-changie.md"),
      "utf8",
    );
    const headings = [...original.matchAll(/^## \[([\d.]+)\] - .+$/gm)];
    assert.equal(headings.length, 6);
    const footers = original.search(/^\[Unreleased\]: /m);
    assert.ok(footers > 0);
    for (const [index, heading] of headings.entries()) {
      const expected = original
        .slice(heading.index, headings[index + 1]?.index ?? footers)
        .trimEnd();
      assert.ok(generated.includes(expected), `archived release v${heading[1]} was altered`);
    }
    const historicalFooters = original.match(/^\[[\d.]+\]: .+$/gm) ?? [];
    assert.equal(historicalFooters.length, 6);
    const generatedLines = generated.split("\n");
    for (const footer of historicalFooters) {
      assert.equal(
        generatedLines.filter((line) => line === footer).length,
        1,
        `historical release footer was omitted or altered: ${footer}`,
      );
    }

    const pending = entries(original.slice(original.indexOf("## [Unreleased]"), headings[0].index));
    assert.equal(pending.length, 11);
    if (readdirSync(join(fixture, ".changes/unreleased")).some((name) => name.endsWith(".yaml"))) {
      changie("batch", "v999999.0.0", "--allow-no-changes=false");
    }
    const batched = entries(changie("merge", "--dry-run"));
    // These per-PR dependency entries were collapsed into one net v0.2.3 entry.
    const superseded = [
      "Consolidated the open Dependabot updates",
      "Bumped the AWS SDK group",
      "Bumped `@modelcontextprotocol/server` `2.0.0` → `2.2.0`",
      "Bumped dev and build tooling",
      "Patched transitive dev-toolchain advisories", // reworded: retired exception dropped
      "`s3_copy_object` with `REPLACE`", // reworded: put_object also permits omitted contentType
    ];
    // The skip list above must not let these consolidated entries be deleted.
    const net = batched.find((c) => c.body.startsWith("Net dependency changes since v0.2.2"));
    assert.ok(net, "consolidated dependency entry is missing");
    for (const text of [
      "`@modelcontextprotocol/server` `2.0.0` → `2.4.0`",
      "`zod` `4.5.4` → `4.6.7`",
      "`3.1125.0` → `3.1156.0`",
      "`@smithy/types`",
    ]) {
      assert.ok(net.body.includes(text), `consolidated dependency entry lost ${text}`);
    }
    assert.ok(
      batched.some(
        (c) =>
          c.kind === "Fixed" &&
          c.body.startsWith("`s3_copy_object` with `REPLACE`") &&
          c.body.includes("is still permitted on `s3_copy_object`"),
      ),
      "reworded copy content-type entry is missing",
    );
    assert.ok(
      batched.some(
        (c) =>
          c.kind === "Security" &&
          c.body.includes("GHSA-6qxp-vccf-f47h") &&
          c.body.includes("`2.0.0` → `2.4.0`"),
      ),
      "Security advisory entry is missing",
    );
    for (const [kind, prefix, required] of [
      [
        "Security",
        "Patched transitive dev-toolchain advisories",
        [
          "`cross-spawn`",
          "7.1.2",
          "#640",
          "`tools/mutation`",
          "`brace-expansion`",
          "`proxy-addr`",
          "`smol-toml`",
          "`source-map-js`",
          "`sharp`",
          "root",
          "`deploy/customer-hosted`",
          "#481",
        ],
      ],
      [
        "Changed",
        "**Breaking:** Presigned uploads now bind",
        [
          "Content-Type",
          "`curl -T`",
          "Results include `requiredHeaders`; send them exactly as returned.",
          "#567",
        ],
      ],
      ["Changed", "Tool input is now capped", ["10,000 elements", "3,332", "3,333", "#525"]],
    ]) {
      const entry = batched.find((item) => item.kind === kind && item.body.startsWith(prefix));
      assert.ok(entry, `${prefix} entry is missing`);
      for (const text of required)
        assert.ok(entry.body.toLowerCase().includes(text.toLowerCase()), `${prefix} lost ${text}`);
    }
    for (const entry of pending) {
      if (superseded.some((prefix) => entry.body.startsWith(prefix))) continue;
      assert.ok(
        batched.some((candidate) => candidate.kind === entry.kind && candidate.body === entry.body),
        `migrated ${entry.kind} entry was omitted or altered: ${entry.body.split("\n")[0]}`,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
