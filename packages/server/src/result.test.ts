import { describe, expect, it } from "vitest";
import { parseExecutionResultText, validateExecutionResult } from "./result.ts";

describe("validateExecutionResult", () => {
  it("accepts a minimal valid result and normalizes optional fields", () => {
    const validation = validateExecutionResult({
      summary: "  上游连接被拒绝  ",
      findings: [
        {
          title: "连接被拒绝",
          evidence: [{ source: "smoke.log", location: "L2", excerpt: "connection refused" }],
          confidence: 0.9,
          kind: "fact",
        },
      ],
      unknowns: ["生产环境是否同样配置"],
      next_steps: ["检查 order-service 健康状态"],
      extra_field: "ignored",
    });
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    const result = validation.result!;
    expect(result.summary).toBe("上游连接被拒绝");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.confidence).toBe(0.9);
    expect(result.findings[0]!.kind).toBe("fact");
    expect(result.unknowns).toEqual(["生产环境是否同样配置"]);
    expect(result.next_steps).toEqual(["检查 order-service 健康状态"]);
  });

  it("clamps confidence and defaults missing evidence / kind", () => {
    const validation = validateExecutionResult({
      summary: "s",
      findings: [{ title: "t", confidence: 5 }],
    });
    expect(validation.valid).toBe(true);
    const finding = validation.result!.findings[0]!;
    expect(finding.confidence).toBe(1);
    expect(finding.evidence).toEqual([]);
    expect(finding.kind).toBe("fact");
  });

  it("rejects non-objects and empty summaries", () => {
    expect(validateExecutionResult(null).valid).toBe(false);
    expect(validateExecutionResult([]).valid).toBe(false);
    expect(validateExecutionResult({ summary: "   " }).valid).toBe(false);
    expect(validateExecutionResult({ summary: "ok", findings: "nope" }).valid).toBe(false);
  });
});

describe("parseExecutionResultText", () => {
  it("parses raw JSON and fenced JSON", () => {
    const raw = JSON.stringify({ summary: "ok", findings: [], unknowns: [], next_steps: [] });
    expect(parseExecutionResultText(raw).valid).toBe(true);
    expect(parseExecutionResultText("```json\n" + raw + "\n```").valid).toBe(true);
  });

  it("returns validation errors for invalid JSON or empty input", () => {
    expect(parseExecutionResultText("").valid).toBe(false);
    const invalid = parseExecutionResultText("{not json");
    expect(invalid.valid).toBe(false);
    expect(invalid.errors[0]).toContain("invalid JSON");
  });
});
