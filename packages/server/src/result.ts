import type { EvidenceItem, ExecutionResult, Finding } from "@platform/shared";

export interface ResultValidation {
  valid: boolean;
  errors: string[];
  result: ExecutionResult | null;
}

function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function stringArray(value: unknown, max = 100): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (text !== null && text.trim()) out.push(text.trim().slice(0, 4000));
    if (out.length >= max) break;
  }
  return out;
}

function normalizeEvidence(value: unknown, fallbackSource: string): EvidenceItem[] {
  if (!Array.isArray(value)) return [];
  const out: EvidenceItem[] = [];
  for (const raw of value) {
    if (typeof raw === "string") {
      if (raw.trim()) out.push({ source: raw.trim().slice(0, 500) });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const source = asString(record.source)?.trim() || fallbackSource;
    const item: EvidenceItem = { source: source.slice(0, 500) };
    const location = asString(record.location);
    if (location && location.trim()) item.location = location.trim().slice(0, 500);
    const excerpt = asString(record.excerpt);
    if (excerpt && excerpt.trim()) item.excerpt = excerpt.trim().slice(0, 4000);
    if (out.length < 100) out.push(item);
  }
  return out;
}

function normalizeFindings(value: unknown, defaultKind: Finding["kind"]): Finding[] {
  if (!Array.isArray(value)) return [];
  const out: Finding[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const title = asString(record.title)?.trim();
    if (!title) continue;
    const description = asString(record.description)?.trim();
    let confidence = typeof record.confidence === "number" ? record.confidence : Number(record.confidence);
    if (!Number.isFinite(confidence)) confidence = 0.5;
    confidence = Math.max(0, Math.min(1, confidence));
    const kindRaw = record.kind;
    const kind: Finding["kind"] =
      kindRaw === "fact" || kindRaw === "inference" || kindRaw === "unverified" ? kindRaw : defaultKind;
    const finding: Finding = {
      title: title.slice(0, 500),
      evidence: normalizeEvidence(record.evidence, "agent-result"),
      confidence,
      kind,
    };
    if (description) finding.description = description.slice(0, 8000);
    out.push(finding);
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * Validate and normalize an agent result JSON. The minimum contract is a
 * non-empty summary and a findings array; unknown/extra fields are ignored.
 */
export function validateExecutionResult(raw: unknown): ResultValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["result must be a JSON object"], result: null };
  }
  const record = raw as Record<string, unknown>;
  const summary = asString(record.summary)?.trim();
  if (!summary) errors.push("summary must be a non-empty string");
  if (record.findings !== undefined && !Array.isArray(record.findings)) {
    errors.push("findings must be an array");
  }
  if (record.unknowns !== undefined && !Array.isArray(record.unknowns)) {
    errors.push("unknowns must be an array");
  }
  if (record.next_steps !== undefined && !Array.isArray(record.next_steps)) {
    errors.push("next_steps must be an array");
  }
  if (errors.length > 0 || !summary) {
    return { valid: false, errors, result: null };
  }
  const findings = normalizeFindings(record.findings ?? [], "fact");
  const result: ExecutionResult = {
    summary: summary.slice(0, 20000),
    findings,
    unknowns: stringArray(record.unknowns),
    next_steps: stringArray(record.next_steps),
    facts: stringArray(record.facts),
    inferences: stringArray(record.inferences),
    evidence: normalizeEvidence(record.evidence, "agent-result"),
  };
  return { valid: true, errors: [], result };
}

export function parseExecutionResultText(text: string): ResultValidation {
  const trimmed = text.trim();
  if (!trimmed) return { valid: false, errors: ["result file is empty"], result: null };
  // Tolerate a fenced JSON block even though the prompt asks for raw JSON.
  let candidate = trimmed;
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fence && fence[1]) candidate = fence[1];
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return validateExecutionResult(parsed);
  } catch (error) {
    return {
      valid: false,
      errors: [`invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
      result: null,
    };
  }
}
