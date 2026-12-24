import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
  severity: "high" | "medium";
  preview: string;
  suggestion: string;
}

export interface SecretScanResult {
  targetPath: string;
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  totalFindings: number;
  findings: SecretFinding[];
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "android",
  "ios",
  ".expo",
  "coverage",
  ".rn-perf",
]);

const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".env"]);
const MAX_FILES = 200;

const SECRET_PATTERNS: {
  rule: string;
  severity: "high" | "medium";
  regex: RegExp;
  suggestion: string;
}[] = [
  {
    rule: "private-key-block",
    severity: "high",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
    suggestion:
      "Remove private keys from client repositories and rotate the compromised key immediately.",
  },
  {
    rule: "openai-api-key",
    severity: "high",
    regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/,
    suggestion:
      "Move OpenAI keys to a backend proxy; anything bundled in a mobile app can be extracted.",
  },
  {
    rule: "stripe-live-key",
    severity: "high",
    regex: /\b(?:sk|rk)_live_[a-zA-Z0-9]{16,}\b/,
    suggestion:
      "Never embed Stripe secret/restricted live keys in React Native apps; use server-side APIs.",
  },
  {
    rule: "aws-access-key",
    severity: "high",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    suggestion:
      "Use temporary IAM credentials via a backend or Cognito instead of static AWS keys.",
  },
  {
    rule: "github-token",
    severity: "high",
    regex: /\b(?:ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/,
    suggestion:
      "Revoke the token and keep GitHub tokens strictly on CI/server environments.",
  },
  {
    rule: "google-api-key",
    severity: "medium",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    suggestion:
      "Verify this Google/Firebase key is strictly restricted by Android package/SHA-1 and iOS bundle ID.",
  },
  {
    rule: "hardcoded-secret-assignment",
    severity: "medium",
    regex:
      /\b(?:apiKey|api_key|secret|secretKey|secret_key|privateKey|private_key|authToken|accessToken)\s*[:=]\s*["'`]([a-zA-Z0-9_\-./+=]{16,})["'`]/i,
    suggestion:
      "Move sensitive credentials behind a backend endpoint and load non-secret config via environment variables.",
  },
];

function maskValue(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-2)}`;
}

export function scanTextForSecrets(
  text: string,
  displayPath: string,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const def of SECRET_PATTERNS) {
      const match = line.match(def.regex);
      if (match) {
        const rawSecret = match[1] ?? match[0];
        findings.push({
          file: displayPath,
          line: i + 1,
          rule: def.rule,
          severity: def.severity,
          preview: maskValue(rawSecret),
          suggestion: def.suggestion,
        });
      }
    }
  }

  return findings;
}

function isScannableFile(fileName: string): boolean {
  if (fileName.endsWith(".example") || fileName.endsWith(".d.ts")) {
    return false;
  }
  if (fileName === ".env" || fileName.startsWith(".env.")) {
    return true;
  }
  return SUPPORTED_EXTS.has(path.extname(fileName));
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
      if (await collectFiles(fullPath, files)) return true;
    } else if (entry.isFile() && isScannableFile(entry.name)) {
      if (files.length >= MAX_FILES) return true;
      files.push(fullPath);
    }
  }
  return false;
}

export async function scanSecretsInPath(
  targetPath: string,
  maxFindings = 50,
): Promise<SecretScanResult> {
  const resolved = path.resolve(targetPath);
  const info = await stat(resolved);

  const files: string[] = [];
  let truncated = false;
  let baseDir = resolved;

  if (info.isFile()) {
    files.push(resolved);
    baseDir = path.dirname(resolved);
  } else if (info.isDirectory()) {
    truncated = await collectFiles(resolved, files);
  }

  const findings: SecretFinding[] = [];
  let skippedFiles = 0;

  for (const filePath of files) {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      skippedFiles += 1;
      continue;
    }
    const displayPath = path.relative(baseDir, filePath).replaceAll("\\", "/");
    findings.push(...scanTextForSecrets(text, displayPath));
  }

  return {
    targetPath: resolved.replaceAll("\\", "/"),
    scannedFiles: files.length - skippedFiles,
    skippedFiles,
    truncated,
    totalFindings: findings.length,
    findings: findings.slice(0, maxFindings),
  };
}
