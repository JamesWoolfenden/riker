export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Confidence = "high" | "medium" | "low";

export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "info"];
export const CONFIDENCES: readonly Confidence[] = ["high", "medium", "low"];

export interface Finding {
  title: string;
  severity: Severity;
  confidence: Confidence;
  /** e.g. "CWE-78" */
  cwe: string;
  /** repo-relative, forward slashes */
  file: string;
  /** 1-based */
  line: number;
  evidence: string;
  trace: string[];
  fix: string;
}
