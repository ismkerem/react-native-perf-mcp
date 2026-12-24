import path from "node:path";
import { parseArgs } from "node:util";
import { profileScroll, ScrollOptions } from "./analysis/profileScroll.js";
import { scanGitDiff } from "./analyzer/gitDiff.js";
import { groupFindingsByRule, scanPath } from "./analyzer/scanner.js";
import type { Severity } from "./analyzer/types.js";
import { scanSecretsInPath } from "./security/secrets.js";

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

export interface CliScanOptions {
  command: "scan" | "help";
  targetPath: string;
  diff: boolean;
  baseRef?: string;
  secrets: boolean;
  failOn?: Severity;
  json: boolean;
}

export function parseCliArgs(
  argv: string[],
):
  | CliScanOptions
  | {
      command: "profile-scroll";
      options: ReturnType<typeof ScrollOptions.parse>;
    } {
  const [first, ...rest] = argv;
  if (!first || first === "--help" || first === "-h" || first === "help") {
    return {
      command: "help",
      targetPath: ".",
      diff: false,
      secrets: false,
      json: false,
    };
  }

  if (first === "profile" && rest[0] === "scroll") {
    if (rest.includes("--help") || rest.includes("-h"))
      return parseCliArgs(["--help"]);
    const { values } = parseArgs({
      args: rest.slice(1),
      strict: true,
      allowPositionals: false,
      options: {
        package: { type: "string" },
        phase: { type: "string" },
        baseline: { type: "string" },
        serial: { type: "string" },
        "metro-port": { type: "string" },
        swipes: { type: "string" },
        runs: { type: "string" },
        "max-jank-increase-pp": { type: "string" },
        "max-js-increase-ms-per-swipe": { type: "string" },
      },
    });
    const numeric = (v?: string) =>
      v === undefined ? undefined : v.trim() ? Number(v) : NaN;
    return {
      command: "profile-scroll",
      options: ScrollOptions.parse({
        packageName: values.package,
        phase: values.phase,
        baseline: values.baseline,
        serial: values.serial,
        metroPort: numeric(values["metro-port"]),
        swipes: numeric(values.swipes),
        runs: numeric(values.runs),
        maxJankIncreasePp: numeric(values["max-jank-increase-pp"]),
        maxJsIncreaseMsPerSwipe: numeric(
          values["max-js-increase-ms-per-swipe"],
        ),
      }),
    };
  }

  if (first !== "scan") {
    throw new Error(
      `Unknown command "${first}". Run "rn-perf-mcp --help" for usage.`,
    );
  }

  let targetPath = ".";
  let diff = false;
  let baseRef: string | undefined;
  let secrets = false;
  let failOn: Severity | undefined;
  let json = false;
  let positionalSet = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--help" || arg === "-h") {
      return {
        command: "help",
        targetPath: ".",
        diff: false,
        secrets: false,
        json: false,
      };
    }
    if (arg === "--diff") {
      diff = true;
    } else if (arg === "--secrets") {
      secrets = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--base") {
      const next = rest[++i];
      if (!next) throw new Error("Missing value for --base");
      baseRef = next;
    } else if (arg === "--fail-on") {
      const next = rest[++i];
      if (next !== "high" && next !== "medium" && next !== "low") {
        throw new Error(
          `Invalid --fail-on value "${next ?? ""}". Expected high, medium, or low.`,
        );
      }
      failOn = next;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag "${arg}".`);
    } else if (!positionalSet) {
      targetPath = arg;
      positionalSet = true;
    } else {
      throw new Error(`Unexpected argument "${arg}".`);
    }
  }

  return {
    command: "scan",
    targetPath,
    diff,
    ...(baseRef ? { baseRef } : {}),
    secrets,
    ...(failOn ? { failOn } : {}),
    json,
  };
}

export function formatHelpText(): string {
  return [
    "react-native-perf-mcp",
    "",
    "Usage:",
    "  rn-perf-mcp                     Start the MCP server over stdio (default)",
    "  rn-perf-mcp scan [path] [flags] Run standalone static perf / secrets scan for CI",
    "",
    "  rn-perf-mcp profile scroll --package <id> --phase <before|after> --baseline <name>",
    "    [--serial <id>] [--metro-port 8081] [--swipes 8] [--runs 3]",
    "    [--max-jank-increase-pp 2] [--max-js-increase-ms-per-swipe 5]",
    "    Outputs JSON. Exit codes: 0 baseline/pass, 1 regression/error, 2 insufficient data.",
    "",
    "Scan flags:",
    "  --diff                    Scan only git-changed/untracked JS/TS files",
    "  --base <ref>              Optional git base ref (e.g. origin/main) with --diff",
    "  --secrets                 Also scan for exposed client secrets/tokens",
    "  --fail-on <high|medium|low> Exit with code 1 if findings meet/exceed severity",
    "  --json                    Emit compact JSON output",
    "  -h, --help                Show this help message",
  ].join("\n");
}

export async function runCli(argv: string[]): Promise<number> {
  const opts = parseCliArgs(argv);

  if (opts.command === "help") {
    console.log(formatHelpText());
    return 0;
  }

  if (opts.command === "profile-scroll") {
    const report = await profileScroll(opts.options);
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "INSUFFICIENT_DATA") return 2;
    return report.status === "FAIL" ? 1 : 0;
  }

  const resolvedTarget = path.resolve(opts.targetPath);
  const scanResult = opts.diff
    ? await scanGitDiff(resolvedTarget, opts.baseRef, true)
    : await scanPath(resolvedTarget);

  const grouped =
    "groupedFindings" in scanResult && scanResult.groupedFindings
      ? scanResult.groupedFindings
      : "findings" in scanResult
        ? groupFindingsByRule(scanResult.findings)
        : [];
  const secretResult = opts.secrets
    ? await scanSecretsInPath(resolvedTarget)
    : null;

  const payload = {
    mode: opts.diff ? "git-diff" : "path",
    targetPath: resolvedTarget,
    scannedFiles: scanResult.scannedFiles,
    reactCompiler: scanResult.reactCompiler,
    summary: scanResult.summary,
    groupedFindings: grouped,
    ...(secretResult ? { secrets: secretResult } : {}),
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `[rn-perf-mcp] Scanned ${scanResult.scannedFiles} file(s) | total=${scanResult.summary.total} (high=${scanResult.summary.high}, medium=${scanResult.summary.medium}, low=${scanResult.summary.low}) | reactCompiler=${scanResult.reactCompiler.enabled}`,
    );
    for (const g of grouped) {
      console.log(
        `  - [${g.severity.toUpperCase()}] ${g.rule} x${g.count} (${g.locations.slice(0, 3).join(", ")}${g.locations.length > 3 ? ", ..." : ""})`,
      );
    }
    if (secretResult) {
      console.log(
        `[rn-perf-mcp] Secrets scan: ${secretResult.totalFindings} potential lead(s) across ${secretResult.scannedFiles} file(s)`,
      );
    }
  }

  let shouldFail = false;
  if (opts.failOn) {
    const threshold = SEVERITY_RANK[opts.failOn];
    if (
      (threshold <= SEVERITY_RANK.high && scanResult.summary.high > 0) ||
      (threshold <= SEVERITY_RANK.medium && scanResult.summary.medium > 0) ||
      (threshold <= SEVERITY_RANK.low && scanResult.summary.low > 0)
    ) {
      shouldFail = true;
    }
  }
  if (secretResult && secretResult.totalFindings > 0 && opts.failOn) {
    shouldFail = true;
  }

  return shouldFail ? 1 : 0;
}
