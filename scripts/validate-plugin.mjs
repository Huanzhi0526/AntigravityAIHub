import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const manifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "plugin", "plugin.json"), "utf-8"),
);
const pluginName = manifest.name || "ai-hub";
const pluginVersion = manifest.version || "0.1.0";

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

if (failed) {
  process.exit(1);
}
