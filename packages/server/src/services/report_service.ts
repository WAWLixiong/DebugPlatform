import type {
  EvidenceItem,
  ExecutionResult,
  ExecutionView,
  Finding,
  ReportView,
  RepositorySpec,
  ResolvedRepository,
  TaskView,
} from "@platform/shared";
import { getTaskRepositories } from "@platform/shared";
import type { PlatformStore } from "../store.ts";
import { uuid } from "../util.ts";

export interface BuiltReport {
  summary: string;
  findings: Finding[];
  facts: string[];
  inferences: string[];
  unknowns: string[];
  nextSteps: string[];
  evidence: EvidenceItem[];
  executionResults: ReportView["executionResults"];
  repository: RepositorySpec | null;
  repositories: RepositorySpec[];
  generatedBy: string;
}

function uniqueStrings(items: string[], max = 200): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value.slice(0, 4000));
    if (out.length >= max) break;
  }
  return out;
}

function deriveLists(findings: Finding[]): { facts: string[]; inferences: string[]; unverified: string[] } {
  const facts: string[] = [];
  const inferences: string[] = [];
  const unverified: string[] = [];
  for (const finding of findings) {
    const kind = finding.kind ?? "fact";
    if (kind === "fact") facts.push(finding.title);
    else if (kind === "inference") inferences.push(finding.title);
    else unverified.push(`${finding.title}（未验证）`);
  }
  return { facts, inferences, unverified };
}

function evidenceFromResult(result: ExecutionResult, executionId: string): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  for (const item of result.evidence ?? []) {
    out.push({ ...item, executionId: item.executionId ?? executionId });
  }
  for (const finding of result.findings) {
    const items = finding.evidence ?? [];
    if (items.length === 0) {
      out.push({
        source: "agent-result",
        location: `${executionId} / findings`,
        excerpt: finding.title,
        executionId,
      });
      continue;
    }
    for (const item of items) {
      out.push({ ...item, executionId: item.executionId ?? executionId });
    }
  }
  return out;
}

function resolvedRepositoriesOf(execution: ExecutionView): ResolvedRepository[] {
  const requirements = execution.requirements ?? {};
  if (Array.isArray(requirements.resolvedRepositories)) {
    return (requirements.resolvedRepositories as ResolvedRepository[]).filter(
      (repo) => repo && typeof repo.url === "string",
    );
  }
  const legacy = requirements.resolvedRepository as ResolvedRepository | null | undefined;
  return legacy && typeof legacy.url === "string" ? [legacy] : [];
}

function executionEvidence(execution: ExecutionView): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  const requirements = execution.requirements ?? {};
  if (typeof requirements.snapshotKey === "string" && requirements.snapshotKey) {
    out.push({
      source: "terminal-snapshot",
      location: requirements.snapshotKey,
      excerpt: `Execution ${execution.id} 终端快照（attempt ${execution.attempt}）`,
      executionId: execution.id,
    });
  }
  if (typeof requirements.resultKey === "string" && requirements.resultKey) {
    out.push({
      source: "result-json",
      location: requirements.resultKey,
      excerpt: `Execution ${execution.id} 结构化结果文件`,
      executionId: execution.id,
    });
  }
  const resolvedList = resolvedRepositoriesOf(execution);
  resolvedList.forEach((resolved, index) => {
    out.push({
      source: "repository",
      location: `${resolved.url}${resolved.commit ? `@${resolved.commit}` : ""}`,
      excerpt: `repository #${index + 1}/${resolvedList.length}: branch=${resolved.branch ?? "(default)"}, commit=${resolved.commit ?? "unknown"}, path=${resolved.path ?? ""}`,
      executionId: execution.id,
    });
  });
  return out;
}

function resolveRepositories(task: TaskView, analyses: ExecutionView[]): RepositorySpec[] {
  const taskRepos = getTaskRepositories(task);
  return taskRepos.map((repo) => {
    let commit = repo.commit ?? null;
    let branch = repo.branch ?? null;
    if (!commit || !branch) {
      for (const exec of analyses) {
        const resolvedList = resolvedRepositoriesOf(exec);
        const match =
          resolvedList.find(
            (resolved) =>
              resolved.url === repo.url &&
              (!repo.branch || !resolved.branch || resolved.branch === repo.branch),
          ) ?? resolvedList.find((resolved) => resolved.url === repo.url);
        if (match) {
          if (!commit && match.commit) commit = match.commit;
          if (!branch && match.branch) branch = match.branch;
          if (commit && branch) break;
        }
      }
    }
    return { url: repo.url, branch, commit };
  });
}

function buildExecutionResults(analyses: ExecutionView[]): ReportView["executionResults"] {
  return analyses.map((exec) => ({
    executionId: exec.id,
    executionType: exec.executionType,
    machine: exec.machineName ?? null,
    status: exec.status,
    result: exec.result ?? null,
    error: exec.error ?? null,
  }));
}

function dedupeEvidence(items: EvidenceItem[]): EvidenceItem[] {
  const seen = new Set<string>();
  const out: EvidenceItem[] = [];
  for (const item of items) {
    if (!item || !item.source) continue;
    const key = [item.source, item.location ?? "", item.excerpt ?? "", item.executionId ?? ""].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 300) break;
  }
  return out;
}

function currentRoundOf(task: TaskView): number {
  return Math.max(1, Math.floor(task.currentRound ?? 1));
}

export function buildDeterministicReport(task: TaskView, executions: ExecutionView[]): BuiltReport {
  const round = currentRoundOf(task);
  const roundExecutions = executions.filter((exec) => (exec.round ?? 1) === round);
  const analyses = roundExecutions.filter((exec) => exec.executionType !== "summary");
  const completed = analyses.filter((exec) => exec.status === "completed" && exec.result);
  const failed = analyses.filter((exec) => exec.status === "failed");
  const findings: Finding[] = [];
  const facts: string[] = [];
  const inferences: string[] = [];
  const unknowns: string[] = [];
  const nextSteps: string[] = [];
  const evidence: EvidenceItem[] = [];

  for (const exec of analyses) {
    evidence.push(...executionEvidence(exec));
    if (!exec.result) {
      if (exec.status === "failed" && exec.error) {
        unknowns.push(`Execution ${exec.id}（${exec.executionType}）失败：${exec.error}`);
      }
      continue;
    }
    const result = exec.result;
    for (const finding of result.findings) {
      findings.push({
        ...finding,
        evidence: (finding.evidence ?? []).map((item) => ({ ...item, executionId: item.executionId ?? exec.id })),
      });
    }
    const derived = deriveLists(result.findings);
    facts.push(...(result.facts ?? []), ...derived.facts);
    inferences.push(...(result.inferences ?? []), ...derived.inferences);
    unknowns.push(...result.unknowns, ...derived.unverified);
    nextSteps.push(...result.next_steps);
    evidence.push(...evidenceFromResult(result, exec.id));
    if (exec.error && exec.status === "failed") {
      unknowns.push(`Execution ${exec.id}（${exec.executionType}）失败：${exec.error}`);
    }
  }
  if (failed.length > 0 && completed.length > 0) {
    nextSteps.push(`检查并重试失败的执行：${failed.map((exec) => exec.id).join(", ")}`);
  }

  const summaryParts = [`${task.title}：${completed.length}/${analyses.length} 个分析执行已完成`];
  if (findings.length > 0) summaryParts.push(`收集到 ${findings.length} 条发现`);
  const finalUnknowns = uniqueStrings(unknowns);
  if (finalUnknowns.length > 0) summaryParts.push(`${finalUnknowns.length} 项待确认或未验证`);
  if (failed.length > 0) summaryParts.push(`${failed.length} 个执行失败`);
  const summary = `${summaryParts.join("，")}。本报告由确定性聚合器生成，仅汇总各 Execution 的结构化结果，未引入新的事实。`;

  const repositories = resolveRepositories(task, analyses);
  return {
    summary,
    findings: findings.slice(0, 200),
    facts: uniqueStrings(facts),
    inferences: uniqueStrings(inferences),
    unknowns: finalUnknowns,
    nextSteps: uniqueStrings(nextSteps),
    evidence: dedupeEvidence(evidence),
    executionResults: buildExecutionResults(analyses),
    repository: repositories[0] ?? null,
    repositories,
    generatedBy: "deterministic",
  };
}

export function buildSummaryReport(
  task: TaskView,
  executions: ExecutionView[],
  summaryResult: ExecutionResult,
  summaryExecutionId: string,
): BuiltReport {
  const round = currentRoundOf(task);
  const analyses = executions.filter(
    (exec) => (exec.round ?? 1) === round && exec.executionType !== "summary",
  );
  const findings: Finding[] = summaryResult.findings.map((finding) => ({
    ...finding,
    evidence: (finding.evidence ?? []).map((item) => ({
      ...item,
      executionId: item.executionId ?? summaryExecutionId,
    })),
  }));
  const derived = deriveLists(findings);
  const facts = uniqueStrings([...(summaryResult.facts ?? []), ...derived.facts]);
  const inferences = uniqueStrings([...(summaryResult.inferences ?? []), ...derived.inferences]);
  const unknowns = uniqueStrings([...summaryResult.unknowns, ...derived.unverified]);
  const nextSteps = uniqueStrings(summaryResult.next_steps);

  const evidence: EvidenceItem[] = [];
  evidence.push(...evidenceFromResult(summaryResult, summaryExecutionId));
  for (const exec of analyses) {
    evidence.push(...executionEvidence(exec));
    if (exec.result) evidence.push(...evidenceFromResult(exec.result, exec.id));
  }

  const repositories = resolveRepositories(task, analyses);
  return {
    summary: summaryResult.summary,
    findings: findings.slice(0, 200),
    facts,
    inferences,
    unknowns,
    nextSteps,
    evidence: dedupeEvidence(evidence),
    executionResults: buildExecutionResults(analyses),
    repository: repositories[0] ?? null,
    repositories,
    generatedBy: "summary-agent",
  };
}

export class ReportService {
  private readonly store: PlatformStore;

  constructor(store: PlatformStore) {
    this.store = store;
  }

  save(task: TaskView, built: BuiltReport): ReportView {
    return this.store.upsertReport({
      id: uuid(),
      taskId: task.id,
      tenantId: task.tenantId,
      round: currentRoundOf(task),
      summary: built.summary,
      findings: built.findings,
      facts: built.facts,
      inferences: built.inferences,
      unknowns: built.unknowns,
      nextSteps: built.nextSteps,
      evidence: built.evidence,
      executionResults: built.executionResults,
      repository: built.repository,
      repositories: built.repositories,
      generatedBy: built.generatedBy,
    });
  }

  generateDeterministic(task: TaskView, executions: ExecutionView[]): ReportView {
    return this.save(task, buildDeterministicReport(task, executions));
  }

  generateFromSummary(
    task: TaskView,
    executions: ExecutionView[],
    summaryResult: ExecutionResult,
    summaryExecutionId: string,
  ): ReportView {
    return this.save(task, buildSummaryReport(task, executions, summaryResult, summaryExecutionId));
  }
}
