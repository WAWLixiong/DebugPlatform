import type {
  HcMachineView,
  HcRunResult,
  HcStatus,
  HcTerminal,
} from "@platform/shared";
import type { HcConnection, HcHello, HcSubscribeResult } from "./connection.ts";

export interface ExecResult {
  code: number | null;
  signal: number | null;
  ms: number;
  timed_out: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
}

export interface FileReadResult {
  text: string;
  first: number;
  last: number;
  lines: number;
}

export interface RunTerminalRequest {
  argv?: string[];
  line?: string;
  on?: string | null;
  cwd?: string | null;
  name?: string;
  labels?: Record<string, string>;
  size?: { cols: number; rows: number };
  env?: Record<string, string>;
  timeoutSeconds?: number;
}

export class HcClient {
  readonly connection: HcConnection;

  constructor(connection: HcConnection) {
    this.connection = connection;
  }

  get connected(): boolean {
    return this.connection.isConnected;
  }

  get hello(): HcHello | null {
    return this.connection.hello;
  }

  get sequence(): number | null {
    return this.connection.sequence;
  }

  async serverStatus(): Promise<Record<string, unknown>> {
    return this.connection.rpc("server.status", {});
  }

  async listMachines(): Promise<HcMachineView[]> {
    const result = await this.connection.rpc<{ machines: HcMachineView[] }>("machine.list", {});
    return result.machines ?? [];
  }

  async listTerminals(all = true, labels?: Record<string, string>): Promise<{ terminals: HcTerminal[]; machines?: HcMachineView[] }> {
    return this.connection.rpc("terminal.list", {
      all,
      ...(labels ? { labels } : {}),
    });
  }

  async getTerminal(address: string): Promise<HcTerminal> {
    return this.connection.rpc("terminal.get", { terminal: address }, 20_000);
  }

  async readTerminal(address: string, lines = 0): Promise<{ text: string; complete: boolean; how: string; why: string | null }> {
    return this.connection.rpc("terminal.read", { terminal: address, lines }, 45_000);
  }

  async runTerminal(request: RunTerminalRequest): Promise<HcRunResult> {
    const params: Record<string, unknown> = {
      argv: request.argv ?? [],
      cwd: request.cwd ?? null,
      name: request.name ?? null,
      labels: request.labels ?? {},
      no_parent: true,
      outlive_parent: true,
      no_notify: true,
      ...(request.line ? { line: request.line } : {}),
      ...(request.on ? { on: request.on } : {}),
      ...(request.size ? { size: request.size } : {}),
      ...(request.env ? { env: request.env } : {}),
    };
    const timeoutMs = Math.max(30_000, ((request.timeoutSeconds ?? 70) + 15) * 1000);
    return this.connection.rpc<HcRunResult>("terminal.run", params, timeoutMs);
  }

  async killTerminal(address: string): Promise<HcTerminal> {
    return this.connection.rpc("terminal.kill", { terminal: address }, 30_000);
  }

  async rmTerminal(address: string): Promise<unknown> {
    return this.connection.rpc("terminal.rm", { terminal: address }, 20_000);
  }

  async sendText(
    address: string,
    text: string,
    options: { force?: boolean; wait?: boolean; timeoutSeconds?: number; caller?: string } = {},
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options.wait
      ? Math.max(30_000, ((options.timeoutSeconds ?? 180) + 15) * 1000)
      : 60_000;
    return this.connection.rpc(
      "terminal.send",
      {
        terminal: address,
        text,
        ...(options.force ? { force: true } : {}),
        ...(options.wait ? { wait: true, timeout: options.timeoutSeconds ?? 180 } : {}),
        ...(options.caller ? { caller: options.caller } : {}),
      },
      timeoutMs,
    );
  }

  async keysTerminal(address: string, keys: string[]): Promise<Record<string, unknown>> {
    return this.connection.rpc("terminal.keys", { terminal: address, keys }, 20_000);
  }

  async waitTerminal(address: string, timeoutSeconds = 60): Promise<Record<string, unknown>> {
    return this.connection.rpc(
      "terminal.wait",
      { terminal: address, timeout: timeoutSeconds },
      (timeoutSeconds + 15) * 1000,
    );
  }

  async labelTerminal(address: string, labels: Record<string, string>): Promise<HcTerminal> {
    return this.connection.rpc("terminal.label", { terminal: address, labels }, 20_000);
  }

  async writeFile(options: {
    on?: string | null;
    path: string;
    cwd?: string | null;
    data: Buffer;
  }): Promise<{ path: string; bytes: number }> {
    if (options.data.length > 8 * 1024 * 1024) {
      throw new Error("file.write payload exceeds HC limit of 8 MB");
    }
    return this.connection.rpc(
      "file.write",
      {
        path: options.path,
        data: options.data.toString("base64"),
        ...(options.on ? { on: options.on } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      60_000,
    );
  }

  async readFile(options: {
    on?: string | null;
    path: string;
    cwd?: string | null;
    offset?: number;
    limit?: number;
  }): Promise<FileReadResult> {
    return this.connection.rpc(
      "file.read",
      {
        path: options.path,
        ...(options.on ? { on: options.on } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      },
      60_000,
    );
  }

  async exec(options: {
    on?: string | null;
    cwd?: string | null;
    argv?: string[];
    line?: string;
    timeoutSeconds?: number;
    env?: Record<string, string>;
  }): Promise<ExecResult> {
    const timeoutSeconds = Math.min(600, Math.max(1, options.timeoutSeconds ?? 60));
    const result = await this.connection.rpc<{
      code: number | null;
      signal: number | null;
      ms: number;
      timed_out: boolean;
      truncated: boolean;
      stdout: string;
      stderr: string;
    }>(
      "machine.exec",
      {
        ...(options.argv ? { argv: options.argv } : {}),
        ...(options.line ? { line: options.line } : {}),
        ...(options.on ? { on: options.on } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        timeout: timeoutSeconds,
      },
      (timeoutSeconds + 15) * 1000,
    );
    return {
      code: result.code ?? null,
      signal: result.signal ?? null,
      ms: result.ms ?? 0,
      timed_out: result.timed_out === true,
      truncated: result.truncated === true,
      stdout: Buffer.from(result.stdout ?? "", "base64").toString("utf8"),
      stderr: Buffer.from(result.stderr ?? "", "base64").toString("utf8"),
    };
  }

  async putTerminal(address: string, name: string, data: Buffer): Promise<{ path: string; bytes: number }> {
    if (data.length > 8 * 1024 * 1024) throw new Error("terminal.put payload exceeds HC limit of 8 MB");
    return this.connection.rpc(
      "terminal.put",
      { terminal: address, name, data: data.toString("base64") },
      120_000,
    );
  }

  async templatesList(): Promise<Array<{ name: string; description: string; command: string; error?: string | null }>> {
    const result = await this.connection.rpc<{ templates: Array<{ name: string; description: string; command: string; error?: string | null }> }>(
      "templates.list",
      {},
    );
    return result.templates ?? [];
  }

  async machineAdd(params: {
    name?: string;
    target?: string;
    via?: string;
    session?: string;
    temporary?: boolean;
  }): Promise<HcMachineView> {
    const request: Record<string, unknown> = {};
    if (params.name) request.name = params.name;
    if (params.target) request.target = params.target;
    if (params.via) request.via = params.via;
    if (params.session) request.session = params.session;
    if (params.temporary) request.temporary = true;
    const added = await this.connection.rpc<HcMachineView>("machine.add", request, 120_000);
    try {
      const machines = await this.listMachines();
      const current = machines.find((machine) => machine.name === added.name);
      if (current) return current;
    } catch {
      // Fall back to the add result if the follow-up list call fails.
    }
    return { ...added, state: added.state || "connected" };
  }

  async machineConnect(machine: string): Promise<HcMachineView> {
    return this.connection.rpc("machine.connect", { machine }, 30_000);
  }

  async machineRm(machine: string): Promise<unknown> {
    return this.connection.rpc("machine.rm", { machine }, 30_000);
  }
}

export function normalizeHcStatus(value: unknown): HcStatus | null {
  if (!value) return null;
  if (typeof value === "string") {
    return { state: value };
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.state === "string") {
      return {
        state: obj.state,
        ...(typeof obj.app === "string" ? { app: obj.app } : {}),
        ...(obj.kind === null || typeof obj.kind === "string" ? { kind: obj.kind } : {}),
        ...(typeof obj.msg === "string" ? { msg: obj.msg } : {}),
        ...(typeof obj.progress === "number" ? { progress: obj.progress } : {}),
        ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      };
    }
  }
  return null;
}
