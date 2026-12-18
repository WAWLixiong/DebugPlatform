// Verify the local herdr-core (HC) installation against the pinned version and
// required JSON-RPC methods, and refresh the schema baseline (hc-schema.json).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../packages/server/src/config.ts";
import { HcConnection } from "../packages/server/src/hc/connection.ts";
import { HcClient } from "../packages/server/src/hc/client.ts";
import { checkHcCompatibility, exportSchemaBaseline } from "../packages/server/src/hc/schema.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { config } = loadConfig(root);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

console.log(`[verify-hc] hcPath=${config.hcPath} expectedVersion=${config.hcExpectedVersion}`);
console.log(`[verify-hc] schema baseline target: ${config.hcSchemaPath}`);

let baseline;
try {
  baseline = await exportSchemaBaseline(config.hcPath, config.hcSchemaPath);
  console.log(`[verify-hc] schema baseline saved: version=${baseline.version} methods=${baseline.methods}`);
} catch (error) {
  console.error(`[verify-hc] failed to export schema baseline: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const connection = new HcConnection({
  hcPath: config.hcPath,
  session: config.hcSession,
  eventLabels: { issue_platform: "verify" },
  autoSubscribeEvents: true,
});
const client = new HcClient(connection);

const up = new Promise((resolve, reject) => {
  connection.once("up", resolve);
  const onDown = (reason) => {
    // "down" during startup is fatal for this verification run.
    connection.off("up", resolve);
    reject(new Error(String(reason)));
  };
  connection.once("down", onDown);
  connection.on("up", () => connection.off("down", onDown));
});

let exitCode = 0;
try {
  connection.start();
  await withTimeout(up, 25_000, "HC connect/hello/events.subscribe");

  const hello = connection.hello;
  const report = checkHcCompatibility(hello, config.hcExpectedVersion, config.hcSchemaPath);
  const [status, machines, templates] = await Promise.all([
    client.serverStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    client.listMachines().catch((error) => {
      console.warn(`[verify-hc] machine.list failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }),
    client.templatesList().catch(() => []),
  ]);

  console.log(`[verify-hc] connected: version=${hello?.version} generation=${hello?.generation} core=${hello?.core?.name ?? "?"}`);
  console.log(`[verify-hc] methods advertised: ${hello?.methods?.length ?? 0}; required: ${report.missingMethods.length === 0 ? "all present" : `missing ${report.missingMethods.join(", ")}`}`);
  console.log(`[verify-hc] events.subscribe ok, sequence=${connection.sequence}`);
  console.log(`[verify-hc] server.status: ${JSON.stringify(status).slice(0, 400)}`);
  console.log(`[verify-hc] machines (${machines.length}): ${machines.map((m) => `${m.name}:${m.state}@${m.version}`).join(", ") || "(none)"}`);
  console.log(`[verify-hc] templates (${templates.length}): ${templates.map((t) => t.name).join(", ") || "(none)"}`);
  for (const warning of report.warnings) console.warn(`[verify-hc] warning: ${warning}`);
  if (report.ok) {
    console.log("[verify-hc] OK: HC is compatible with the platform contract.");
  } else {
    console.error("[verify-hc] FAILED: HC compatibility check did not pass.");
    exitCode = 1;
  }
} catch (error) {
  console.error(`[verify-hc] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  connection.stop();
}
// Give child process a moment to exit, then return.
await new Promise((resolve) => setTimeout(resolve, 150));
process.exit(exitCode);
