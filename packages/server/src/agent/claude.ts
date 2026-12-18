import type { AgentConfig } from "../config.ts";
import {
  RESULT_OUTPUT_SCHEMA,
  buildStructuredPrompt,
  buildTemplateMarkdown,
  type AgentAdapter,
  type ExecutionContext,
} from "./adapter.ts";

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly agentType = "claude";
  private readonly config: AgentConfig;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  commandLine(): string {
    return [this.config.command, ...this.config.args].map(shellQuoteArg).join(" ");
  }

  directArgv(): string[] {
    return [this.config.command, ...this.config.args];
  }

  templateName(role: string): string {
    return `ip-${role}-claude`;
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
