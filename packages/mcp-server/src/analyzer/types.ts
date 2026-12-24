import type { ReactCompilerInfo } from "./compiler.js";

export type Severity = "high" | "medium" | "low";

export interface PerfFinding {
  file: string;
  line: number;
  column: number;
  rule: string;
  severity: Severity;
  message: string;
  suggestion: string;
}

export interface GroupedFinding {
  rule: string;
  severity: Severity;
  count: number;
  message: string;
  suggestion: string;
  locations: string[];
}

export interface ScanResult {
  targetPath: string;
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  reactCompiler: ReactCompilerInfo;
  summary: {
    total: number;
    high: number;
    medium: number;
    low: number;
  };
  findings: PerfFinding[];
  groupedFindings?: GroupedFinding[];
}
