import type { PlatformConfig } from "../config.ts";
import type { AgentAdapter } from "./adapter.ts";
import { ClaudeAdapter } from "./claude.ts";
import { OpencodeAdapter } from "./opencode.ts";
import { ShellAdapter } from "./shell.ts";

export * from "./adapter.ts";
export { OpencodeAdapter } from "./opencode.ts";
export { ClaudeAdapter } from "./claude.ts";
export { ShellAdapter, shellAgentScript } from "./shell.ts";

export function createAdapter(agentType: string, config: PlatformConfig): AgentAdapter {
  const agentConfig = config.agents[agentType];
  if (!agentConfig) {
    throw new Error(`unsupported agent type: ${agentType}`);
  }
  switch (agentType) {
    case "opencode":
      return new OpencodeAdapter(agentConfig);
    case "claude":
      return new ClaudeAdapter(agentConfig);
    case "shell":
      return new ShellAdapter(agentConfig);
    default:
      // Custom interactive CLI agents configured in platform.config.json
      // (e.g. an internal claude-based "codeagent") behave like opencode/claude
      // with the structured prompt contract, keeping their own template names.
      return new OpencodeAdapter(agentConfig, agentType);
  }
}

export function availableAgentTypes(config: PlatformConfig): string[] {
  return Object.keys(config.agents);
}
