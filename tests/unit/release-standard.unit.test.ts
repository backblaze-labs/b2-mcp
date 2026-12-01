import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { parse } from "yaml";

const root = join(__dirname, "../..");
const workflow = parse(readFileSync(join(root, ".github/workflows/publish.yml"), "utf8"));

type ChangeEntry = { kind: string; body: string };

function changeEntries(markdown: string): ChangeEntry[] {
  const entries: ChangeEntry[] = [];
  let kind = "";
  for (const line of markdown.split("\n")) {
    if (line.startsWith("### ")) kind = line.slice(4);
    else if (line.startsWith("- ")) entries.push({ kind, body: line.slice(2) });
    else if (line.startsWith("  ") && entries.length > 0) {
      entries[entries.length - 1].body += `\n${line}`;
    }
  }
  return entries;
}

describe("release preparation standard", () => {
  it("stages the refreshed deployment baselines in the release commit", () => {
    const release = readFileSync(join(root, "RELEASE.md"), "utf8");
    const command = release.match(/^\s*git add -A .*$/m)?.[0] ?? "";
    expect(command, "documented release staging command").not.toBe("");
    const fixture = mkdtempSync(join(tmpdir(), "b2-mcp-release-stage-"));
    try {
      const init = spawnSync("git", ["init", "-q"], { cwd: fixture, encoding: "utf8" });
      expect(init.status, init.stderr).toBe(0);
      mkdirSync(join(fixture, ".changes"));
      mkdirSync(join(fixture, "docs/references/deployment"), { recursive: true });
      for (const file of [
        ".changes/next.md",
        "CHANGELOG.md",
        "package.json",
        "server.json",
        "lhm.plugin.json",
        "mcpb/manifest.json",
        "docs/DEPLOY.md",
      ]) {
        if (file.startsWith("mcpb/")) mkdirSync(join(fixture, "mcpb"), { recursive: true });
        writeFileSync(join(fixture, file), "release update\n");
      }
      const guides = readdirSync(join(root, "docs/references/deployment")).filter((name) =>
        name.endsWith(".md"),
      );
      expect(guides.length).toBeGreaterThan(0);
      for (const guide of guides) {
        writeFileSync(join(fixture, "docs/references/deployment", guide), "new baseline\n");
      }
      const staged = spawnSync("bash", ["-c", command], { cwd: fixture, encoding: "utf8" });
      expect(staged.status, staged.stderr).toBe(0);
      const result = spawnSync("git", ["diff", "--cached", "--name-only"], {
        cwd: fixture,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const names = result.stdout.trim().split("\n");
      expect(names).toContain("docs/DEPLOY.md");
      for (const guide of guides) expect(names).toContain(`docs/references/deployment/${guide}`);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("signs release tags with the reviewed SSH key", () => {
    const release = readFileSync(join(root, "RELEASE.md"), "utf8");
    const command = release.match(/^\s*git -c gpg\.format=ssh .* tag -s vX\.Y\.Z .*$/m)?.[0] ?? "";
    expect(command, "documented SSH signing command").not.toBe("");
    const result = spawnSync("bash", ["-c", `git() { printf '%s\\n' "$@"; }; ${command}`], {
      encoding: "utf8",
      env: { ...process.env, RELEASE_SIGNING_KEY: "/tmp/reviewed-release-key" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "-c",
      "gpg.format=ssh",
      "-c",
      "user.signingkey=/tmp/reviewed-release-key",
      "tag",
      "-s",
      "vX.Y.Z",
      "-m",
      "vX.Y.Z",
    ]);
  });

  it("previews the explicitly selected version before the npm bump", () => {
    const release = readFileSync(join(root, "RELEASE.md"), "utf8");
    const preview = release.match(/^\s*changie batch .*--dry-run.*$/m)?.[0] ?? "";
    expect(preview, "documented standalone Changie preview command").not.toBe("");

    const result = spawnSync("bash", ["-c", `changie() { printf '%s\\n' "$@"; }; ${preview}`], {
      encoding: "utf8",
      env: { ...process.env, NEXT_VERSION: "1.2.3" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "batch",
      "v1.2.3",
      "--dry-run",
      "--allow-no-changes=false",
    ]);
  });

  it("uses Changie fragments without changing npm version selection", () => {
    const config = parse(readFileSync(join(root, ".changie.yaml"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

    expect(config.changesDir).toBe(".changes");
    expect(config.unreleasedDir).toBe("unreleased");
    expect(config.changelogPath).toBe("CHANGELOG.md");
    expect(config.versionFormat).toContain("## [{{.VersionNoPrefix}}]");
    expect(config.kinds.map((kind: { label: string }) => kind.label)).toEqual([
      "Added",
      "Changed",
      "Deprecated",
      "Removed",
      "Fixed",
      "Security",
    ]);
    expect(config.replacements ?? []).toEqual([]);
    expect(pkg.scripts.version).not.toContain("cut-changelog");
    expect(pkg.scripts.version).toContain("scripts/update-server-json-version.mjs");
  });

  it("preserves each archived release and pending entry from the pre-Changie changelog", () => {
    // Snapshot of CHANGELOG.md from the parent of the Changie migration, so the
    // comparison works in shallow checkouts and does not depend on Git history.
    const original = readFileSync(
      join(root, "tests/fixtures/release-standard/changelog-before-changie.md"),
      "utf8",
    );
    const headings = [...original.matchAll(/^## \[([\d.]+)\] - .+$/gm)];
    expect(headings).toHaveLength(6);
    const footers = original.search(/^\[Unreleased\]: /m);
    expect(footers).toBeGreaterThan(0);

    for (const [index, heading] of headings.entries()) {
      const version = heading[1];
      const end = headings[index + 1]?.index ?? footers;
      const expected = original.slice(heading.index, end).trimEnd();
      const archived = readFileSync(join(root, `.changes/v${version}.md`), "utf8")
        .replace(/\n\[[\d.]+\]: [^\n]+\s*$/, "")
        .trimEnd();
      expect(archived, `archived release v${version}`).toBe(expected);
    }

    const pending = changeEntries(
      original.slice(original.indexOf("## [Unreleased]"), headings[0].index),
    );
    expect(pending).toHaveLength(11);
    const fragmentDir = join(root, ".changes/unreleased");
    const fragments: ChangeEntry[] = readdirSync(fragmentDir)
      .filter((name) => name.endsWith(".yaml"))
      .map((name) => parse(readFileSync(join(fragmentDir, name), "utf8")) as ChangeEntry);
    const historical = new Set(headings.map((heading) => `v${heading[1]}.md`));
    const laterReleases = readdirSync(join(root, ".changes"))
      .filter((name) => /^v[\d.]+\.md$/.test(name) && !historical.has(name))
      .flatMap((name) => changeEntries(readFileSync(join(root, ".changes", name), "utf8")));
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
    const net = laterReleases.find((entry) =>
      entry.body.startsWith("Net dependency changes since v0.2.2"),
    );
    expect(net, "consolidated dependency entry").toBeDefined();
    for (const text of [
      "`@modelcontextprotocol/server` `2.0.0` → `2.4.0`",
      "`zod` `4.5.4` → `4.6.7`",
      "`3.1125.0` → `3.1156.0`",
      "`@smithy/types`",
    ]) {
      expect(net?.body, `consolidated dependency entry mentions ${text}`).toContain(text);
    }
    expect(
      laterReleases.some(
        (entry) =>
          entry.kind === "Fixed" &&
          entry.body.startsWith("`s3_copy_object` with `REPLACE`") &&
          entry.body.includes("is still permitted on `s3_copy_object`"),
      ),
      "reworded copy content-type entry",
    ).toBe(true);
    expect(
      laterReleases.some(
        (entry) =>
          entry.kind === "Security" &&
          entry.body.includes("GHSA-6qxp-vccf-f47h") &&
          entry.body.includes("`2.0.0` → `2.4.0`"),
      ),
      "Security advisory entry",
    ).toBe(true);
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
    ] as const) {
      const entry = laterReleases.find(
        (item) => item.kind === kind && item.body.startsWith(prefix),
      );
      expect(entry, prefix).toBeDefined();
      for (const text of required)
        expect(entry?.body.toLowerCase(), prefix).toContain(text.toLowerCase());
    }
    for (const entry of pending) {
      if (superseded.some((prefix) => entry.body.startsWith(prefix))) continue;
      expect(
        [...fragments, ...laterReleases].filter(
          (candidate) => candidate.kind === entry.kind && candidate.body === entry.body,
        ),
        `pending ${entry.kind} entry: ${entry.body.split("\n")[0]}`,
      ).toHaveLength(1);
    }
  });

  it("requires release milestones and preserves all fourteen gate items", () => {
    const release = readFileSync(join(root, "RELEASE.md"), "utf8");
    const contribution = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
    const template = readFileSync(join(root, ".github/PULL_REQUEST_TEMPLATE.md"), "utf8");
    const gate = release.split("## Release Gate")[1].split("## Package And Release")[0];

    expect(gate.match(/^\d+\./gm)).toHaveLength(14);
    expect(release).toContain("## Release Milestones");
    expect(release).toContain("release owner creates or selects an open `vX.Y.Z` milestone");
    expect(release).toContain(
      "Every release-bound issue and PR must carry that milestone before merge",
    );
    expect(release).toContain("Complete them or explicitly defer them to a later milestone");
    expect(release).toMatch(
      /After npm, GHCR, SBOM\/signature, GitHub Release, and directory verification\s+succeed, record the tag and evidence in the release issue, close the milestone/,
    );
    expect(contribution).toMatch(
      /Assign the PR and its linked issue to the intended release milestone/,
    );
    expect(template).toContain(
      "PR and linked issue are assigned to the intended release milestone",
    );
  });
});

describe("release tag signature gate", () => {
  it.each(["approved", "unapproved", "unsigned", "lightweight", "wrong-commit"])(
    "verifies the real %s tag before candidate code executes",
    (scenario) => {
      const steps = workflow.jobs.prepare.steps as Array<{
        name?: string;
        run?: string;
        uses?: string;
        env?: Record<string, unknown>;
        with?: Record<string, unknown>;
      }>;
      const signatureIndex = steps.findIndex(
        (step) => step.name === "Verify release tag signature",
      );
      expect(
        signatureIndex,
        "publish prepare must explicitly verify tag signatures",
      ).toBeGreaterThan(0);
      const signature = steps[signatureIndex];
      expect(signature.run).toContain("verify-tag");
      expect(signature.env).toMatchObject({
        PUBLISH_TAG: "${{ steps.request.outputs.tag }}",
        EXPECTED_RELEASE_SHA: "${{ steps.ref.outputs.checkout_sha }}",
      });
      const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts[0].with?.ref).toBe("refs/heads/ci-green");
      expect(checkouts[0].with?.["fetch-depth"]).toBe(0);
      expect(signatureIndex).toBeLessThan(steps.indexOf(checkouts[1]));

      const fixture = mkdtempSync(join(tmpdir(), "b2-mcp-tag-signature-"));
      const run = (command: string, args: string[]) => {
        const result = spawnSync(command, args, { cwd: fixture, encoding: "utf8" });
        if (result.status !== 0) throw new Error(`${command}: ${result.stderr}`);
        return result.stdout.trim();
      };
      try {
        run("git", ["init", "-b", "main"]);
        run("git", ["config", "user.email", "release@example.com"]);
        run("git", ["config", "user.name", "Release Test"]);
        run("git", ["-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "release"]);
        const sha = run("git", ["rev-parse", "HEAD"]);
        for (const name of ["approved", "unapproved"]) {
          run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(fixture, name)]);
        }
        mkdirSync(join(fixture, ".github"));
        writeFileSync(
          join(fixture, ".github/release-signers"),
          `release@example.com namespaces="git" ${readFileSync(join(fixture, "approved.pub"), "utf8")}`,
        );
        if (scenario === "unsigned")
          run("git", ["-c", "tag.gpgSign=false", "tag", "-a", "v0.2.3", "-m", "release"]);
        else if (scenario === "lightweight")
          run("git", ["-c", "tag.gpgSign=false", "tag", "v0.2.3"]);
        else
          run("git", [
            "-c",
            "gpg.format=ssh",
            "-c",
            `user.signingkey=${join(fixture, scenario === "unapproved" ? "unapproved" : "approved")}`,
            "tag",
            "-s",
            "v0.2.3",
            "-m",
            "release",
          ]);

        const result = spawnSync("bash", ["-c", signature.run as string], {
          cwd: fixture,
          encoding: "utf8",
          env: {
            ...process.env,
            PUBLISH_TAG: "v0.2.3",
            EXPECTED_RELEASE_SHA: scenario === "wrong-commit" ? "0".repeat(40) : sha,
          },
        });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(
          scenario === "approved" ? 0 : 1,
        );
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
