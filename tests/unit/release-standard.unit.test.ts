import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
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

  it("documents an annotated, unsigned release tag", () => {
    const release = readFileSync(join(root, "RELEASE.md"), "utf8");
    expect(release).toMatch(/^\s*git tag -a vX\.Y\.Z -m vX\.Y\.Z$/m);
    expect(release).not.toMatch(/release-signers|RELEASE_SIGNING_KEY|tag -s|verify-tag/);
    expect(release).toMatch(/Release-tag\s+signing\s+is\s+not\s+required/);
    expect(existsSync(join(root, ".github/release-signers"))).toBe(false);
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
    for (const entry of pending) {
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

describe("release tag commit gate", () => {
  it.each(["signed", "unsigned", "lightweight", "wrong-commit"])(
    "binds the real %s tag to the release commit before candidate code executes",
    (scenario) => {
      const steps = workflow.jobs.prepare.steps as Array<{
        name?: string;
        run?: string;
        uses?: string;
        env?: Record<string, unknown>;
        with?: Record<string, unknown>;
      }>;
      expect(steps.some((step) => step.name === "Verify release tag signature")).toBe(false);
      const gateIndex = steps.findIndex(
        (step) => step.name === "Verify release tag points at the release commit",
      );
      expect(gateIndex, "publish prepare must bind the tag to the release commit").toBeGreaterThan(
        0,
      );
      const gate = steps[gateIndex];
      expect(gate.run).not.toContain("verify-tag");
      expect(gate.run).not.toContain("release-signers");
      expect(gate.env).toMatchObject({
        PUBLISH_TAG: "${{ steps.request.outputs.tag }}",
        EXPECTED_RELEASE_SHA: "${{ steps.ref.outputs.checkout_sha }}",
      });
      const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts[0].with?.ref).toBe("refs/heads/ci-green");
      expect(checkouts[0].with?.["fetch-depth"]).toBe(0);
      expect(gateIndex).toBeLessThan(steps.indexOf(checkouts[1]));

      const fixture = mkdtempSync(join(tmpdir(), "b2-mcp-tag-commit-"));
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
        if (scenario === "lightweight") run("git", ["-c", "tag.gpgSign=false", "tag", "v0.2.3"]);
        else if (scenario === "signed") {
          run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(fixture, "key")]);
          run("git", [
            "-c",
            "gpg.format=ssh",
            "-c",
            `user.signingkey=${join(fixture, "key")}`,
            "tag",
            "-s",
            "v0.2.3",
            "-m",
            "release",
          ]);
        } else run("git", ["-c", "tag.gpgSign=false", "tag", "-a", "v0.2.3", "-m", "release"]);

        const result = spawnSync("bash", ["-c", gate.run as string], {
          cwd: fixture,
          encoding: "utf8",
          env: {
            ...process.env,
            PUBLISH_TAG: "v0.2.3",
            EXPECTED_RELEASE_SHA: scenario === "wrong-commit" ? "0".repeat(40) : sha,
          },
        });
        // Only an annotated tag on the release commit passes; signing is not required.
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(
          scenario === "wrong-commit" || scenario === "lightweight" ? 1 : 0,
        );
        if (scenario === "lightweight")
          expect(result.stdout + result.stderr).toContain("annotated");
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
