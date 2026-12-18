import type { MachineCapabilities, MachineView } from "@platform/shared";
import type { PlatformConfig } from "../config.ts";
import { requireAdmin, type AuthService, type RequestActor } from "../auth.ts";
import type { EventBus } from "../bus.ts";
import type { HcClient } from "../hc/client.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import { errorMessage, HttpError, uuid } from "../util.ts";

interface ProbeOutput {
  os?: string;
  arch?: string;
  home?: string;
  [key: string]: unknown;
}

function posixProbeScript(commands: string[]): string {
  const list = commands.map((c) => `'${c}'`).join(" ");
  return [
    // HC exec starts a non-interactive shell that does not source ~/.bashrc or
    // ~/.profile, so version managers (fnm, nvm, volta, bun, mise) are not on
    // PATH. Add their common install directories before probing.
    'for d in "$HOME/.local/share/fnm/aliases/default/bin" "$HOME/.local/share/fnm/current/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/bin" "$HOME/.cargo/bin"; do',
    '  [ -d "$d" ] && PATH="$d:$PATH"',
    "done",
    'for d in "$HOME"/.local/share/fnm/node-versions/*/installation/bin "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/mise/installs/node/*/bin; do',
    '  [ -d "$d" ] && PATH="$PATH:$d"',
    "done",
    "export PATH",
    "os=$(uname -s 2>/dev/null | tr 'A-Z' 'a-z')",
    'arch=$(uname -m 2>/dev/null || true)',
    'home="$HOME"',
    `printf '{"os":"%s","arch":"%s","home":"%s"' "$os" "$arch" "$home"`,
    `for c in ${list}; do`,
    '  p=$(command -v "$c" 2>/dev/null || true)',
    `  printf ',"%s":"%s"' "$c" "$p"`,
    "done",
    "printf '}'",
    "",
  ].join("\n");
}

function powershellProbeScript(commands: string[]): string {
  const list = commands.map((c) => `'${c.replace(/'/g, "''")}'`).join(",");
  return [
    `$names = @(${list})`,
    "$h = [ordered]@{ os = 'windows'; arch = $env:PROCESSOR_ARCHITECTURE; home = $env:USERPROFILE }",
    "foreach ($n in $names) {",
    "  $c = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if ($c) { $h[$n] = $c.Source } else { $h[$n] = $null }",
    "}",
    "$h | ConvertTo-Json -Compress",
  ].join("; ");
}

function parseProbeJson(text: string): ProbeOutput | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    return parsed as ProbeOutput;
  } catch {
    return null;
  }
}

function normalizeOs(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.toLowerCase();
  if (value.includes("win")) return "windows";
  if (value.includes("darwin") || value.includes("mac")) return "darwin";
  if (value.includes("linux")) return "linux";
  return value;
}

export interface MachinePatch {
  displayName?: string;
  maxConcurrent?: number;
  enabled?: boolean;
  status?: "online" | "offline" | "maintenance";
  agentTypes?: string[];
  capabilities?: Record<string, unknown>;
}

export class MachineService {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly hc: HcClient;
  private readonly bus: EventBus;
  private readonly auth: AuthService;
  private refreshing: Promise<MachineView[]> | null = null;

  constructor(deps: {
    store: PlatformStore;
    config: PlatformConfig;
    hc: HcClient;
    bus: EventBus;
    auth: AuthService;
  }) {
    this.store = deps.store;
    this.config = deps.config;
    this.hc = deps.hc;
    this.bus = deps.bus;
    this.auth = deps.auth;
  }

  private probeCommands(): string[] {
    const set = new Set<string>(["git", "node", "sh"]);
    for (const cfg of Object.values(this.config.agents)) {
      const cmd = cfg.command.trim().split(/\s+/)[0] ?? "";
      if (/^[A-Za-z0-9_.-]+$/.test(cmd)) set.add(cmd);
    }
    return [...set];
  }

  private async probe(machine: MachineView): Promise<{ capabilities: MachineCapabilities; agentTypes: string[] }> {
    const commands = this.probeCommands();
    const on = machine.hcName;
    const isLocalWindows = on === null && process.platform === "win32";
    const candidates: string[][] = [];
    if (isLocalWindows) {
      candidates.push(["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellProbeScript(commands)]);
      candidates.push(["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellProbeScript(commands)]);
    } else {
      candidates.push(["sh", "-c", posixProbeScript(commands)]);
      candidates.push(["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellProbeScript(commands)]);
    }
    let lastError = "probe failed";
    for (const argv of candidates) {
      try {
        const result = await this.hc.exec({ on, argv, timeoutSeconds: 30 });
        if (result.code !== 0 && !result.stdout.trim()) {
          lastError = `probe exited ${result.code ?? "?"}: ${result.stderr.trim().slice(0, 200)}`;
          continue;
        }
        const parsed = parseProbeJson(result.stdout);
        if (!parsed) {
          lastError = `probe output not JSON: ${result.stdout.slice(0, 120)}`;
          continue;
        }
        const os = normalizeOs(parsed.os);
        const home = typeof parsed.home === "string" && parsed.home.trim() ? parsed.home.trim() : undefined;
        if (!home) {
          lastError = "probe did not return home directory";
          continue;
        }
        const agentTypes: string[] = [];
        const agents: Record<string, boolean> = {};
        for (const [agentType, cfg] of Object.entries(this.config.agents)) {
          const cmd = cfg.command.trim().split(/\s+/)[0] ?? "";
          const value = parsed[cmd] ?? parsed[agentType];
          const ok = typeof value === "string" && value.trim().length > 0;
          agents[agentType] = ok;
          if (ok) agentTypes.push(agentType);
        }
        const commandsFound: Record<string, string | null> = {};
        for (const cmd of commands) {
          const value = parsed[cmd];
          commandsFound[cmd] = typeof value === "string" && value.trim() ? value.trim() : null;
        }
        const capabilities: MachineCapabilities = {
          ...(os ? { os } : {}),
          ...(typeof parsed.arch === "string" && parsed.arch ? { arch: parsed.arch } : {}),
          home,
          node: commandsFound.node ?? null,
          git: commandsFound.git ?? null,
          shell: commandsFound.sh ?? null,
          agents,
          commands: commandsFound,
          labels: [],
        };
        return { capabilities, agentTypes };
      } catch (error) {
        lastError = errorMessage(error);
      }
    }
    throw new Error(lastError);
  }

  async refreshAll(): Promise<MachineView[]> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<MachineView[]> {
    if (!this.hc.connected) {
      for (const machine of this.store.listMachines()) {
        if (machine.status !== "maintenance") {
          this.store.updateMachine(machine.id, {
            status: "offline",
            hcState: "disconnected",
            healthError: "HC 未连接",
          });
        }
      }
      return this.store.listMachines();
    }
    const hello = this.hc.hello;
    const now = Date.now();

    // Local machine (hcName = null).
    const existingLocal = this.store.getMachineByHcName(null);
    const localId = existingLocal?.id ?? uuid();
    const localHost = hello?.core?.name ?? "local";
    this.store.upsertMachine({
      id: localId,
      hcName: null,
      displayName: existingLocal?.displayName ?? "本机",
      status: existingLocal?.status === "maintenance" ? "maintenance" : "online",
      hcState: "connected",
      hcVersion: hello?.version ?? null,
      host: localHost,
      maxConcurrent: existingLocal?.maxConcurrent ?? 2,
      enabled: existingLocal?.enabled ?? true,
    });
    this.store.updateMachine(localId, { lastSeenAt: now });

    // Remote machines known to the central HC.
    let remoteMachines: Awaited<ReturnType<HcClient["listMachines"]>> = [];
    try {
      remoteMachines = await this.hc.listMachines();
    } catch (error) {
      log.warn(`读取 HC 机器列表失败：${errorMessage(error)}`);
    }
    const remoteNames = new Set<string>();
    for (const remote of remoteMachines) {
      if (!remote.name) continue;
      remoteNames.add(remote.name);
      const existing = this.store.getMachineByHcName(remote.name);
      const hcOnline = remote.state === "connected";
      this.store.upsertMachine({
        id: existing?.id ?? uuid(),
        hcName: remote.name,
        displayName: existing?.displayName ?? remote.name,
        status: existing?.status === "maintenance" ? "maintenance" : hcOnline ? "online" : "offline",
        hcState: remote.state ?? "unknown",
        hcVersion: remote.version ?? null,
        host: remote.host ?? null,
        maxConcurrent: existing?.maxConcurrent ?? 2,
        enabled: existing?.enabled ?? true,
      });
    }
    for (const machine of this.store.listMachines()) {
      if (machine.hcName !== null && !remoteNames.has(machine.hcName)) {
        this.store.updateMachine(machine.id, {
          status: machine.status === "maintenance" ? "maintenance" : "offline",
          hcState: "missing",
          healthError: "HC 机器列表中不存在该机器",
        });
      }
    }

    const machines = this.store.listMachines();
    await Promise.all(
      machines.map(async (machine) => {
        const hcOnline =
          machine.hcName === null ? true : remoteNames.has(machine.hcName) && machine.status !== "offline" && machine.hcState !== "missing";
        if (!hcOnline) {
          this.store.updateMachine(machine.id, {
            lastHealthAt: Date.now(),
            healthError: machine.healthError ?? `HC 状态：${machine.hcState}`,
          });
          return;
        }
        try {
          const probe = await this.probe(machine);
          const current = this.store.getMachine(machine.id);
          const status = current?.status === "maintenance" ? "maintenance" : "online";
          this.store.updateMachine(machine.id, {
            status,
            capabilities: probe.capabilities,
            agentTypes: probe.agentTypes,
            lastHealthAt: Date.now(),
            lastSeenAt: Date.now(),
            healthError: null,
          });
        } catch (error) {
          const current = this.store.getMachine(machine.id);
          this.store.updateMachine(machine.id, {
            status: current?.status === "maintenance" ? "maintenance" : "offline",
            lastHealthAt: Date.now(),
            healthError: `能力探测失败：${errorMessage(error)}`,
          });
        }
      }),
    );

    for (const machine of this.store.listMachines()) {
      this.bus.publish({ type: "machine.updated", ts: Date.now(), payload: { machineId: machine.id } });
    }
    return this.store.listMachines();
  }

  async refreshOne(id: string): Promise<MachineView> {
    if (!this.store.getMachine(id)) throw new HttpError(404, "机器不存在");
    await this.refreshAll();
    const machine = this.store.getMachine(id);
    if (!machine) throw new HttpError(404, "机器不存在");
    return machine;
  }

  patch(actor: RequestActor, id: string, patch: MachinePatch): MachineView {
    requireAdmin(actor.user);
    const existing = this.store.getMachine(id);
    if (!existing) throw new HttpError(404, "机器不存在");
    const update: Parameters<PlatformStore["updateMachine"]>[1] = {};
    if (patch.displayName !== undefined) {
      const name = patch.displayName.trim();
      if (!name || name.length > 64) throw new HttpError(400, "机器显示名称需为 1-64 个字符");
      update.displayName = name;
    }
    if (patch.maxConcurrent !== undefined) {
      const value = Number(patch.maxConcurrent);
      if (!Number.isFinite(value) || value < 1 || value > 64) throw new HttpError(400, "maxConcurrent 需在 1-64 之间");
      update.maxConcurrent = Math.floor(value);
    }
    if (patch.enabled !== undefined) update.enabled = Boolean(patch.enabled);
    if (patch.status !== undefined) {
      if (!["online", "offline", "maintenance"].includes(patch.status)) {
        throw new HttpError(400, "status 必须是 online、offline 或 maintenance");
      }
      update.status = patch.status;
      if (patch.status !== "offline") update.healthError = null;
    }
    if (patch.agentTypes !== undefined) {
      if (!Array.isArray(patch.agentTypes)) throw new HttpError(400, "agentTypes 必须是数组");
      update.agentTypes = patch.agentTypes.map((item) => String(item)).filter(Boolean);
    }
    if (patch.capabilities !== undefined) {
      if (!patch.capabilities || typeof patch.capabilities !== "object" || Array.isArray(patch.capabilities)) {
        throw new HttpError(400, "capabilities 必须是对象");
      }
      update.capabilities = { ...existing.capabilities, ...patch.capabilities };
    }
    const updated = this.store.updateMachine(id, update);
    if (!updated) throw new HttpError(404, "机器不存在");
    this.auth.audit(actor, "machine.update", "machine", id, { ...patch });
    this.bus.publish({ type: "machine.updated", ts: Date.now(), payload: { machineId: id } });
    return updated;
  }
}
