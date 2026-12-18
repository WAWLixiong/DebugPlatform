// Build the React frontend with esbuild.
// We intentionally do not use `vite build` because Vite's Rollup native binary
// can be blocked by Windows Application Control policies on locked-down hosts.
import { build } from "esbuild";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "packages", "web");
const distDir = path.join(webDir, "dist");

if (!existsSync(path.join(webDir, "src", "main.tsx"))) {
  console.error(`web entry not found under ${webDir}`);
  process.exit(1);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(path.join(distDir, "assets"), { recursive: true });

const startedAt = Date.now();
const result = await build({
  absWorkingDir: webDir,
  entryPoints: { main: "src/main.tsx" },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  outdir: path.join(distDir, "assets"),
  entryNames: "[name]-[hash]",
  chunkNames: "chunk-[hash]",
  assetNames: "[name]-[hash]",
  loader: {
    ".css": "css",
    ".png": "file",
    ".jpg": "file",
    ".jpeg": "file",
    ".gif": "file",
    ".svg": "file",
    ".webp": "file",
    ".woff": "file",
    ".woff2": "file",
    ".ttf": "file",
    ".eot": "file",
  },
  jsx: "automatic",
  minify: true,
  sourcemap: false,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  metafile: true,
  logLevel: "warning",
});

const outputs = Object.entries(result.metafile.outputs);
const toRel = (outputPath) => {
  const abs = path.resolve(webDir, outputPath);
  return path.relative(distDir, abs).split(path.sep).join("/");
};
const entry = outputs.find(
  ([, meta]) => meta.entryPoint && meta.entryPoint.replace(/\\/g, "/").endsWith("src/main.tsx") && !meta.entryPoint.endsWith(".css"),
);
const cssFiles = outputs.filter(([file]) => file.endsWith(".css")).map(([file]) => toRel(file));

if (!entry) {
  console.error("esbuild did not produce an entry chunk for src/main.tsx");
  process.exit(1);
}

const entryHref = `/${toRel(entry[0])}`;
const cssLinks = cssFiles.map((file) => `    <link rel="stylesheet" href="/${file}" />`).join("\n");
const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AI 问题定位平台</title>
${cssLinks}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${entryHref}"></script>
  </body>
</html>
`;
writeFileSync(path.join(distDir, "index.html"), html, "utf8");

let totalBytes = 0;
for (const [file] of outputs) {
  try {
    const { size } = statSync(path.resolve(webDir, file));
    totalBytes += size;
  } catch {
    // ignore
  }
}
console.log(
  `web build ok in ${Date.now() - startedAt}ms: ${outputs.length} files, ${(totalBytes / 1024).toFixed(1)} KB -> ${path.relative(root, distDir)}`,
);
console.log(`  entry: ${entryHref}${cssFiles.length ? `, css: ${cssFiles.map((f) => `/${f}`).join(", ")}` : ""}`);
