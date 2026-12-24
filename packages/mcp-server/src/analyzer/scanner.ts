import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { analyzeSourceFile } from "./rules.js";
import type {
  GroupedFinding,
  PerfFinding,
  ScanResult,
  Severity,
} from "./types.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "android",
  "ios",
  ".expo",
  "coverage",
]);

const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const MAX_FILES = 200;

const SEVERITY_RANK: Record<Severity, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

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

async function collectFiles(dir: string, files: string[]): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (files.length >= MAX_FILES) return true;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const hitLimit = await collectFiles(fullPath, files);
      if (hitLimit) return true;
    } else if (
      entry.isFile() &&
      SUPPORTED_EXTS.has(path.extname(entry.name)) &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(fullPath);
    }
  }

  return false;
}

export function groupFindingsByRule(findings: PerfFinding[]): GroupedFinding[] {
  const grouped = new Map<string, GroupedFinding>();

  for (const finding of findings) {
    const existing = grouped.get(finding.rule);
    const location = `${finding.file}:${finding.line}:${finding.column}`;

    if (existing) {
      existing.count += 1;
      if (existing.locations.length < 10) {
        existing.locations.push(location);
      }
    } else {
      grouped.set(finding.rule, {
        rule: finding.rule,
        severity: finding.severity,
        count: 1,
        message: finding.message,
        suggestion: finding.suggestion,
        locations: [location],
      });
    }
  }

  return [...grouped.values()].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
}

export async function scanPath(targetPath: string): Promise<ScanResult> {
  const resolved = path.resolve(targetPath);
  const info = await stat(resolved);

  const files: string[] = [];
  let truncated = false;
  let baseDir = resolved;

  if (info.isFile()) {
    if (
      SUPPORTED_EXTS.has(path.extname(resolved)) &&
      !resolved.endsWith(".d.ts")
    ) {
      files.push(resolved);
    }
    baseDir = path.dirname(resolved);
  } else if (info.isDirectory()) {
    truncated = await collectFiles(resolved, files);
  }

  const findings: PerfFinding[] = [];

  for (const filePath of files) {
    const code = await readFile(filePath, "utf8");
    const sourceFile = ts.createSourceFile(
      filePath,
      code,
      ts.ScriptTarget.Latest,
      true,
      getScriptKind(filePath),
    );
    const displayPath = path.relative(baseDir, filePath).replaceAll("\\", "/");
    findings.push(...analyzeSourceFile(sourceFile, displayPath));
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
    targetPath: resolved.replaceAll("\\", "/"),
    scannedFiles: files.length,
    truncated,
    summary,
    findings,
  };
}
