// Install static HC templates for every configured agent/role pair into the
// local HC templates directory and every connected remote machine.
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../packages/server/src/config.ts";
import { HcConnection } from "../packages/server/src/hc/connection.ts";
import { HcClient } from "../packages/server/src/hc/client.ts";
import { EXECUTION_ROLES, buildTemplateMarkdown } from "../packages/server/src/agent/adapter.ts";
import { createAdapter } from "../packages/server/src/agent/mod.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { config } = loadConfig(root);

function localTemplatesDir() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "herdr-core", "templates");
  }
  return path.join(os.homedir(), ".config", "herdr-core", "templates");
}

const templates = [];
for (const agentType of Object.keys(config.agents)) {
  const adapter = createAdapter(agentType, config);
  for (const role of EXECUTION_ROLES) {
    const name = adapter.templateName(role);
    const content = buildTemplateMarkdown(adapter, role, null);
    templates.push({ name, role, agentType, content });
  }
}

const dir = localTemplatesDir();
mkdirSync(dir, { recursive: true });
for (const tpl of templates) {
  writeFileSync(path.join(dir, `${tpl.name}.md`), tpl.content, "utf8");
}
console.log(`[install-templates] local (${dir}): ${templates.length} templates installed`);
console.log(`  ${templates.map((t) => t.name).join(", ")}`);

const connection = new HcConnection({
  hcPath: config.hcPath,
  session: config.hcSession,
  eventLabels: { issue_platform: "install" },
  autoSubscribeEvents: false,
});
const client = new HcClient(connection);

const up = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("HC connection timed out")), 20_000);
  timer.unref?.();
  connection.once("up", () => {
    clearTimeout(timer);
    resolve();
  });
  connection.once("down", (reason) => {
    clearTimeout(timer);
    reject(new Error(String(reason)));
  });
});

try {
  connection.start();
  await up;
  const machines = await client.listMachines();
  const remotes = machines.filter((m) => m.name && m.state === "connected");
  if (remotes.length === 0) {
    console.log("[install-templates] no connected remote machines; skipped remote deployment");
  }
  for (const machine of remotes) {
    try {
      const probe = await client.exec({
        on: machine.name,
        argv: ["sh", "-c", 'printf "%s" "$HOME"'],
        timeoutSeconds: 15,
      });
      const home = probe.stdout.trim();
      if (probe.code !== 0 || !home) {
        console.warn(`[install-templates] ${machine.name}: cannot resolve $HOME (${probe.stderr.trim().slice(0, 120)})`);
        continue;
      }
      const remoteDir = `${home}/.config/herdr-core/templates`;
      for (const tpl of templates) {
        await client.writeFile({
          on: machine.name,
          path: `${remoteDir}/${tpl.name}.md`,
          data: Buffer.from(tpl.content, "utf8"),
        });
      }
      console.log(`[install-templates] ${machine.name}: ${templates.length} templates installed into ${remoteDir}`);
    } catch (error) {
      console.warn(`[install-templates] ${machine.name}: failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
} catch (error) {
  console.warn(`[install-templates] HC unavailable, remote templates not installed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  connection.stop();
}
await new Promise((resolve) => setTimeout(resolve, 100));
process.exit(0);
