import type { AiStudioMemberConnectionDisclosureSummary } from "../../shared/index.js";
import {
  AI_STUDIO_ALLOWED_HOST_PATTERN,
  CHROME_EXTENSION_ID_RE,
  getCanonicalPipePattern,
  getIpcTransportKind,
} from "./native-messaging-protocol.js";

// ============================================================
// R20 (#68): 受限域名 Chrome 扩展 MV3 规格 & Native Messaging Host 清单
// - 严格限定 https://aistudio.google.com/*
// - 仅请求 nativeMessaging 权限，禁止 <all_urls> / cookies / debugger / 开发者模式承诺
// - 为 R30 卸载/清理提供精确的受管范围清单（不触碰浏览器主配置或日常扩展）
// ============================================================

export const AI_STUDIO_NM_HOST_NAME = "com.antigravity.aihub.aistudio" as const;
export const AI_STUDIO_NM_HOST_PLACEHOLDER_PATH = "<HUB_MANAGED_DIR>/aistudio-nm-host.exe" as const;
export const AI_STUDIO_NM_WINDOWS_REGISTRY_KEY =
  "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.antigravity.aihub.aistudio" as const;
export const AI_STUDIO_PLACEHOLDER_EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;

export const AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS = ["nativeMessaging"] as const;
export const AI_STUDIO_EXTENSION_FORBIDDEN_PERMISSIONS = [
  "<all_urls>",
  "*://*/*",
  "cookies",
  "tabs",
  "history",
  "bookmarks",
  "downloads",
  "webRequest",
  "webRequestBlocking",
  "debugger",
  "proxy",
  "management",
  "clipboardRead",
] as const;

export interface AiStudioExtensionManifestV3Spec {
  manifest_version: 3;
  name: string;
  version: string;
  description: string;
  permissions: string[];
  host_permissions: string[];
  content_scripts: Array<{
    matches: string[];
    run_at: "document_idle";
  }>;
  distributionPolicy: {
    storeRequired: true;
    developerModeAllowedForProduction: false;
    silentInstallPromised: false;
    fixedExtensionIdVerified: boolean;
    publisherNote: string;
  };
}

export interface NativeMessagingHostManifest {
  name: string;
  description: string;
  path: string;
  type: "stdio";
  allowed_origins: string[];
}

export interface AiStudioManagedUninstallSpec {
  scope: "managed_only";
  managedSubdirRelative: "managed-tools/aistudio";
  windowsRegistryKeyToRemove: typeof AI_STUDIO_NM_WINDOWS_REGISTRY_KEY;
  filesRemovedPatterns: string[];
  neverTouches: string[];
  userActionForExtension: string;
}

export interface AiStudioPreInstallDisclosure {
  summary: AiStudioMemberConnectionDisclosureSummary;
  extensionManifestSpec: AiStudioExtensionManifestV3Spec;
  nativeHostManifestPreview: NativeMessagingHostManifest;
  uninstallSpec: AiStudioManagedUninstallSpec;
  disclosures: string[];
}

/**
 * 构造仅限定 `https://aistudio.google.com/*` 的 Manifest V3 扩展规格。
 */
export function buildAiStudioExtensionManifestSpec(options?: {
  version?: string;
  fixedExtensionIdVerified?: boolean;
}): AiStudioExtensionManifestV3Spec {
  return {
    manifest_version: 3,
    name: "Antigravity AI Hub · AI Studio 受限连接器",
    version: options?.version ?? "0.3.0-spec",
    description:
      "仅在用户绑定的 https://aistudio.google.com/* 专用标签页上通过 Chrome Native Messaging 与本机 Hub MCP 协同，不读取其他标签页或 Cookie。",
    permissions: [...AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS],
    host_permissions: [AI_STUDIO_ALLOWED_HOST_PATTERN],
    content_scripts: [
      {
        matches: [AI_STUDIO_ALLOWED_HOST_PATTERN],
        run_at: "document_idle",
      },
    ],
    distributionPolicy: {
      storeRequired: true,
      developerModeAllowedForProduction: false,
      silentInstallPromised: false,
      fixedExtensionIdVerified: Boolean(options?.fixedExtensionIdVerified === true),
      publisherNote:
        "正式面向 Windows 用户发行须经 Chrome Web Store 审核、固定扩展 ID、签名与本人显式确认安装；未完成前严禁解锁生产门禁或引导开启开发者模式。",
    },
  };
}

/**
 * 构造标准 Chrome Native Messaging Host 清单（强制 `type: "stdio"` 与精确 `allowed_origins`）。
 */
export function buildNativeMessagingHostManifest(options?: {
  hostExecutablePath?: string;
  allowedExtensionIds?: readonly string[];
}): NativeMessagingHostManifest {
  const hostPath = (options?.hostExecutablePath ?? AI_STUDIO_NM_HOST_PLACEHOLDER_PATH).trim();
  if (!hostPath || /^https?:\/\//i.test(hostPath)) {
    throw new Error("Native Messaging Host path 必须为本机受管可执行路径或占位路径，禁止 HTTP URL。");
  }

  const rawIds = options?.allowedExtensionIds ?? [AI_STUDIO_PLACEHOLDER_EXTENSION_ID];
  if (rawIds.length === 0) {
    throw new Error("allowed_origins 不能为空。");
  }
  const allowedOrigins = rawIds.map((id) => {
    const trimmed = id.trim();
    if (!CHROME_EXTENSION_ID_RE.test(trimmed)) {
      throw new Error(`非法扩展 ID（必须为 32 位 a-p 字符）：${trimmed}`);
    }
    return `chrome-extension://${trimmed}/`;
  });

  return {
    name: AI_STUDIO_NM_HOST_NAME,
    description: "Antigravity AI Hub AI Studio 本机 Native Messaging 宿主（经按用户命名管道连接现有 Hub MCP 进程）",
    path: hostPath,
    type: "stdio",
    allowed_origins: allowedOrigins,
  };
}

/**
 * 校验扩展清单严格遵循最小权限边界（禁止 `<all_urls>`、`cookies`、宽泛 `host_permissions` 等）。
 */
export function verifyExtensionManifestScope(
  manifest: Pick<AiStudioExtensionManifestV3Spec, "manifest_version" | "permissions" | "host_permissions" | "content_scripts">,
): { valid: boolean; violations: string[] } {
  const violations: string[] = [];
  if (manifest.manifest_version !== 3) {
    violations.push(`仅允许 Manifest V3，当前版本：${String(manifest.manifest_version)}`);
  }
  for (const perm of manifest.permissions) {
    if ((AI_STUDIO_EXTENSION_FORBIDDEN_PERMISSIONS as readonly string[]).includes(perm)) {
      violations.push(`检测到禁止的高危/宽泛权限：${perm}`);
    } else if (perm !== "nativeMessaging") {
      violations.push(`检测到超出最小集合的额外权限：${perm}`);
    }
  }
  if (manifest.host_permissions.length !== 1 || manifest.host_permissions[0] !== AI_STUDIO_ALLOWED_HOST_PATTERN) {
    violations.push(
      `host_permissions 必须严格限定为 ["${AI_STUDIO_ALLOWED_HOST_PATTERN}"]，实际：${JSON.stringify(manifest.host_permissions)}`,
    );
  }
  for (const cs of manifest.content_scripts) {
    if (cs.matches.length !== 1 || cs.matches[0] !== AI_STUDIO_ALLOWED_HOST_PATTERN) {
      violations.push(
        `content_scripts.matches 必须严格限定为 ["${AI_STUDIO_ALLOWED_HOST_PATTERN}"]，实际：${JSON.stringify(cs.matches)}`,
      );
    }
  }
  return { valid: violations.length === 0, violations };
}

/**
 * 构造供 R30 安装卸载预检复用的受管卸载范围说明（绝不清理浏览器主配置或其他插件）。
 */
export function buildManagedUninstallSpec(): AiStudioManagedUninstallSpec {
  return {
    scope: "managed_only",
    managedSubdirRelative: "managed-tools/aistudio",
    windowsRegistryKeyToRemove: AI_STUDIO_NM_WINDOWS_REGISTRY_KEY,
    filesRemovedPatterns: [
      "<dataDir>/managed-tools/aistudio/aistudio-nm-host.exe",
      `<dataDir>/managed-tools/aistudio/${AI_STUDIO_NM_HOST_NAME}.json`,
    ],
    neverTouches: [
      "用户 Chrome/Edge 主配置与日常浏览器扩展",
      "任何浏览器 Cookie、密码或历史记录",
      "%USERPROFILE%\\.gemini\\config\\plugins 与 config.json",
      "其他平台（Colab / Flow）的受管目录或任务记录",
    ],
    userActionForExtension: "如已在浏览器安装扩展，可随时在 chrome://extensions 中一键移除，无需手工删改系统文件。",
  };
}

/**
 * 生成首次准备前的完整透明披露（零隐蔽权限、零自建服务器、完整来源与卸载方式）。
 */
export function buildPreInstallDisclosure(options?: {
  fixedExtensionIdVerified?: boolean;
  allowedExtensionIds?: readonly string[];
}): AiStudioPreInstallDisclosure {
  const fixedVerified = Boolean(options?.fixedExtensionIdVerified === true);
  const extensionManifestSpec = buildAiStudioExtensionManifestSpec({
    fixedExtensionIdVerified: fixedVerified,
  });
  const nativeHostManifestPreview = buildNativeMessagingHostManifest({
    allowedExtensionIds: options?.allowedExtensionIds,
  });
  const uninstallSpec = buildManagedUninstallSpec();

  const summary: AiStudioMemberConnectionDisclosureSummary = {
    nativeHostName: AI_STUDIO_NM_HOST_NAME,
    transportType: "stdio",
    ipcTransportKind: getIpcTransportKind(),
    pipePattern: getCanonicalPipePattern(),
    allowedHostPattern: AI_STUDIO_ALLOWED_HOST_PATTERN,
    requestedPermissions: [...AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS],
    forbiddenPermissions: [...AI_STUDIO_EXTENSION_FORBIDDEN_PERMISSIONS],
    storeDistributionRequired: true,
    developerModeAllowedForProduction: false,
    silentInstallPromised: false,
    fixedExtensionIdVerified: fixedVerified,
    registryKeyPath: AI_STUDIO_NM_WINDOWS_REGISTRY_KEY,
    managedInstallScope: "<dataDir>/managed-tools/aistudio/",
    managedUninstallSummary:
      "仅移除 <dataDir>/managed-tools/aistudio/ 受管文件与单项 HKCU NativeMessagingHosts 注册表键；不触碰浏览器主配置或主插件配置。",
    sourceLabel: "Antigravity AI Hub 官方受管规格（Chrome Web Store 审核与固定 ID 尚未完成）",
  };

  return {
    summary,
    extensionManifestSpec,
    nativeHostManifestPreview,
    uninstallSpec,
    disclosures: [
      "零自建服务：复用 Antigravity 管理的现有 Hub MCP 进程，Chrome 仅在连接期间按 stdio 启动原生宿主，经每用户隔离命名管道与 Hub IPC 通信，不开放任何 TCP 端口，不部署本地 HTTP 服务器。",
      "最小站点权限：扩展权限仅申请 nativeMessaging，站点范围仅限 https://aistudio.google.com/*，不申请 <all_urls>、cookies、tabs、history 或 debugger。",
      "发行与确认边界：Windows 正式安装须经 Chrome Web Store 审核、固定扩展 ID 与本人显式确认；不承诺静默安装，不要求正式用户开启开发者模式。",
      "通道隔离：与 127.0.0.1 回环测试桥（loopback-http-bridge.ts）彻底物理隔离；严禁回退开发者付费 API 或要求人工复制网页结果。",
      "可逆卸载：卸载仅清理受管目录 managed-tools/aistudio/ 与对应 HKCU 单键，不触碰日常浏览器配置与其他扩展。",
    ],
  };
}
