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
  /** second anchor: the doc, requirement or test the finding contradicts */
  claim?: { file: string; line: number; evidence: string };
}

export const PREVIOUS_STATUSES = ["fixed", "still-present", "unverifiable"] as const;
export type PreviousStatus = (typeof PREVIOUS_STATUSES)[number];

/** What happened to a finding from the last accepted review. */
export interface PreviousOutcome {
  title: string;
  file: string;
  line: number;
  cwe: string;
  status: PreviousStatus;
  note?: string;
  /** true when the validator matched it to a current finding itself */
  auto?: boolean;
}
