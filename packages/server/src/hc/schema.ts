import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import type { HcHello } from "./connection.ts";

const execFileAsync = promisify(execFile);

export const REQUIRED_HC_METHODS = [
  "hello",
  "server.status",
  "terminal.run",
  "terminal.list",
  "terminal.get",
  "terminal.read",
  "terminal.kill",
  "terminal.send",
  "terminal.attach",
  "terminal.label",
  "terminal.keys",
  "terminal.put",
  "file.read",
  "file.write",
  "machine.exec",
  "machine.list",
  "machine.add",
  "machine.connect",
  "events.subscribe",
  "templates.list",
];

export interface HcCompatibilityReport {
  ok: boolean;
  version: string;
  expectedVersion: string;
  generation: number | null;
  missingMethods: string[];
  schemaBaselineVersion: string | null;
  warnings: string[];
}

export async function fetchHcSchema(hcPath: string): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(hcPath, ["schema"], {
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

export async function exportSchemaBaseline(hcPath: string, targetPath: string): Promise<{ version: string; methods: number }> {
  const schema = await fetchHcSchema(hcPath);
  writeFileSync(targetPath, JSON.stringify(schema, null, 2) + "\n", "utf8");
  const info = (schema.info ?? {}) as Record<string, unknown>;
  const methods = Array.isArray(schema.methods) ? schema.methods.length : 0;
  return { version: String(info.version ?? "unknown"), methods };
}

export function loadSchemaBaseline(targetPath: string): Record<string, unknown> | null {
  if (!existsSync(targetPath)) return null;
  try {
    return JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function checkHcCompatibility(
  hello: HcHello | null,
  expectedVersion: string,
  schemaBaselinePath: string,
): HcCompatibilityReport {
  const warnings: string[] = [];
  const baseline = loadSchemaBaseline(schemaBaselinePath);
  const baselineInfo = baseline ? ((baseline.info ?? {}) as Record<string, unknown>) : null;
  const schemaBaselineVersion = baselineInfo ? String(baselineInfo.version ?? "unknown") : null;
  if (!baseline) {
    warnings.push(`HC schema baseline not found at ${schemaBaselinePath}; run npm run verify:hc to record it.`);
  }
  if (!hello) {
    return {
      ok: false,
      version: "unknown",
      expectedVersion,
      generation: null,
      missingMethods: [...REQUIRED_HC_METHODS],
      schemaBaselineVersion,
      warnings: [...warnings, "HC connection is not established."],
    };
  }
  const methods = new Set(hello.methods ?? []);
  const missingMethods = REQUIRED_HC_METHODS.filter((m) => !methods.has(m));
  if (hello.version !== expectedVersion) {
    warnings.push(`HC version ${hello.version} differs from pinned expected version ${expectedVersion}.`);
  }
  if (schemaBaselineVersion && schemaBaselineVersion !== hello.version) {
    warnings.push(
      `HC version ${hello.version} differs from saved schema baseline ${schemaBaselineVersion}; run contract checks before upgrading.`,
    );
  }
  if (missingMethods.length > 0) {
    warnings.push(`HC is missing required methods: ${missingMethods.join(", ")}`);
  }
  return {
    ok: missingMethods.length === 0 && hello.generation === 1,
    version: hello.version,
    expectedVersion,
    generation: hello.generation ?? null,
    missingMethods,
    schemaBaselineVersion,
    warnings,
  };
}
