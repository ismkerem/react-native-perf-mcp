import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { detectReactCompiler } from "./compiler.js";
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

const RULE_SUMMARIES: Record<string, string> = {
  "flatlist-inline-render-item":
    "Virtualized list uses an inline render callback, creating a new reference on every parent render.",
  "flatlist-missing-key-extractor":
    "Virtualized list is missing an explicit keyExtractor prop.",
  "flatlist-nested-in-scrollview":
    "Virtualized list is nested inside a ScrollView, disabling virtualization.",
  "list-inline-component-prop":
    "Virtualized list passes an inline function to a header/footer/empty/separator component prop.",
  "list-inline-data-literal":
    "Virtualized list passes an inline array literal to data, creating a new reference every render.",
  "scrollview-map-list":
    "Array.map() is used inside a ScrollView, rendering items eagerly without virtualization.",
  "context-provider-inline-value":
    "Context Provider passes an inline object literal to 'value', causing consumers to re-render on every parent render.",
  "zustand-unscoped-store-hook":
    "Store hook is called without a selector, subscribing the component to the entire store.",
  "use-effect-sync-set-state":
    "State setter is called unconditionally inside useEffect, risking an extra render pass or effect cascade.",
  "animated-missing-native-driver":
    "Animated call runs on the JS thread when useNativeDriver is missing or false.",
  "heavy-barrel-import":
    "Full package import increases JS bundle size and startup parse time.",
  "reanimated-run-on-js-import":
    "runOnJS crosses from the UI thread back to the JS thread, which can trigger jank under heavy animations.",
  "inline-object-style-prop":
    "Inline object literal passed to a style or contentContainerStyle prop.",
  "jsx-prop-spreading":
    "JSX prop spreading forwards unknown/unstable props and can obscure prop drilling.",
  "use-effect-missing-cleanup":
    "useEffect registers a listener, interval, or subscription without returning a cleanup function.",
  "console-log-statement":
    "console.log() left in source code can slow down the JS thread when executed frequently.",
};

function isSupportedSourceFile(fileName: string): boolean {
  return (
    SUPPORTED_EXTS.has(path.extname(fileName)) &&
    !fileName.endsWith(".d.ts") &&
    !fileName.endsWith(".min.js") &&
    !fileName.endsWith(".bundle.js")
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

async function collectFiles(dir: string, files: string[]): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const hitLimit = await collectFiles(fullPath, files);
      if (hitLimit) return true;
    } else if (entry.isFile() && isSupportedSourceFile(entry.name)) {
      if (files.length >= MAX_FILES) return true;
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
        message: RULE_SUMMARIES[finding.rule] ?? finding.message,
        suggestion: finding.suggestion,
        locations: [location],
      });
    }
  }

  return [...grouped.values()].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
}

const COMPILER_HANDLED_RULES = new Set([
  "flatlist-inline-render-item",
  "list-inline-component-prop",
  "list-inline-data-literal",
  "context-provider-inline-value",
  "inline-object-style-prop",
]);

function applyReactCompilerAdjustments(findings: PerfFinding[]): PerfFinding[] {
  return findings.map((finding) => {
    if (!COMPILER_HANDLED_RULES.has(finding.rule)) {
      return finding;
    }
    return {
      ...finding,
      severity: "low",
      suggestion:
        "React Compiler appears enabled in this project; verify whether manual memoization is actually needed before adding useMemo/useCallback.",
    };
  });
}

export async function scanPath(targetPath: string): Promise<ScanResult> {
  const resolved = path.resolve(targetPath);
  const info = await stat(resolved);

  const files: string[] = [];
  let truncated = false;
  let baseDir = resolved;

  if (info.isFile()) {
    if (!isSupportedSourceFile(resolved)) {
      throw new Error(
        `Unsupported file type: ${path.extname(resolved) || "(none)"}. Expected .ts, .tsx, .js, or .jsx.`,
      );
    }
    files.push(resolved);
    baseDir = path.dirname(resolved);
  } else if (info.isDirectory()) {
    truncated = await collectFiles(resolved, files);
  }

  const reactCompiler = await detectReactCompiler(baseDir);
  let findings: PerfFinding[] = [];
  let skippedFiles = 0;

  for (const filePath of files) {
    let code: string;
    try {
      code = await readFile(filePath, "utf8");
    } catch {
      skippedFiles += 1;
      continue;
    }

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

  if (reactCompiler.enabled) {
    findings = applyReactCompilerAdjustments(findings);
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
    scannedFiles: files.length - skippedFiles,
    skippedFiles,
    truncated,
    reactCompiler,
    summary,
    findings,
  };
}
