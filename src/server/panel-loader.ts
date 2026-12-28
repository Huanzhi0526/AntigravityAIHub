import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_PANEL_BYTES = 10 * 1024 * 1024;

export interface PanelLoaderOptions {
  panelHtmlPath?: string;
}

export function resolvePanelHtmlPath(options?: PanelLoaderOptions): string {
  if (options?.panelHtmlPath) {
    return path.resolve(options.panelHtmlPath);
  }
  const envPath = process.env.AI_HUB_PANEL_HTML?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "panel.html"),
    path.resolve(currentDir, "../../build/plugin/bin/panel.html"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return candidates[0] ?? path.resolve(currentDir, "panel.html");
}

export function loadPanelHtml(options?: PanelLoaderOptions): string {
  const htmlPath = resolvePanelHtmlPath(options);
  if (!fs.existsSync(htmlPath)) {
    throw new Error("未找到已构建的 AI Hub 面板资源文件（panel.html），请先执行构建。");
  }

  const stat = fs.statSync(htmlPath);
  if (stat.size <= 0) {
    throw new Error("AI Hub 面板资源文件为空。");
  }
  if (stat.size >= MAX_PANEL_BYTES) {
    throw new Error("AI Hub 面板资源超出 10 MiB 宿主限制。");
  }

  return fs.readFileSync(htmlPath, "utf-8");
}
