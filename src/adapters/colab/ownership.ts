import {
  RUNTIME_OWNERSHIP_LABELS,
  type PlatformRuntimeSummary,
  type RuntimeOwnership,
} from "../../shared/index.js";
import {
  COLAB_OFFICIAL_VERIFY_URL,
  type ColabParsedLocalStatus,
  type ColabParsedSessionEntry,
  type KnownOwnedRuntimeLookup,
  type KnownOwnedRuntimeQuery,
  type KnownOwnedRuntimeRecord,
} from "./types.js";

const HUB_RESERVED_SESSION_PREFIX_RE = /^(?:aihub|hub)[-_]/i;

/**
 * Default T02 lookup: empty registry until T09 (#10) persists Hub-created runtime IDs.
 */
export class EmptyOwnedRuntimeLookup implements KnownOwnedRuntimeLookup {
  lookup(_query: KnownOwnedRuntimeQuery): null {
    return null;
  }
}

/**
 * In-memory runtime ownership lookup useful for unit/UI tests and future runtime registration.
 */
export class InMemoryOwnedRuntimeLookup implements KnownOwnedRuntimeLookup {
  private readonly records: KnownOwnedRuntimeRecord[];

  constructor(records: readonly KnownOwnedRuntimeRecord[] = []) {
    this.records = [...records];
  }

  lookup(query: KnownOwnedRuntimeQuery): KnownOwnedRuntimeRecord | null {
    for (const record of this.records) {
      if (record.endpoint && record.endpoint === query.endpoint) {
        return record;
      }
      if (
        record.sessionName &&
        query.sessionName !== "?" &&
        record.sessionName === query.sessionName
      ) {
        return record;
      }
    }
    return null;
  }
}

export async function classifyColabRuntime(params: {
  projectId: string | null;
  session: ColabParsedSessionEntry;
  localStatus: ColabParsedLocalStatus | undefined;
  localStatusAvailable: boolean;
  lookup: KnownOwnedRuntimeLookup;
}): Promise<PlatformRuntimeSummary> {
  const { projectId, session, localStatus, localStatusAvailable, lookup } = params;
  const record = await lookup.lookup({
    projectId,
    endpoint: session.endpoint,
    sessionName: session.sessionName,
    hasLocalRecord: session.hasLocalRecord,
  });

  let ownership: RuntimeOwnership;
  let ownershipReason: string;

  if (record?.origin === "hub_owned") {
    if (record.projectId && projectId && record.projectId !== projectId) {
      ownership = "external_owned";
      ownershipReason =
        "该实例属于 AI Hub 其他项目自建，并非当前项目所有，禁止跨项目停机。";
    } else {
      ownership = "hub_owned";
      ownershipReason =
        record.reason ??
        (record.jobId
          ? `已匹配当前项目 Hub 自建运行时登记（任务 ${record.jobId}）；当前处于 T02 只读阶段不执行停机。`
          : "已匹配当前项目 Hub 自建运行时登记；当前处于 T02 只读阶段不执行停机。");
    }
  } else if (record?.origin === "external_owned") {
    ownership = "external_owned";
    ownershipReason =
      record.reason ?? "已登记为其他来源实例，严禁本任务自动停机。";
  } else if (!session.hasLocalRecord || session.sessionName === "?") {
    ownership = "ownership_unknown";
    ownershipReason =
      "后端存在活动分配但缺少本机创建归属记录（标记为 [?]，可能来自网页端或其他设备），归属未知，严禁误停。";
  } else if (HUB_RESERVED_SESSION_PREFIX_RE.test(session.sessionName)) {
    ownership = "ownership_unknown";
    ownershipReason =
      "会话名称疑似 Hub 保留前缀但未命中当前项目自建运行时登记，归属未证实，严禁误停。";
  } else if (!localStatusAvailable) {
    ownership = "ownership_unknown";
    ownershipReason =
      "未能核对本机 CLI 会话状态元数据，实例归属无法证实，严禁误停。";
  } else {
    ownership = "external_owned";
    ownershipReason =
      "检测到本机非 Hub 命名会话且不在本任务自建运行时登记中，判定为其他来源实例，严禁误停。";
  }

  let statusDisplay = "状态未知";
  if (localStatus) {
    if (localStatus.status === "IDLE") {
      statusDisplay = "空闲（IDLE）";
    } else if (localStatus.status === "BUSY") {
      statusDisplay = localStatus.runningTask
        ? `运行中（BUSY：${localStatus.runningTask}）`
        : "运行中（BUSY）";
    }
  } else if (session.statusText) {
    statusDisplay = session.statusText;
  } else if (!session.hasLocalRecord) {
    statusDisplay = "仅后端可见（无本机元数据）";
  }

  return {
    id: session.endpoint,
    sessionName: session.sessionName,
    hardware: session.hardware,
    machineShape: session.machineShape,
    variant: session.variant,
    status: statusDisplay,
    ownership,
    ownershipLabel: RUNTIME_OWNERSHIP_LABELS[ownership],
    ownershipReason,
    hasLocalRecord: session.hasLocalRecord,
    // Strictly read-only in T02: zero stop actions are permitted regardless of ownership.
    stopAllowed: false,
    // V09 (#29): Official Colab verification entry per runtime
    officialVerifyUrl: COLAB_OFFICIAL_VERIFY_URL,
    ...(localStatus?.lastExecution ? { lastExecution: localStatus.lastExecution } : {}),
  };
}
