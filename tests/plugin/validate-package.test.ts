import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { detectSensitivePatterns } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const buildPluginDir = path.join(repoRoot, "build", "plugin");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.3.0.zip");
const distManifestPath = path.join(repoRoot, "dist", "ai-hub-0.3.0.manifest.json");

const ALLOWED_TOP_LEVEL_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const FORBIDDEN_FILE_PATTERNS = [
  /HANDOFF\.md$/i,
  /\.sqlite/i,
  /\.db$/i,
  /\.env/i,
  /^tests\//i,
  /^src\//i,
  /^node_modules\//i,
];

describe("Plugin package manifest, hygiene, and agy strict validation", () => {
  it("keeps manifest strictly within allowed keys and excludes handoff/source/test/sensitive files", () => {
    assert.ok(fs.existsSync(buildPluginDir), "build/plugin directory must exist");
    assert.ok(fs.existsSync(distZipPath), "dist/ai-hub-0.3.0.zip must exist");

    const manifestPath = path.join(buildPluginDir, "plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    for (const key of Object.keys(manifest)) {
      assert.ok(
        ALLOWED_TOP_LEVEL_MANIFEST_KEYS.has(key),
        `Unexpected top-level plugin.json field: ${key}`,
      );
    }
    assert.equal(manifest.name, "ai-hub");
    assert.equal(manifest.version, "0.3.0");

    const mcpConfigRaw = fs.readFileSync(path.join(buildPluginDir, "mcp_config.json"), "utf-8");
    assert.ok(mcpConfigRaw.includes("${PLUGIN_ROOT}"));
    assert.ok(mcpConfigRaw.includes("${PLUGIN_DATA}"));

    const zipBytes = new Uint8Array(fs.readFileSync(distZipPath));
    const entries = unzipSync(zipBytes);
    const entryNames = Object.keys(entries).sort();

    assert.ok(entryNames.includes("plugin.json"));
    assert.ok(entryNames.includes("mcp_config.json"));
    assert.ok(entryNames.includes("assets/logo.svg"));
    assert.ok(entryNames.includes("skills/ai-hub/SKILL.md"));
    assert.ok(entryNames.includes("bin/ai-hub-server.mjs"));
    assert.ok(entryNames.includes("bin/panel.html"));

    for (const entryName of entryNames) {
      for (const forbidden of FORBIDDEN_FILE_PATTERNS) {
        assert.ok(!forbidden.test(entryName), `Forbidden file packaged in zip: ${entryName}`);
      }
      const content = Buffer.from(entries[entryName]!).toString("utf-8");
      const leaks = detectSensitivePatterns(content);
      assert.equal(
        leaks.length,
        0,
        `Sensitive pattern(s) ${leaks.join(", ")} found in packaged file ${entryName}`,
      );
    }

    const panelHtml = Buffer.from(entries["bin/panel.html"]!).toString("utf-8");
    assert.ok(Buffer.byteLength(panelHtml, "utf-8") < 10 * 1024 * 1024);
    assert.ok(!/<script[^>]+src=/i.test(panelHtml), "panel.html must inline all scripts");
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(panelHtml), "panel.html must inline all CSS");
  });

  it("passes agy plugin validate --strict --json with zero errors and zero warnings for both directory and zip", () => {
    for (const target of [buildPluginDir, distZipPath]) {
      const stdout = execFileSync(
        "agy",
        ["plugin", "validate", target, "--strict", "--json"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const report = JSON.parse(stdout) as {
        name: string;
        components: { mcpServers: number; skills: number };
        findings: Array<{ severity: string; message?: string }>;
      };
      assert.equal(report.name, "ai-hub");
      assert.equal(report.components.mcpServers, 1);
      assert.equal(report.components.skills, 1);
      assert.equal(
        report.findings.length,
        0,
        `Expected zero findings for ${target}, got: ${JSON.stringify(report.findings)}`,
      );
    }
  });

  it("produces a sanitized deterministic dist manifest with matching zip and per-file SHA-256 digests", () => {
    assert.ok(fs.existsSync(distManifestPath), "dist/ai-hub-0.3.0.manifest.json must exist");
    const rawManifest = fs.readFileSync(distManifestPath, "utf-8");
    assert.equal(
      detectSensitivePatterns(rawManifest).length,
      0,
      "dist manifest must contain zero sensitive patterns or personal paths",
    );

    const parsed = JSON.parse(rawManifest) as {
      pluginName: string;
      pluginVersion: string;
      databaseSchemaVersion: number;
      zipFileName: string;
      zipSizeBytes: number;
      zipSha256: string;
      fileCount: number;
      files: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
    };

    assert.equal(parsed.pluginName, "ai-hub");
    assert.equal(parsed.pluginVersion, "0.3.0");
    assert.equal(parsed.databaseSchemaVersion, 5);
    assert.equal(parsed.zipFileName, "ai-hub-0.3.0.zip");
    assert.equal(parsed.fileCount, parsed.files.length);
    assert.ok(parsed.fileCount >= 7);

    const zipBytes = fs.readFileSync(distZipPath);
    const actualZipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");
    assert.equal(parsed.zipSizeBytes, zipBytes.byteLength);
    assert.equal(parsed.zipSha256, actualZipSha);

    for (const fileEntry of parsed.files) {
      const diskPath = path.join(buildPluginDir, ...fileEntry.relativePath.split("/"));
      assert.ok(fs.existsSync(diskPath), `Missing build file: ${fileEntry.relativePath}`);
      const content = fs.readFileSync(diskPath);
      const actualSha = crypto.createHash("sha256").update(content).digest("hex");
      assert.equal(fileEntry.sizeBytes, content.byteLength);
      assert.equal(fileEntry.sha256, actualSha);
    }
  });
});
