import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const manifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "plugin", "plugin.json"), "utf-8"),
);
const pluginName = manifest.name || "ai-hub";
const pluginVersion = manifest.version || "0.4.0";

const targets = [
  { label: "plugin directory", targetPath: path.join(repoRoot, "build", "plugin") },
  {
    label: "plugin zip",
    targetPath: path.join(repoRoot, "dist", `${pluginName}-${pluginVersion}.zip`),
  },
];

let failed = false;

for (const item of targets) {
  if (!fs.existsSync(item.targetPath)) {
    console.error(`[validate] missing ${item.label}: ${item.targetPath}. Run npm run build first.`);
    process.exit(1);
  }

  try {
    const stdout = execFileSync(
      "agy",
      ["plugin", "validate", item.targetPath, "--strict", "--json"],
      {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const parsed = JSON.parse(stdout);
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    const errors = findings.filter((f) => f.severity === "error");
    const warnings = findings.filter((f) => f.severity === "warning");

    console.log(
      `[validate] PASS (${item.label}): errors=${errors.length}, warnings=${warnings.length}, notes=${findings.length - errors.length - warnings.length}`,
    );
    if (errors.length > 0 || warnings.length > 0) {
      console.error(JSON.stringify(parsed, null, 2));
      failed = true;
    }
  } catch (error) {
    failed = true;
    console.error(`[validate] FAIL (${item.label})`);
    if (error && typeof error === "object" && "stdout" in error && error.stdout) {
      console.error(String(error.stdout));
    }
    if (error && typeof error === "object" && "stderr" in error && error.stderr) {
      console.error(String(error.stderr));
    }
  }
}

const manifestSummaryPath = path.join(
  repoRoot,
  "dist",
  `${pluginName}-${pluginVersion}.manifest.json`,
);
if (!fs.existsSync(manifestSummaryPath)) {
  console.error(`[validate] FAIL: missing package manifest summary ${manifestSummaryPath}`);
  failed = true;
} else {
  const summary = JSON.parse(fs.readFileSync(manifestSummaryPath, "utf-8"));
  const zipPath = path.join(repoRoot, "dist", `${pluginName}-${pluginVersion}.zip`);
  const actualZipSha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(zipPath))
    .digest("hex");
  if (summary.zipSha256 !== actualZipSha256) {
    console.error(
      `[validate] FAIL (manifest): zip SHA-256 mismatch (manifest=${summary.zipSha256}, actual=${actualZipSha256})`,
    );
    failed = true;
  } else {
    let fileMismatch = false;
    for (const fileItem of summary.files ?? []) {
      const diskPath = path.join(repoRoot, "build", "plugin", ...fileItem.relativePath.split("/"));
      if (!fs.existsSync(diskPath)) {
        console.error(`[validate] FAIL (manifest): missing build file ${fileItem.relativePath}`);
        fileMismatch = true;
        continue;
      }
      const actualSha = crypto
        .createHash("sha256")
        .update(fs.readFileSync(diskPath))
        .digest("hex");
      if (actualSha !== fileItem.sha256) {
        console.error(`[validate] FAIL (manifest): SHA-256 mismatch for ${fileItem.relativePath}`);
        fileMismatch = true;
      }
    }
    if (fileMismatch) {
      failed = true;
    } else {
      console.log(
        `[validate] PASS (package manifest SHA-256): files=${summary.fileCount}, zipSha256=${actualZipSha256.slice(0, 16)}...`,
      );
    }
  }
}

if (failed) {
  process.exit(1);
}
