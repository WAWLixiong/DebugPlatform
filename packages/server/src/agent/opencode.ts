import type { AgentConfig } from "../config.ts";
import {
  RESULT_OUTPUT_SCHEMA,
  buildStructuredPrompt,
  buildTemplateMarkdown,
  templateAgentSlug,
  type AgentAdapter,
  type ExecutionContext,
} from "./adapter.ts";

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Adapter for interactive CLI agents (opencode, Claude Code and compatible
 * custom agents such as an internal "codeagent"). The command and extra args
 * come from platform.config.json; the prompt / result.json contract is shared.
 */
export class OpencodeAdapter implements AgentAdapter {
  readonly agentType: string;
  private readonly config: AgentConfig;

  constructor(config: AgentConfig, agentType = "opencode") {
    this.config = config;
    this.agentType = agentType;
  }

  commandLine(): string {
    return [this.config.command, ...this.config.args].map(shellQuoteArg).join(" ");
  }

  directArgv(): string[] {
    return [this.config.command, ...this.config.args];
  }

  templateName(role: string): string {
    return `ip-${role}-${templateAgentSlug(this.agentType)}`;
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
