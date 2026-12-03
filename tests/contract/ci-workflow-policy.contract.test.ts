import { readFileSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import { parse as parseWorkflowYaml } from "yaml";
import { root } from "./support";

const nodeRequire = createRequire(__filename);
const { workflowJobBlock, workflowJobBlocks, yamlMappingForKey, yamlValuesForKey } = nodeRequire(
  "../../scripts/lib/workflow-yaml.cjs",
) as {
  workflowJobBlock: (text: string, jobName: string) => string | null;
  workflowJobBlocks: (text: string) => Array<{ name: string; block: string }>;
  yamlMappingForKey: (text: string, key: string) => Record<string, string | string[]> | null;
  yamlValuesForKey: (text: string, key: string) => Array<string | string[]>;
};

const pnpmSetupCommand =
  "npm install --global \"pnpm@$(node -p \"require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]\")\"";
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  packageManager?: string;
  scripts?: Record<string, string>;
};
const prTemplate = readFileSync(join(root, ".github/PULL_REQUEST_TEMPLATE.md"), "utf8");
const branchProtection = JSON.parse(
  readFileSync(join(root, ".github/branch-protection-main.json"), "utf8"),
) as {
  required_status_checks?: { strict?: boolean; contexts?: string[] };
  required_pull_request_reviews?: {
    dismiss_stale_reviews?: boolean;
    require_code_owner_reviews?: boolean;
    required_approving_review_count?: number;
  };
  allow_force_pushes?: boolean;
};
const workflowPaths = [
  ".github/workflows/test.yml",
  ".github/workflows/contract.yml",
  ".github/workflows/smoke.yml",
  ".github/workflows/evals.yml",
  ".github/workflows/publish.yml",
  ".github/workflows/docs.yml",
];
const requiredJobNames = [
  "format/lint/typecheck",
  "docs/spelling/links",
  "unit/coverage",
  "reliability/resilience",
  "MCP contract",
  "modern and legacy protocol/transport",
  "observability/logging behavior",
  "package install smoke",
  "runtime engine floor",
  "production dependency audit",
  "package budget",
  "Vercel build output scan",
  "container image",
  "supply-chain audit",
  "CodeQL/workflow security",
  "slow/lifecycle",
  "cross-platform minimum",
];

const topLevelMappingEntry = (key: string, childKey: string, value: string) =>
  new RegExp(
    `^${key}:\\s*\\n(?:\\s*#.*\\n)*\\s+${childKey}:\\s*${value.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    )}\\s*$`,
    "m",
  );

function workflowStepBlock(text: string, stepName: string): string {
  const marker = `- name: ${stepName}`;
  const start = text.indexOf(marker);
  if (start === -1) return "";
  const next = text.indexOf("\n      - name:", start + marker.length);
  return text.slice(start, next === -1 ? undefined : next);
}

describe("CI workflow policy", () => {
  const ci = readFileSync(join(root, ".github/workflows/test.yml"), "utf8");
  const evals = readFileSync(join(root, ".github/workflows/evals.yml"), "utf8");
  const publish = readFileSync(join(root, ".github/workflows/publish.yml"), "utf8");
  const qualityKeeper = readFileSync(join(root, ".github/workflows/quality-keeper.yml"), "utf8");

  function workflowJob(name: string): string {
    const job = workflowJobBlock(ci, name);
    if (!job) throw new Error(`Workflow job not found: ${name}`);
    return job;
  }

  it("defaults workflow permissions to read-only contents and cancels superseded PRs", () => {
    const permissions = yamlMappingForKey(ci, "permissions");
    expect(permissions).toMatchObject({ contents: "read" });
    expect(permissions).not.toHaveProperty("actions");
    expect(ci).toContain(
      "group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
    );
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  type QkStep = {
    name?: string;
    id?: string;
    uses?: string;
    run?: string;
    if?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    "working-directory"?: string;
  };
  type QkJob = {
    if?: string;
    needs?: string;
    env?: Record<string, string>;
    permissions: Record<string, string>;
    outputs?: Record<string, string>;
    steps: QkStep[];
    "continue-on-error"?: boolean;
    concurrency?: { group: string; "cancel-in-progress": boolean };
  };
  type QkWorkflow = {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    env?: Record<string, string>;
    jobs: Record<string, QkJob>;
  };

  const parsedQk = parseWorkflowYaml(qualityKeeper) as QkWorkflow;

  function assertPublicQkBoundary(document: QkWorkflow): void {
    expect(Object.keys(document.on).sort()).toEqual(["pull_request", "workflow_run"]);
    expect(document.on.pull_request).toEqual({
      types: ["opened", "synchronize", "reopened", "ready_for_review"],
    });
    expect(document.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"] });
    expect(document.permissions).toEqual({});
    expect(document.env).toBeUndefined();
    expect(Object.keys(document.jobs).sort()).toEqual(["quality-keeper", "report"]);
    const inspection = document.jobs["quality-keeper"]!;
    const report = document.jobs.report!;
    expect(inspection.if).toBeUndefined();
    expect(inspection.env).toBeUndefined();
    expect(inspection.permissions).toEqual({ contents: "read", actions: "read" });
    expect(report.permissions).toEqual({
      contents: "read",
      actions: "read",
      "pull-requests": "write",
    });
    expect(report.env).toBeUndefined();
    expect(report.needs).toBe("quality-keeper");
    expect(report.if).toContain("needs.quality-keeper.outputs.has_report == 'true'");
    expect(report.if).toContain("github.event_name == 'workflow_run'");
    expect(report.if).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(report.if).toContain("github.actor != 'dependabot[bot]'");
    expect(report.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(report.concurrency?.group).toContain("needs.quality-keeper.outputs.pr_number");

    const trustedCheckout = inspection.steps.find((step) => step.name === "Checkout trusted QK")!;
    const targetIndex = inspection.steps.findIndex(
      (step) => step.name === "Checkout metadata subject",
    );
    const installIndex = inspection.steps.findIndex((step) => step.name === "Install trusted QK");
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(targetIndex).toBeGreaterThan(installIndex);
    const targetCheckout = inspection.steps[targetIndex]!;
    expect(targetCheckout.with).toMatchObject({
      repository: "${{ steps.subject.outputs.source_repository }}",
      ref: "${{ steps.subject.outputs.revision }}",
      path: ".qk-target",
      "persist-credentials": false,
      submodules: false,
      lfs: false,
    });
    expect(targetCheckout.with).not.toHaveProperty("token");
    expect(trustedCheckout.with).toMatchObject({
      repository: "backblaze-labs/quality-keeper",
      path: ".qk-tool",
      token: "${{ secrets.QK_INSTALL_TOKEN }}",
    });
    const qkPin = trustedCheckout.with?.ref;
    expect(qkPin).toMatch(/^[a-f0-9]{40}$/);
    const publisherCheckouts = report.steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(publisherCheckouts).toHaveLength(1);
    expect(publisherCheckouts[0]!.with).toMatchObject({
      repository: "backblaze-labs/quality-keeper",
      ref: qkPin,
      path: ".qk-tool",
    });

    for (const job of [inspection, report]) {
      expect(job["continue-on-error"]).toBe(true);
      for (const step of job.steps) {
        expect(step["working-directory"]).toBeUndefined();
        if (step.uses?.startsWith("actions/checkout@")) {
          expect(step.with?.["persist-credentials"]).toBe(false);
        }
        expect(step.run ?? "").not.toMatch(
          /\b(?:pnpm|npm|npx|pytest|nox|gradlew|make)(?:\s|$)|\bgo\s+test\b/,
        );
        if (step.run?.includes(".qk-target")) {
          expect(step.id).toBe("inventory");
          expect(step.run.match(/.*\.qk-target.*/g)).toEqual([
            '  --repo "$GITHUB_WORKSPACE/.qk-target" --repository "$GITHUB_REPOSITORY" \\',
          ]);
        }
      }
      const install = job.steps.find((step) => step.name?.startsWith("Install trusted"))!;
      expect(install.run).toContain(
        'uv sync --frozen --no-dev --project "$GITHUB_WORKSPACE/.qk-tool"',
      );
      expect(install.env?.UV_PROJECT_ENVIRONMENT).toBe("${{ runner.temp }}/qk-env");
    }
    expect(inspection.outputs).toEqual({
      has_report: "${{ steps.inventory.outputs.has_report }}",
      pr_number: "${{ steps.subject.outputs.pr_number }}",
    });
    const inventory = inspection.steps.find((step) => step.id === "inventory")!;
    expect(inventory.env).toMatchObject({ SUBJECT_SHA: "${{ steps.subject.outputs.revision }}" });
    const publisher = report.steps.find(
      (step) => step.name === "Publish scoped advisory for the current PR revision",
    )!;
    expect(publisher.env).toEqual({
      GITHUB_TOKEN: "${{ github.token }}",
      PR_NUMBER: "${{ needs.quality-keeper.outputs.pr_number }}",
    });
    expect(publisher.run).toContain('--repository "$GITHUB_REPOSITORY" --pr-number "$PR_NUMBER"');
    const allRuns = [...inspection.steps, ...report.steps].map((step) => step.run ?? "").join("\n");
    expect([...allRuns.matchAll(/\/quality-keeper"\s+([\w-]+)/g)].map((match) => match[1])).toEqual(
      ["advisory-subject", "advisory-inventory", "advisory-comment"],
    );
    expect(JSON.stringify(document)).not.toMatch(
      /QK_APP_PRIVATE_KEY|"secrets":"inherit"|include-expensive|private-reusable/,
    );
    const nativeReports = inspection.steps.find((step) => step.id === "native_reports")!;
    expect(inventory.env?.GITHUB_TOKEN).toBe("${{ github.token }}");
    expect(inventory.run).toContain('--archives-dir "$RUNNER_TEMP/qk-native-archives"');
    expect(inventory.run).toContain('--native-context "$RUNNER_TEMP/qk-subject.json"');
    expect(inventory.run).toContain("--verify-native-provider");
    expect(inventory.run).not.toMatch(/--reports-dir|--report-run-id|--report-run-attempt/);
    expect(nativeReports.with).toMatchObject({
      "artifact-ids": "${{ steps.subject.outputs.artifact_ids }}",
      "run-id": "${{ steps.subject.outputs.run_id }}",
      "merge-multiple": false,
      "skip-decompress": true,
      path: "${{ runner.temp }}/qk-native-archives",
    });
    const output = inspection.steps.find((step) => step.name === "Preserve advisory outputs")!;
    expect(output.with?.path).toBe("${{ runner.temp }}/qk-advisory/");
    const input = report.steps.find((step) => step.name === "Download generated advisory only")!;
    expect(input.with?.name).toBe("qk-metadata-advisory");
    expect(input.with).not.toHaveProperty("artifact-ids");
    const unavailable = inspection.steps.find(
      (step) => step.name === "Report unavailable setup honestly",
    )!;
    expect(unavailable.if).toBe("always() && steps.inventory.outputs.has_report != 'true'");
    expect(unavailable.run).toContain("private_qk_access_unavailable");
    expect(unavailable.run).toContain("Testing declarations, execution and coverage are unknown");
  }

  it("keeps public QK metadata-only on every PR with separate trusted publication", () => {
    assertPublicQkBoundary(parsedQk);
  });

  it.each([
    [
      "automatic native decompression",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.steps.find((step) => step.id === "native_reports")!.with![
          "skip-decompress"
        ] = false;
      },
    ],
    [
      "missing native context",
      (copy: QkWorkflow) => {
        const step = copy.jobs["quality-keeper"]!.steps.find((step) => step.id === "inventory")!;
        step.run = step.run!.replace('--native-context "$RUNNER_TEMP/qk-subject.json"', "");
      },
    ],
    [
      "missing provider verification",
      (copy: QkWorkflow) => {
        const step = copy.jobs["quality-keeper"]!.steps.find((step) => step.id === "inventory")!;
        step.run = step.run!.replace("--verify-native-provider", "");
      },
    ],
    [
      "write-capable inspection",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.permissions.contents = "write";
      },
    ],
    [
      "draft filtering",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.if = "github.event.pull_request.draft == false";
      },
    ],
    [
      "target checkout in publisher",
      (copy: QkWorkflow) => {
        copy.jobs.report!.steps[0]!.with!.repository = "${{ github.repository }}";
      },
    ],
    [
      "persisted target credentials",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.steps.find((step) => step.with?.path === ".qk-target")!.with![
          "persist-credentials"
        ] = true;
      },
    ],
    [
      "target test command",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.steps.push({ run: "pnpm test" });
      },
    ],
    [
      "bare target test command",
      (copy: QkWorkflow) => {
        copy.jobs["quality-keeper"]!.steps.push({ run: "pytest" });
      },
    ],
    [
      "full source assessment",
      (copy: QkWorkflow) => {
        const step = copy.jobs["quality-keeper"]!.steps.find(
          (candidate) => candidate.id === "inventory",
        )!;
        step.run = step.run!.replace("advisory-inventory", "assess");
      },
    ],
    [
      "target working directory",
      (copy: QkWorkflow) => {
        copy.jobs.report!.steps[0]!["working-directory"] = ".qk-target";
      },
    ],
    [
      "secrets inheritance",
      (copy: QkWorkflow) => {
        Object.assign(copy.jobs.report!, { secrets: "inherit" });
      },
    ],
  ])("rejects public QK policy drift: %s", (_label, mutate) => {
    const copy = structuredClone(parsedQk);
    (mutate as (workflow: QkWorkflow) => void)(copy);
    expect(() => assertPublicQkBoundary(copy)).toThrow();
  });

  it("exposes stable required check names", () => {
    for (const name of requiredJobNames) {
      expect(ci).toContain(`name: ${name}`);
    }
  });

  it("documents branch protection with the exact required check names", () => {
    expect(branchProtection.required_status_checks?.strict).toBe(true);
    expect(branchProtection.required_status_checks?.contexts).toEqual(requiredJobNames);
    expect(
      branchProtection.required_pull_request_reviews?.required_approving_review_count,
    ).toBeGreaterThanOrEqual(1);
    expect(branchProtection.required_pull_request_reviews?.dismiss_stale_reviews).toBe(true);
    expect(branchProtection.required_pull_request_reviews?.require_code_owner_reviews).toBe(true);
    expect(branchProtection.allow_force_pushes).toBe(false);
    for (const name of requiredJobNames) {
      expect(prTemplate).toContain(`- [ ] \`${name}\``);
    }
  });

  it("gates the owned ci-green marker on all required Phase 1 evidence jobs", () => {
    const markGreen = workflowJob("mark-green");
    for (const required of [
      "format-lint-typecheck",
      "docs-spelling-links",
      "unit-coverage",
      "reliability-resilience",
      "mcp-contract",
      "protocol-transport",
      "observability-logging",
      "package-install-smoke",
      "runtime-engine-floor",
      "production-dependency-audit",
      "package-budget",
      "vercel-build-output",
      "container-image",
      "supply-chain-audit",
      "codeql-workflow-security",
      "slow-lifecycle",
      "cross-platform-minimum",
    ]) {
      expect(markGreen).toContain(required);
    }
    expect(markGreen).toContain("github.ref == 'refs/heads/main'");
    expect(markGreen).toContain("github.event_name == 'push'");
    expect(markGreen).toContain("Advanced owned ci-green marker");
  });

  it("requires every ci-green dependency in branch protection", () => {
    const contexts = branchProtection.required_status_checks?.contexts ?? [];
    const markGreen = workflowJob("mark-green");
    const needs = yamlValuesForKey(markGreen, "needs").find(Array.isArray) as string[] | undefined;
    expect(needs).toBeDefined();

    for (const jobId of needs ?? []) {
      const job = workflowJob(jobId);
      const jobName = job.match(/^\s+name:\s*(.+)$/m)?.[1]?.trim();
      expect(jobName, `${jobId} must declare a stable check name`).toBeTruthy();
      expect(contexts, `${jobId} (${jobName}) must be required by branch protection`).toContain(
        jobName,
      );
    }
  });

  it("runs the same local verify entry point in the primary quality job", () => {
    const qualityJob = workflowJob("format-lint-typecheck");
    expect(qualityJob).toContain("node-version: 22.23.1");
    expect(qualityJob).not.toContain("actions/setup-python");
    expect(packageJson.scripts?.["validate:skills"]).toBe("node scripts/validate-pack.mjs");
    expect(packageJson.scripts?.["check:doc-examples"]).toBe("node scripts/check-doc-examples.mjs");
    expect(packageJson.scripts?.["check:deployment-contracts"]).toBe(
      "node scripts/check-deployment-contracts.mjs",
    );
    expect(qualityJob).toContain("pnpm run verify");
    expect(packageJson.scripts?.verify).toContain("pnpm run check:doc-examples");
    expect(packageJson.scripts?.verify).toContain("pnpm run check:deployment-contracts");
    expect(packageJson.scripts?.verify).not.toContain("pnpm run test:coverage");
    expect(qualityJob).not.toContain("pnpm run test:coverage");
    expect(qualityJob).toContain("primary-verify-reports");
    expect(qualityJob).not.toContain("coverage/**");
  });

  it("keeps docs, coverage, contract, protocol, observability, package, audit, and slow gates distinct", () => {
    const docsJob = workflowJob("docs-spelling-links");
    const coverageJob = workflowJob("unit-coverage-matrix");
    const coverageAggregateJob = workflowJob("unit-coverage");
    const reliabilityJob = workflowJob("reliability-resilience");
    const contractJob = workflowJob("mcp-contract");
    const protocolJob = workflowJob("protocol-transport");
    const observabilityJob = workflowJob("observability-logging");
    const packageJob = workflowJob("package-install-smoke");
    const runtimeFloorJob = workflowJob("runtime-engine-floor");
    const auditJob = workflowJob("production-dependency-audit-matrix");
    const auditAggregateJob = workflowJob("production-dependency-audit");
    const budgetJob = workflowJob("package-budget");
    const vercelBuildJob = workflowJob("vercel-build-output");
    const containerJob = workflowJob("container-image");
    const slowJob = workflowJob("slow-lifecycle");
    const crossPlatformMatrixJob = workflowJob("cross-platform-minimum-matrix");
    const crossPlatformAggregateJob = workflowJob("cross-platform-minimum");

    expect(docsJob).toContain("pnpm run lint:docs");
    expect(docsJob).not.toContain("pnpm run lint:tsdoc");
    expect(docsJob).toContain("pnpm run spell");
    expect(docsJob).toContain("pnpm run lint:links");
    expect(coverageJob).toContain("node-version: [22.23.1, 24, 26]");
    expect(coverageJob).toContain("pnpm run test:coverage");
    expect(coverageJob).toContain("coverage/**");
    expect(coverageJob).toContain("retention-days: 7");
    expect(coverageAggregateJob).toContain("name: unit/coverage");
    expect(coverageAggregateJob).toContain("needs: unit-coverage-matrix");
    expect(reliabilityJob).toContain("pnpm run test:reliability");
    expect(reliabilityJob).toContain("reports/junit/reliability.xml");
    expect(reliabilityJob).toContain("reports/vitest/reliability.json");
    expect(contractJob).toContain("pnpm run test:contract");
    expect(contractJob).toContain("docs/generated/tool-profile-contract.json");
    expect(protocolJob).toContain("pnpm run test:protocol");
    expect(protocolJob).toContain("protocol-*.json");
    expect(observabilityJob).toContain("name: observability/logging behavior");
    expect(observabilityJob).toContain("pnpm run test:observability");
    expect(observabilityJob).toContain("reports/junit/observability.xml");
    expect(observabilityJob).toContain("reports/vitest/observability.json");
    expect(packageJob).toContain("pnpm run test:package");
    expect(packageJob).toContain("npm-pack-manifest.json");
    expect(packageJob).toContain("runtime-floor-pack.json");
    expect(packageJob).toContain("reports/package/floor/*.tgz");
    expect(runtimeFloorJob).toContain("name: runtime engine floor");
    expect(runtimeFloorJob).toContain("needs: package-install-smoke");
    expect(runtimeFloorJob).toContain("node-version: 22.22.2");
    expect(runtimeFloorJob).toContain(
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
    );
    expect(runtimeFloorJob).toContain("find reports/package-install-smoke -name '*.tgz'");
    expect(runtimeFloorJob).toContain(
      'node scripts/packed-consumer-smoke.mjs --tarball "$tarball"',
    );
    expect(runtimeFloorJob).not.toContain("pnpm install");
    expect(runtimeFloorJob).not.toContain("pnpm/action-setup");
    expect(auditJob).toContain("node-version: [22.23.1, 24, 26]");
    expect(auditJob).toContain("node scripts/production-security-gate.mjs");
    expect(auditAggregateJob).toContain("name: production dependency audit");
    expect(auditAggregateJob).toContain("needs: production-dependency-audit-matrix");
    expect(budgetJob).toContain("pnpm run check:package-budget");
    expect(budgetJob).toContain("reports/package-budget/");
    expect(vercelBuildJob).toContain("name: Vercel build output scan");
    expect(vercelBuildJob).toContain("pnpm run typecheck");
    expect(vercelBuildJob).toContain("pnpm run build");
    expect(vercelBuildJob).toContain("node scripts/print-vercel-build-canaries.mjs");
    expect(vercelBuildJob).toContain("pnpm run prepare:vercel-local-build");
    expect(vercelBuildJob).toContain("pnpm run build:vercel-local");
    expect(vercelBuildJob).not.toContain("pnpm dlx vercel");
    expect(vercelBuildJob).toContain("pnpm run check:vercel-build-output");
    expect(vercelBuildJob).toContain(
      "pnpm run audit:supply-chain:denylist --artifacts-dir .vercel/output",
    );
    expect(vercelBuildJob).toContain('VERCEL_TOKEN: ""');
    expect(vercelBuildJob).toContain("reports/vercel-build-output/");
    expect(vercelBuildJob).not.toContain(".vercel/output/functions/**/.vc-config.json");
    expect(containerJob).toContain("name: container image");
    expect(containerJob).toContain(
      'node scripts/smoke-container-image.mjs --build --image "b2-mcp:${GITHUB_SHA}"',
    );
    expect(slowJob).toContain("timeout-minutes: 20");
    expect(slowJob).toContain("VITEST_MAX_WORKERS: 1");
    expect(slowJob).toContain("pnpm run test:slow -- --maxWorkers=1");
    expect(crossPlatformAggregateJob).toContain("name: cross-platform minimum");
    expect(crossPlatformMatrixJob).toContain("name: cross-platform minimum / ${{ matrix.os }}");
    expect(crossPlatformAggregateJob).toContain("needs: cross-platform-minimum-matrix");
  });

  it("publishes a compact conformance summary with protocol and budget evidence", () => {
    const summaryJob = workflowJob("conformance-summary");
    expect(summaryJob).toContain("Modern MCP protocol | 2026-07-28");
    expect(summaryJob).toContain(
      "Legacy MCP fallback | 2025-era stateless initialize compatibility",
    );
    expect(summaryJob).toContain(
      "Observability logging | Structured lifecycle, warning, failure, redaction, and stream-separation canaries",
    );
    expect(summaryJob).toContain("Linux deterministic Node matrix | 22.23.1, 24, 26");
    expect(summaryJob).toContain("Deterministic dependency failures | B2/S3/OAuth outage suite");
    expect(summaryJob).toContain("Runtime engine floor | Node.js 22.22.2 package install smoke");
    expect(summaryJob).toContain("Package budget metrics | Uploaded as package-budget artifact");
    expect(summaryJob).toContain("Vercel adapter budget | Uploaded as vercel-bundle artifact path");
    expect(summaryJob).toContain("Vercel build output | Real Vercel build plus leak scan");
    expect(summaryJob).toContain("Container image | Docker build plus HTTP health/readiness smoke");
  });

  it("does not persist checkout credentials in pull-request jobs that run repo code", () => {
    for (const { name, block } of workflowJobBlocks(ci)) {
      if (!block.includes("actions/checkout@")) continue;
      if (/github\.event_name\s*==\s*'push'/.test(block)) continue;
      if (!/\b(pnpm|node scripts\/|npm)\b/.test(block)) continue;

      const checkoutSteps = block
        .split(/(?=^\s+- uses: actions\/checkout@)/m)
        .filter((step) => step.includes("actions/checkout@"));
      for (const step of checkoutSteps) {
        expect(step, `${name} must not persist checkout credentials`).toMatch(
          /persist-credentials:\s*false/,
        );
      }
    }
  });

  it("sets up pinned pnpm before any workflow job uses pnpm", () => {
    expect(packageJson.packageManager).toBe(
      "pnpm@11.20.0+sha256.34e198cb1e43237517ecedfd31f9ae26a6c0a3e5366ce58a2d05f4b21fb5f19a",
    );

    for (const relativePath of workflowPaths) {
      const workflow = readFileSync(join(root, relativePath), "utf8");
      for (const { name, block } of workflowJobBlocks(workflow)) {
        const usesPnpm =
          block.includes("cache: pnpm") ||
          /\bpnpm install\b/.test(block) ||
          /\bpnpm run\b/.test(block);
        if (!usesPnpm) continue;

        const setupIndex = block.indexOf(pnpmSetupCommand);
        const setupNodeIndex = block.indexOf("actions/setup-node");
        expect(
          setupIndex,
          `${relativePath}:${name} must install pnpm from packageManager`,
        ).toBeGreaterThan(-1);
        expect(block, `${relativePath}:${name} must not use pnpm/action-setup`).not.toContain(
          "pnpm/action-setup",
        );
        expect(
          setupIndex,
          `${relativePath}:${name} pnpm setup must precede setup-node`,
        ).toBeLessThan(setupNodeIndex);
      }
    }
  });

  it("runs pinned CodeQL and workflow security analysis", () => {
    const workflowSecurity = workflowJob("codeql-workflow-security");

    expect(workflowSecurity).toContain("name: CodeQL/workflow security");
    expect(workflowSecurity).toContain("actions: read");
    expect(workflowSecurity).toContain("security-events: write");
    expect(workflowSecurity).toContain(
      "github/codeql-action/init@33d7b85da1a04171e211befe2c739303b9a4c066",
    );
    expect(workflowSecurity).toContain(
      "github/codeql-action/analyze@33d7b85da1a04171e211befe2c739303b9a4c066",
    );
    expect(workflowSecurity).toContain("upload: never");
    expect(workflowSecurity).toContain("persist-credentials: false");
    expect(workflowSecurity).not.toContain("zizmor-action");
    // The zizmor image digest is defined exactly once, at workflow level, so
    // the gate and advisory jobs can never drift onto different versions.
    const zizmorPin =
      "ghcr.io/zizmorcore/zizmor:1.29.0@sha256:863026d54f91271b10b60b67ad8054cb37120167e162482597db102b3026a284";
    expect(ci).toContain(`ZIZMOR_IMAGE: ${zizmorPin}`);
    expect(ci.split(zizmorPin).length - 1).toBe(1);
    expect(workflowSecurity).toContain('"${ZIZMOR_IMAGE}"');
    // Offline gate flags are scoped to the NAMED scan step. The PR-head
    // validation step reuses the same persona/format/threshold flags, so a
    // whole-job search could stay green even if the real gate scan were deleted
    // or weakened — assert them on the gate step itself.
    const offlineGate = workflowStepBlock(workflowSecurity, "Run offline zizmor gate (SARIF)");
    expect(offlineGate, "offline zizmor gate step must exist").not.toBe("");
    expect(offlineGate).toContain("--network=none");
    expect(offlineGate).toContain("--format=sarif");
    expect(offlineGate).toContain("--no-online-audits");
    expect(offlineGate).toContain("--persona=pedantic");
    expect(offlineGate).toContain("--min-severity=medium");
    expect(offlineGate).toContain("--min-confidence=medium");
    // The container runs with no network and no token in the gate step.
    expect(offlineGate).not.toContain("--persona=auditor");
    expect(offlineGate).not.toContain("GH_TOKEN");
    // The deterministic result-count gate must exist as its own step: because
    // `--format=sarif` always exits 0, findings only gate via this jq count +
    // `exit 1`. Lock the step so deleting/weakening it fails the contract.
    const countGate = workflowStepBlock(workflowSecurity, "Gate on offline zizmor findings");
    expect(countGate, "offline zizmor count-gate step must exist").not.toBe("");
    expect(countGate).toMatch(/jq[^\n]*\.runs\[\][^\n]*results/);
    expect(countGate).toContain("length");
    expect(countGate).toContain("exit 1");
    // ...and it must run BEFORE the SARIF upload, so a failing gate blocks first.
    const countGateIdx = workflowSecurity.indexOf("- name: Gate on offline zizmor findings");
    const uploadIdx = workflowSecurity.indexOf(
      "- name: Upload offline zizmor SARIF to code scanning",
    );
    expect(countGateIdx).toBeGreaterThan(-1);
    expect(uploadIdx).toBeGreaterThan(-1);
    expect(countGateIdx).toBeLessThan(uploadIdx);
    expect(workflowSecurity).toContain(
      "github/codeql-action/upload-sarif@33d7b85da1a04171e211befe2c739303b9a4c066",
    );
    expect(workflowSecurity).toContain("category: zizmor-offline");

    // Advisory online audit is split: a read-only scan job runs the networked
    // container (so it only gets a read-scoped token) and a separate
    // upload-only job forwards the SARIF artifact to code scanning.
    const onlineScan = workflowJob("zizmor-online-scan");
    expect(onlineScan).toContain("--persona=auditor");
    expect(onlineScan).toContain("GH_TOKEN: ${{ github.token }}");
    // Lock the EXACT job-level permission set, not just the absence of
    // security-events: any added write scope (id-token/actions/packages: write)
    // must fail here, so the networked container can never gain a write token.
    expect(yamlMappingForKey(onlineScan, "permissions")).toEqual({ contents: "read" });
    expect(onlineScan).toContain("name: zizmor-online-sarif");
    // The audit step itself must be advisory: scope continue-on-error to the
    // named audit step so it stays non-gating even if other steps change.
    const auditStep =
      onlineScan.match(/- name: Run online zizmor audit[\s\S]*?(?=\n {6}- name:|\n {4}\S)/)?.[0] ??
      "";
    expect(auditStep).toContain("continue-on-error: true");
    expect(auditStep).toContain("--persona=auditor");

    const onlineUpload = workflowJob("zizmor-online-upload");
    expect(onlineUpload).toContain("security-events: write");
    expect(onlineUpload).toContain("category: zizmor-online");
    expect(onlineUpload).not.toContain("docker run");
    expect(onlineUpload).not.toContain("GH_TOKEN");
  });

  it("keeps the cross-platform fast suite on the minimum Node runtime", () => {
    const crossPlatformJob = workflowJob("cross-platform-minimum-matrix");
    expect(crossPlatformJob).toContain("os: [ubuntu-latest, windows-latest, macos-latest]");
    expect(crossPlatformJob).toContain("node-version: 22.23.1");
    expect(crossPlatformJob).toContain("pnpm run test:cross-platform");
  });

  it("runs provider evals only from trusted scheduled or manual main refs", () => {
    const guard = workflowJobBlock(evals, "guard") ?? "";
    const evalJob = workflowJobBlock(evals, "evals") ?? "";

    expect(evals).toMatch(topLevelMappingEntry("permissions", "contents", "read"));
    expect(evals).toMatch(/^\s{2}workflow_dispatch:\s*$/m);
    expect(evals).toMatch(/^\s{2}schedule:\s*$/m);
    expect(evals).not.toMatch(/^\s{2}pull_request:\s*$/m);
    expect(evals).not.toMatch(/^\s{2}push:\s*$/m);
    expect(evals).toContain('cron: "37 10 * * 2"');
    expect(evals).toContain(
      "group: llm-evals-${{ github.repository }}-${{ github.ref_name || github.run_id }}",
    );
    expect(evals).toContain("cancel-in-progress: false");

    expect(guard).toContain("if: github.repository == 'backblaze-labs/b2-mcp'");
    expect(guard).toContain("checkout-sha: ${{ steps.ref.outputs.checkout_sha }}");
    expect(guard).toContain("timeout-minutes: 5");
    expect(guard).toContain("workflow_dispatch|schedule");
    expect(guard).toContain('[[ "$GITHUB_REF" != "refs/heads/main" ]]');
    expect(guard).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
    // OpenAI is temporarily disabled (no account credits); the guard requires
    // Anthropic only and must not reference the OpenAI secret.
    expect(guard).not.toContain("OPENAI_API_KEY");
    expect(guard).toContain("::add-mask::");
    expect(guard).toContain('[[ -z "${ANTHROPIC_API_KEY:-}" ]]');
    expect(guard).toContain("::error::ANTHROPIC_API_KEY is required");
    expect(guard).toContain("gh secret set ANTHROPIC_API_KEY --env llm-evals");
    expect(guard).toContain("exit 1");
    expect(guard).not.toContain("should_run=false");
    expect(guard).not.toContain("missing provider secret(s)");
    // Both secret-consuming jobs must gate ANTHROPIC_API_KEY behind the
    // dedicated llm-evals environment (zizmor secrets-outside-env, #419).
    // Parse the active mapping (yamlValuesForKey ignores comments) so the gate
    // being commented out fails the contract instead of silently passing.
    expect(yamlValuesForKey(guard, "environment")).toContain("llm-evals");
    expect(yamlValuesForKey(evalJob, "environment")).toContain("llm-evals");

    expect(workflowJobBlock(evals, "skipped")).toBeNull();
    expect(evals).not.toContain("LLM evals skipped");
    expect(evalJob).not.toContain("needs.guard.result");
    expect(evalJob).not.toContain("needs.guard.outputs.should-run");
    expect(evalJob).toContain("ref: ${{ needs.guard.outputs.checkout-sha }}");
    expect(evalJob).toContain("persist-credentials: false");
  });

  it("uploads bounded Claude pass-rate artifacts without B2 secrets", () => {
    const evalJob = workflowJobBlock(evals, "evals") ?? "";
    const run = workflowStepBlock(evals, "Run Claude eval pass rates");
    const validate = workflowStepBlock(evals, "Validate pass-rate report");
    const summary = workflowStepBlock(evals, "Publish pass-rate summary");
    const upload = workflowStepBlock(evals, "Upload Claude pass-rate report");
    const requireSuccess = workflowStepBlock(evals, "Require eval pass-rate success");
    const secretRefs = [...evals.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);

    // OpenAI disabled (no account credits): Anthropic is the only provider secret.
    expect([...new Set(secretRefs)].sort()).toEqual(["ANTHROPIC_API_KEY"]);
    expect(packageJson.scripts?.["evals:provider-comparison"]).toBe(
      "tsx evals/run-provider-comparison.ts",
    );
    expect(evalJob).not.toContain("LIVE_B2_");
    expect(evalJob).not.toContain("B2_APPLICATION_KEY");
    expect(evalJob).not.toContain("B2_MASTER_KEY");
    expect(run).toContain("id: run_evals");
    expect(run).toContain("continue-on-error: true");
    expect(run).toContain('RUN_LLM_EVALS: "1"');
    expect(run).toContain('RUN_LLM_PROVIDER_COMPARISON: "1"');
    expect(run).toContain("ANTHROPIC_EVAL_MODEL: claude-haiku-4-5-20251001");
    expect(run).not.toContain("OPENAI");
    expect(run).toContain("LLM_EVAL_CASE_SET: ci-no-b2");
    expect(run).toContain('LLM_EVAL_CASE_LIMIT: "5"');
    expect(run).toContain('LLM_EVAL_BLOCK_SERVER_NETWORK: "1"');
    expect(run).toContain("LLM_EVAL_PASS_RATE_REPORT: reports/evals/provider-pass-rates.json");
    expect(run).toContain("pnpm run evals:provider-comparison");
    expect(evalJob).not.toContain("evals/provider-comparison.eval.test.ts");
    expect(evalJob).not.toContain("--testNamePattern");
    expect(evalJob).not.toMatch(/^\s+pnpm run evals\s*$/m);
    expect(evalJob).not.toContain("node - <<");

    expect(validate).toContain("id: validate_report");
    expect(validate).toContain("if: always()");
    expect(validate).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
    expect(validate).not.toContain("OPENAI_API_KEY");
    expect(validate).toContain(
      "node scripts/eval-pass-rate-report.mjs validate reports/evals/provider-pass-rates.json",
    );
    expect(summary).toContain("steps.validate_report.outcome == 'success'");
    expect(summary).toContain(
      'node scripts/eval-pass-rate-report.mjs summary reports/evals/provider-pass-rates.json >> "$GITHUB_STEP_SUMMARY"',
    );
    expect(evalJob).toContain("Claude pass rates");
    expect(upload).toContain("steps.validate_report.outcome == 'success'");
    expect(upload).toContain("claude-pass-rate-report");
    expect(upload).toContain("path: reports/evals/provider-pass-rates.json");
    expect(upload).toContain("if-no-files-found: error");
    expect(requireSuccess).toContain("steps.run_evals.outcome != 'success'");
    expect(requireSuccess).toContain("exit 1");
    expect(evalJob).not.toContain("path: reports/evals/**");
  });

  it("blocks publishing until the live contract suite passes for the publish ref", () => {
    const liveContract = workflowJobBlock(publish, "live-contract") ?? "";
    const mcpRegistryPreflight = workflowJobBlock(publish, "mcp-registry-preflight") ?? "";
    const githubReleaseJob = workflowJobBlock(publish, "github-release") ?? "";
    const containerImageJob = workflowJobBlock(publish, "container-image") ?? "";
    const publishJob = workflowJobBlock(publish, "publish") ?? "";

    expect(publishJob).toContain("needs: [prepare, live-contract, mcp-registry-preflight]");
    expect(containerImageJob).toContain("needs: [prepare, publish]");
    expect(containerImageJob).not.toContain("environment: ghcr-publish");
    expect(containerImageJob).toContain("ghcr.io/${{ github.repository }}");
    expect(containerImageJob).toContain("packages: write");
    expect(containerImageJob).toContain("id-token: write");
    expect(containerImageJob).toContain("docker/setup-qemu-action");
    expect(containerImageJob).toContain("docker/setup-buildx-action");
    expect(containerImageJob).toContain("sigstore/cosign-installer");
    expect(containerImageJob).toContain("node scripts/smoke-container-image.mjs");
    expect(containerImageJob).toContain("node scripts/publish-container-image.mjs");
    expect(githubReleaseJob).toContain("needs: [prepare, publish, container-image]");
    expect(githubReleaseJob).toContain("Create GitHub release from verified artifact");
    expect(liveContract).toContain("needs: prepare");
    expect(liveContract).toContain("uses: ./.github/workflows/contract.yml");
    expect(liveContract).toContain("checkout-sha: ${{ needs.prepare.outputs.checkout-sha }}");
    expect(liveContract).toContain("LIVE_B2_KEY_ID: ${{ secrets.LIVE_B2_KEY_ID }}");
    expect(liveContract).toContain("LIVE_B2_KEY: ${{ secrets.LIVE_B2_KEY }}");
    expect(liveContract).not.toContain("secrets: inherit");
    expect(liveContract).not.toContain("for attempt in 1 2 3");
    expect(liveContract).not.toContain("retrying");
    expect(mcpRegistryPreflight).toContain("needs: prepare");
    expect(publish).toContain("github-release:");
  });
});
