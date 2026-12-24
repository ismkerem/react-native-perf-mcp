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

export interface ScanResult {
  targetPath: string;
  scannedFiles: number;
  truncated: boolean;
  summary: {
    total: number;
    high: number;
    medium: number;
    low: number;
  };
  findings: PerfFinding[];
}
