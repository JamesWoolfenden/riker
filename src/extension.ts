import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { FindingStore } from "./store.ts";
import { handleFinish, handleReportFinding } from "./handlers.ts";

export default function (pi: ExtensionAPI) {
  // One store per session, rooted at the session's working directory.
  let store: FindingStore | undefined;
  let finished = false;
  const storeFor = (cwd: string) => (store ??= new FindingStore(cwd));

  pi.on("session_start", (_e, ctx) => {
    store = new FindingStore(ctx.cwd);
    finished = false;
  });

  pi.registerTool({
    name: "report_finding",
    label: "Report finding",
    description:
      "Record one security finding. The file and line must exist and the evidence must appear on that line, " +
      "otherwise the finding is rejected with the reason so you can correct or drop it.",
    promptSnippet: "Record a verified security finding (file, line, CWE, evidence, trace, fix)",
    promptGuidelines: [
      "Use report_finding for every security finding instead of describing it in prose.",
      "Use report_finding only with evidence quoted from the exact line; fix or drop a rejected finding.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Short name of the vulnerability" }),
      severity: StringEnum(["critical", "high", "medium", "low", "info"] as const),
      confidence: StringEnum(["high", "medium", "low"] as const),
      cwe: Type.String({ description: "CWE id such as CWE-78" }),
      file: Type.String({ description: "Path relative to the repository root, forward slashes" }),
      line: Type.Integer({ minimum: 1, description: "1-based line of the vulnerable code" }),
      evidence: Type.String({ description: "Code quoted from that exact line" }),
      trace: Type.Array(Type.String(), { description: "Data-flow steps from untrusted source to sink" }),
      fix: Type.String({ description: "Concrete remediation" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await handleReportFinding(storeFor(ctx.cwd), params);
      return { content: [{ type: "text", text: r.text }], details: {}, isError: r.isError };
    },
  });

  pi.registerTool({
    name: "finish_review",
    label: "Finish review",
    description: "Call once when the review is complete. Writes findings.json and report.md under .security-review/.",
    promptSnippet: "Finish the review and write the report files",
    promptGuidelines: ["Use finish_review last, with a narrative of what was covered and what could not be reached."],
    parameters: Type.Object({
      narrative: Type.String({ description: "What was reviewed, what was not reachable, residual risk" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await handleFinish(storeFor(ctx.cwd), params.narrative);
      finished = true;
      return { content: [{ type: "text", text: r.text }], details: {}, isError: r.isError };
    },
  });

  // Safety net: a run that never called finish_review still leaves its findings on disk.
  pi.on("session_shutdown", async () => {
    if (store && !finished && store.findings.length > 0) {
      await handleFinish(store, store.narrative || "(review ended without finish_review; findings flushed on shutdown)");
    }
  });
}
