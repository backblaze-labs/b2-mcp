const { existsSync, readFileSync, statSync } = require("fs");
const { dirname, extname, resolve } = require("path");

const WORKER_SOURCE_GRAPH_FILES_BUDGET = 75;
// Headroom for the documented Worker source graph and dry-run output; emitted
// budgets still guard the deployed artifact size explicitly. Remeasured at
// 958,704 bytes after the shared response-header hardening module (#21).
// Budget set to 962,000 for modest headroom.
const WORKER_SOURCE_GRAPH_BYTES_BUDGET = 962_000;
const WORKER_EMITTED_FILES_BUDGET = 8;
// Remeasured for the @aws-sdk/client-s3 3.1144.0 bump: the Cloudflare dry run
// now emits 10,447,871 bytes. Budget set to 10,700,000 for modest headroom.
const WORKER_EMITTED_TOTAL_BYTES_BUDGET = 10_700_000;
// Remeasured at 3,015,634 bytes after the @modelcontextprotocol/server 2.4.0
// and zod 4.6.7 security upgrade (#524). Budget set to 3,100,000 for headroom.
const WORKER_UPLOAD_SCRIPT_BYTES_BUDGET = 3_100_000;
const WORKER_UPLOAD_SCRIPT_GZIP_BYTES_BUDGET = 600_000;
const IMPORT_PATTERN =
  /(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?["']([^"']+)["']|import\(["']([^"']+)["']\)/g;

function resolveLocalImport(from, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(from), specifier);
  const candidates = extname(base)
    ? [base.replace(/\.js$/, ".ts"), base]
    : [".ts", ".js", ".json"].map((extension) => `${base}${extension}`);
  return (
    candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null
  );
}

function collectLocalImportGraph(root, entrypoints) {
  const seen = new Set();

  function visit(relativePath) {
    const absolutePath = resolve(root, relativePath);
    if (seen.has(absolutePath)) return;
    seen.add(absolutePath);
    const source = readFileSync(absolutePath, "utf8");
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const resolved = resolveLocalImport(absolutePath, match[1] ?? match[2]);
      if (resolved) visit(resolved.slice(root.length + 1));
    }
  }

  for (const entrypoint of entrypoints) visit(entrypoint);
  return seen;
}

function stripJsonc(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseJsoncObject(text) {
  const parsed = JSON.parse(stripJsonc(text));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object");
  }
  return parsed;
}

module.exports = {
  WORKER_EMITTED_FILES_BUDGET,
  WORKER_EMITTED_TOTAL_BYTES_BUDGET,
  WORKER_SOURCE_GRAPH_BYTES_BUDGET,
  WORKER_SOURCE_GRAPH_FILES_BUDGET,
  WORKER_UPLOAD_SCRIPT_BYTES_BUDGET,
  WORKER_UPLOAD_SCRIPT_GZIP_BYTES_BUDGET,
  collectLocalImportGraph,
  parseJsoncObject,
};
