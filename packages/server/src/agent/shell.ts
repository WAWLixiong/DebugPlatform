import type { AgentConfig } from "../config.ts";
import {
  RESULT_OUTPUT_SCHEMA,
  buildStructuredPrompt,
  buildTemplateMarkdown,
  type AgentAdapter,
  type ExecutionContext,
} from "./adapter.ts";

/**
 * Deterministic helper agent used for local/remote smoke tests and machines
 * without a full AI agent installed. The helper script is written by the
 * platform into the execution workspace and never interprets prompt text as
 * shell code.
 */
export function shellAgentScript(): string {
  return [
    "#!/bin/sh",
    "# Issue platform deterministic shell agent helper (not a security sandbox).",
    'echo "[shell-agent] ready"',
    "sleep 2",
    'out="$IP_OUTPUT"',
    'mkdir -p "$(dirname "$out")"',
    'count=$(grep -c \'"filename"\' "$IP_WORKSPACE/manifest.json" 2>/dev/null || true)',
    "case \"$count\" in ''|*[!0-9]*) count=0;; esac",
    'type="${IP_EXECUTION_TYPE:-log}"',
    'tmp="${out}.tmp"',
    'cat > "$tmp" <<EOF',
    '{"summary":"Shell agent 完成 ${type} 分析：已检查 ${count} 个输入文件并生成确定性占位结论。","findings":[{"title":"已收集并隔离 ${count} 个输入文件","description":"附件已由平台分发到只读 input/ 目录，并在 manifest.json 中登记校验和。","evidence":[{"source":"manifest.json","location":"files[]","excerpt":"${count} input file(s) registered with sha256"}],"confidence":0.6,"kind":"fact"}],"unknowns":["Shell agent 仅生成确定性占位结果，未执行真实语义分析"],"next_steps":["在已安装完整 Agent 的机器上重新运行以获取深入结论"],"facts":["输入文件数：${count}"],"inferences":[]}',
    "EOF",
    'mv "$tmp" "$out"',
    'echo "[shell-agent] result written"',
    "exit 0",
    "",
  ].join("\n");
}

export class ShellAdapter implements AgentAdapter {
  readonly agentType = "shell";
  private readonly config: AgentConfig;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  commandLine(): string {
    return 'sh "$IP_WORKSPACE/bin/shell-agent.sh"';
  }

  directArgv(): string[] {
    return [this.config.command, "-c", 'sh "$IP_WORKSPACE/bin/shell-agent.sh"'];
  }

  templateName(role: string): string {
    return `ip-${role}-shell`;
  }

  templateContent(role: string, ctx: ExecutionContext): string {
    return buildTemplateMarkdown(this, role, ctx);
  }

  buildPrompt(ctx: ExecutionContext): string {
    return buildStructuredPrompt(ctx);
  }

  outputSchema(): Record<string, unknown> {
    return RESULT_OUTPUT_SCHEMA;
  }
}
