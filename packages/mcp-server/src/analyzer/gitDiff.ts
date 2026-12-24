import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { detectReactCompiler } from "./compiler.js";
import { analyzeSourceFile } from "./rules.js";
import { groupFindingsByRule } from "./scanner.js";
import type { PerfFinding, Severity } from "./types.js";

const execFileAsync = promisify(execFile);
const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const REF_PATTERN = /^[a-zA-Z0-9._/^~-]+$/;
const SEVERITY_RANK: Record<Severity, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

function isScannablePath(filePath: string): boolean {
  return (
    SUPPORTED_EXTS.has(path.extname(filePath)) &&
    !filePath.endsWith(".d.ts") &&
    !filePath.endsWith(".min.js") &&
    !filePath.endsWith(".bundle.js")
  );
}

function getScriptKind(filePath: string): ts.ScriptKind {
  switch (path.extname(filePath)) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".ts":
      return ts.ScriptKind.TS;
    default:
      return ts.ScriptKind.JS;
  }
}

export function parseGitDiffFileList(output: string): string[] {
  const unique = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line && isScannablePath(line)) {
      unique.add(line.replaceAll("\\", "/"));
    }
  }
  return [...unique];
}

export async function scanGitDiff(
  repoPath: string,
  baseRef?: string,
  compact = true,
) {
  const resolved = path.resolve(repoPath);
  const diffArgs = ["diff", "--name-only", "--diff-filter=ACMR"];

  if (baseRef) {
    if (!REF_PATTERN.test(baseRef)) {
      throw new Error(`Invalid git baseRef: ${baseRef}`);
    }
    diffArgs.push(baseRef);
  }

  const [{ stdout: trackedOut }, { stdout: untrackedOut }] = await Promise.all([
    execFileAsync("git", diffArgs, { cwd: resolved, timeout: 10_000 }),
    execFileAsync("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: resolved,
      timeout: 10_000,
    }),
  ]);

  const relFiles = parseGitDiffFileList(`${trackedOut}\n${untrackedOut}`);
  const reactCompiler = await detectReactCompiler(resolved);
  const findings: PerfFinding[] = [];
  let skippedFiles = 0;

  for (const relPath of relFiles) {
    const absPath = path.join(resolved, relPath);
    let code: string;
    try {
      code = await readFile(absPath, "utf8");
    } catch {
      skippedFiles += 1;
      continue;
    }

    const sf = ts.createSourceFile(
      absPath,
      code,
      ts.ScriptTarget.Latest,
      true,
      getScriptKind(absPath),
    );
    findings.push(...analyzeSourceFile(sf, relPath));
  }

  findings.sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );

  const summary = {
    total: findings.length,
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    low: findings.filter((f) => f.severity === "low").length,
  };

  return {
    repoPath: resolved.replaceAll("\\", "/"),
    baseRef: baseRef ?? "working-tree",
    scannedFiles: relFiles.length - skippedFiles,
    skippedFiles,
    reactCompiler,
    summary,
    ...(compact
      ? { groupedFindings: groupFindingsByRule(findings) }
      : { findings }),
  };
}
