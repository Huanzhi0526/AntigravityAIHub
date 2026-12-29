import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { zipSync } from "fflate";

const DETERMINISTIC_ZIP_MTIME = new Date("2026-01-01T00:00:00.000Z");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pluginSourceDir = path.join(repoRoot, "plugin");
const buildPluginDir = path.join(repoRoot, "build", "plugin");
const buildBinDir = path.join(buildPluginDir, "bin");
const distDir = path.join(repoRoot, "dist");

const ALLOWED_PLUGIN_FILES = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "assets/logo.svg",
  "skills/ai-hub/SKILL.md",
];

function collectRelativeFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRelativeFiles(fullPath, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, fullPath).split(path.sep).join("/");
      results.push({ rel, fullPath });
    }
  }
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

async function buildPanelHtml() {
  const panelBuild = await esbuild.build({
    entryPoints: [path.join(repoRoot, "src", "panel", "main.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: ["es2022"],
    minify: true,
    write: false,
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  const jsFile = panelBuild.outputFiles[0];
  if (!jsFile) {
    throw new Error("Panel JS bundle produced no output.");
  }

  const cssRaw = fs.readFileSync(path.join(repoRoot, "src", "panel", "styles.css"), "utf-8");
  const cssBuild = await esbuild.transform(cssRaw, {
    loader: "css",
    minify: true,
  });

  const template = fs.readFileSync(path.join(repoRoot, "src", "panel", "index.html"), "utf-8");
  const safeJs = jsFile.text.replace(/<\/script/gi, "<\\/script");
  const safeCss = cssBuild.code.replace(/<\/style/gi, "<\\/style");

  const finalHtml = template
    .replace("<!-- INLINE_STYLE_PLACEHOLDER -->", () => `<style>${safeCss}</style>`)
    .replace("<!-- INLINE_SCRIPT_PLACEHOLDER -->", () => `<script>${safeJs}</script>`);

  const bytes = Buffer.byteLength(finalHtml, "utf-8");
  if (bytes >= 10 * 1024 * 1024) {
    throw new Error(`Bundled panel.html exceeds 10 MiB limit (${bytes} bytes).`);
  }

  fs.mkdirSync(buildBinDir, { recursive: true });
  const outPath = path.join(buildBinDir, "panel.html");
  fs.writeFileSync(outPath, finalHtml, "utf-8");
  return { outPath, bytes };
}

async function buildServerBundle() {
  const outPath = path.join(buildBinDir, "ai-hub-server.mjs");
  await esbuild.build({
    entryPoints: [path.join(repoRoot, "src", "server", "index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node24"],
    outfile: outPath,
    minify: false,
    sourcemap: false,
    external: ["node:*"],
    banner: {
      js: 'import { createRequire as __aiHubCreateRequire } from "node:module"; const require = __aiHubCreateRequire(import.meta.url);',
    },
  });
  const bytes = fs.statSync(outPath).size;
  return { outPath, bytes };
}

function copyAllowlistedPluginAssets() {
  for (const rel of ALLOWED_PLUGIN_FILES) {
    const src = path.join(pluginSourceDir, ...rel.split("/"));
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required plugin asset: ${rel}`);
    }
    const dst = path.join(buildPluginDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function createPluginZip(pluginName, pluginVersion) {
  fs.mkdirSync(distDir, { recursive: true });
  const zipEntries = {};
  const fileDigests = [];
  for (const { rel, fullPath } of collectRelativeFiles(buildPluginDir)) {
    const raw = fs.readFileSync(fullPath);
    zipEntries[rel] = new Uint8Array(raw);
    fileDigests.push({
      relativePath: rel,
      sizeBytes: raw.byteLength,
      sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    });
  }
  const zipBytes = zipSync(zipEntries, { level: 6, mtime: DETERMINISTIC_ZIP_MTIME });
  const zipFileName = `${pluginName}-${pluginVersion}.zip`;
  const zipPath = path.join(distDir, zipFileName);
  fs.writeFileSync(zipPath, zipBytes);

  const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
  const manifestPayload = {
    manifestSchemaVersion: 1,
    pluginName,
    pluginVersion,
    databaseSchemaVersion: 5,
    deterministicZipMtime: DETERMINISTIC_ZIP_MTIME.toISOString(),
    zipFileName,
    zipSizeBytes: zipBytes.byteLength,
    zipSha256,
    fileCount: fileDigests.length,
    files: fileDigests,
  };
  const manifestPath = path.join(distDir, `${pluginName}-${pluginVersion}.manifest.json`);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`, "utf-8");

  return {
    zipPath,
    manifestPath,
    zipSha256,
    bytes: zipBytes.byteLength,
    fileCount: fileDigests.length,
  };
}

async function main() {
  fs.rmSync(buildPluginDir, { recursive: true, force: true });
  fs.mkdirSync(buildBinDir, { recursive: true });

  const manifest = JSON.parse(
    fs.readFileSync(path.join(pluginSourceDir, "plugin.json"), "utf-8"),
  );
  const pluginName = manifest.name || "ai-hub";
  const pluginVersion = manifest.version || "0.1.0";

  copyAllowlistedPluginAssets();
  const panel = await buildPanelHtml();
  const server = await buildServerBundle();
  const zip = createPluginZip(pluginName, pluginVersion);

  console.log(`[build] plugin dir: build/plugin/`);
  console.log(`[build] panel.html: ${(panel.bytes / 1024).toFixed(1)} KiB`);
  console.log(`[build] ai-hub-server.mjs: ${(server.bytes / 1024).toFixed(1)} KiB`);
  console.log(
    `[build] zip archive: dist/${path.basename(zip.zipPath)} (${(zip.bytes / 1024).toFixed(
      1,
    )} KiB, ${zip.fileCount} files, sha256=${zip.zipSha256.slice(0, 16)}...)`,
  );
  console.log(`[build] package manifest: dist/${path.basename(zip.manifestPath)}`);
}

await main();
