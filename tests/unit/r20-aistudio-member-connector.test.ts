import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AI_STUDIO_ALLOWED_HOST_PATTERN,
  AI_STUDIO_NM_HOST_NAME,
  AiStudioMemberConnector,
  AiStudioStore,
  AttachmentChunkAssembler,
  CHROME_NM_MAX_HOST_TO_EXT_BYTES,
  CHROME_NM_PROTOCOL_VERSION,
  NativeMessageFrameDecoder,
  NativeMessagingProtocolError,
  PerUserIpcClient,
  PerUserIpcServer,
  assertAllowedMemberConnectorKind,
  buildAiStudioExtensionManifestSpec,
  buildManagedUninstallSpec,
  buildNativeMessagingHostManifest,
  buildPreInstallDisclosure,
  derivePerUserPipePath,
  encodeAttachmentChunks,
  encodeNativeMessageFrame,
  evaluateAiStudioFeasibility,
  validateAiStudioPageUrl,
  verifyAllowedExtensionOrigin,
  verifyExtensionManifestScope,
  type NativeMessageEnvelope,
  type SessionObservationResponse,
} from "../../src/adapters/aistudio/index.js";
import { detectSensitivePatterns } from "../../src/shared/redact.js";

const VALID_EXT_ID = "bcdefghijklmnopabcdefghijklmnopa";
const OTHER_EXT_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";

const PROD_PROJECT_ID = "proj_000000000020";
const IPC_PROJECT_ID = "proj_000000000068";

describe("R20 (#68) AI Studio member connector & zero-server Native Messaging IPC", () => {
  it("keeps production mode STRICTLY blocked by R04 gate and rejects loopback/API/manual channels", async () => {
    const store = new AiStudioStore(":memory:");
    const connector = new AiStudioMemberConnector({ store, executionMode: "production" });
    try {
      const status = connector.getStatus(PROD_PROJECT_ID);
      assert.equal(status.state, "r04_blocked");
      assert.equal(status.productionUnlocked, false);
      assert.equal(status.r04Verdict, "blocked");
      assert.equal(status.connectorKind, "native_messaging_ipc");
      assert.equal(status.requiresUserDeployServer, false);
      assert.equal(status.openTcpPort, false);
      assert.equal(status.isolatedFromLoopbackBridge, true);
      assert.ok(status.r04BlockingReasons.length > 0);

      // Prepare in production MUST fail closed with full disclosure
      const prep = connector.prepareConnection(PROD_PROJECT_ID);
      assert.equal(prep.ok, false);
      assert.equal(prep.state, "r04_blocked");
      assert.equal(prep.productionUnlocked, false);
      assert.equal(prep.disclosure.summary.nativeHostName, AI_STUDIO_NM_HOST_NAME);
      assert.equal(prep.disclosure.summary.allowedHostPattern, AI_STUDIO_ALLOWED_HOST_PATTERN);

      // Verify & recover in production MUST stay blocked
      const verify = await connector.verifyAndBindSession(PROD_PROJECT_ID);
      assert.equal(verify.ok, false);
      assert.equal(verify.state, "r04_blocked");
      assert.equal(verify.productionUnlocked, false);

      const recover = await connector.recoverAfterReopen(PROD_PROJECT_ID);
      assert.equal(recover.ok, false);
      assert.equal(recover.recovered, false);
      assert.equal(recover.state, "r04_blocked");

      // assertReadyForToolExecution MUST block R21-R29 callers in production
      const ready = connector.assertReadyForToolExecution({
        projectId: PROD_PROJECT_ID,
        toolId: "speech",
      });
      assert.equal(ready.allowed, false);
      assert.equal(ready.state, "r04_blocked");
      assert.equal(ready.productionUnlocked, false);
      assert.equal(ready.binding, null);

      // Prohibited channels hard-rejected
      for (const badChannel of [
        "loopback_http_bridge",
        "local_mock_chromium",
        "developer_api",
        "manual_copy_paste",
      ]) {
        assert.throws(() => assertAllowedMemberConnectorKind(badChannel));
        const rejected = connector.assertReadyForToolExecution({
          projectId: PROD_PROJECT_ID,
          toolId: "chat",
          executionChannel: badChannel,
        });
        assert.equal(rejected.allowed, false);
      }

      // Substitute R04 inputs (loopback bridge / API key / manual handoff) cannot unlock R20
      const spoofedConnector = new AiStudioMemberConnector({
        store,
        executionMode: "production",
        feasibilityProvider: () =>
          evaluateAiStudioFeasibility({
            evidenceSource: "loopback_test_bridge",
            bridgeKind: "local_mock_chromium",
            suggestedApiKeyPresent: true,
            manualHandoffAvailable: true,
            liveOnlinePlaygroundVerified: true,
            externalRealCallsVerified: 1,
          }),
      });
      assert.equal(spoofedConnector.evaluateProductionGate().unlocked, false);
      assert.equal(spoofedConnector.getStatus(PROD_PROJECT_ID).state, "r04_blocked");

      assert.deepEqual(detectSensitivePatterns(JSON.stringify(status)), []);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(prep.disclosure)), []);
    } finally {
      store.close();
    }
  });

  it("enforces Chrome MV3 least-privilege manifest spec, Native Messaging host manifest & R30 uninstall scope", () => {
    const manifest = buildAiStudioExtensionManifestSpec({ fixedExtensionIdVerified: false });
    const scopeCheck = verifyExtensionManifestScope(manifest);
    assert.equal(scopeCheck.valid, true);
    assert.deepEqual(manifest.permissions, ["nativeMessaging"]);
    assert.deepEqual(manifest.host_permissions, ["https://aistudio.google.com/*"]);
    assert.equal(manifest.distributionPolicy.storeRequired, true);
    assert.equal(manifest.distributionPolicy.developerModeAllowedForProduction, false);
    assert.equal(manifest.distributionPolicy.silentInstallPromised, false);

    // Reject widened manifests
    const widenedCheck = verifyExtensionManifestScope({
      manifest_version: 3,
      permissions: ["nativeMessaging", "cookies"],
      host_permissions: ["<all_urls>"],
      content_scripts: [{ matches: ["https://mail.google.com/*"], run_at: "document_idle" }],
    });
    assert.equal(widenedCheck.valid, false);
    assert.ok(widenedCheck.violations.length >= 3);

    const nmManifest = buildNativeMessagingHostManifest({ allowedExtensionIds: [VALID_EXT_ID] });
    assert.equal(nmManifest.type, "stdio");
    assert.equal(nmManifest.name, AI_STUDIO_NM_HOST_NAME);
    assert.deepEqual(nmManifest.allowed_origins, [`chrome-extension://${VALID_EXT_ID}/`]);
    assert.throws(() =>
      buildNativeMessagingHostManifest({ hostExecutablePath: "http://127.0.0.1:9999/host" }),
    );
    assert.throws(() => buildNativeMessagingHostManifest({ allowedExtensionIds: ["*"] }));

    // Origin & URL checks
    assert.equal(
      verifyAllowedExtensionOrigin(`chrome-extension://${VALID_EXT_ID}/`, [VALID_EXT_ID]).allowed,
      true,
    );
    assert.equal(
      verifyAllowedExtensionOrigin(`chrome-extension://${OTHER_EXT_ID}/`, [VALID_EXT_ID]).allowed,
      false,
    );
    assert.equal(verifyAllowedExtensionOrigin("https://aistudio.google.com/", [VALID_EXT_ID]).allowed, false);

    assert.equal(validateAiStudioPageUrl("https://aistudio.google.com/prompts/new_chat").allowed, true);
    assert.equal(
      validateAiStudioPageUrl("https://aistudio.google.com/api-keys").suspiciousBillingOrKeyPath,
      true,
    );
    assert.equal(validateAiStudioPageUrl("http://aistudio.google.com/prompts/new_chat").allowed, false);
    assert.equal(validateAiStudioPageUrl("https://mail.google.com/mail/u/0/").allowed, false);
    assert.equal(validateAiStudioPageUrl("https://aistudio.google.com.evil.example/prompts").allowed, false);
    assert.equal(validateAiStudioPageUrl("https://evil.aistudio.google.com/prompts").allowed, false);

    const uninstall = buildManagedUninstallSpec();
    assert.equal(uninstall.scope, "managed_only");
    assert.equal(uninstall.managedSubdirRelative, "managed-tools/aistudio");
    assert.ok(uninstall.neverTouches.some((t) => t.includes("config.json")));

    const disclosure = buildPreInstallDisclosure({ allowedExtensionIds: [VALID_EXT_ID] });
    assert.deepEqual(detectSensitivePatterns(JSON.stringify(disclosure)), []);
  });

  it("handles real 32-bit LE Native Messaging framing, size caps, escalation rejection & chunked SHA-256 attachments", () => {
    const msg: NativeMessageEnvelope = {
      protocolVersion: CHROME_NM_PROTOCOL_VERSION,
      id: "nm_frame_1",
      type: "ping",
      origin: `chrome-extension://${VALID_EXT_ID}/`,
      timestamp: "2026-12-30T02:00:00.000Z",
      payload: { note: "中文帧测试" },
    };

    const frame = encodeNativeMessageFrame(msg);
    const declaredLen = frame.readUInt32LE(0);
    assert.equal(declaredLen, frame.byteLength - 4);

    // Split frame across arbitrary byte boundaries
    const decoder = new NativeMessageFrameDecoder();
    const part1 = decoder.push(frame.subarray(0, 2));
    assert.equal(part1.length, 0);
    const part2 = decoder.push(frame.subarray(2, 11));
    assert.equal(part2.length, 0);
    const part3 = decoder.push(frame.subarray(11));
    assert.equal(part3.length, 1);
    assert.deepEqual(part3[0], msg);

    // Enforce Chrome 1 MiB host->extension cap
    const oversized: NativeMessageEnvelope = {
      ...msg,
      id: "nm_big",
      payload: { blob: "x".repeat(CHROME_NM_MAX_HOST_TO_EXT_BYTES + 1024) },
    };
    assert.throws(
      () => encodeNativeMessageFrame(oversized),
      (err: unknown) => err instanceof NativeMessagingProtocolError && err.code === "NM_FRAME_TOO_LARGE",
    );

    // Reject escalation keys in payload
    const escalated: NativeMessageEnvelope = {
      ...msg,
      id: "nm_esc",
      payload: { readCookies: true },
    };
    assert.throws(
      () => encodeNativeMessageFrame(escalated),
      (err: unknown) =>
        err instanceof NativeMessagingProtocolError && err.code === "NM_PRIVILEGE_ESCALATION_REJECTED",
    );

    // Chunked attachment roundtrip + tamper detection
    const rawBytes = crypto.randomBytes(700 * 1024);
    const encoded = encodeAttachmentChunks({
      transferId: "tx_r20_01",
      fileName: "sample-ref.bin",
      mimeType: "application/octet-stream",
      bytes: rawBytes,
      chunkSizeBytes: 256 * 1024,
    });
    assert.equal(encoded.totalChunks, 3);
    const assembler = new AttachmentChunkAssembler();
    assert.equal(assembler.acceptChunk(encoded.chunks[0]!).complete, false);
    assert.equal(assembler.acceptChunk(encoded.chunks[2]!).complete, false);
    const done = assembler.acceptChunk(encoded.chunks[1]!);
    assert.equal(done.complete, true);
    assert.equal(done.assembled?.sha256, encoded.sha256);
    assert.equal(Buffer.compare(done.assembled!.bytes, rawBytes), 0);

    // Tampered chunk rejected
    const badAssembler = new AttachmentChunkAssembler();
    const tampered = { ...encoded.chunks[0]!, dataBase64: Buffer.from("tampered!").toString("base64") };
    assert.throws(
      () => badAssembler.acceptChunk(tampered),
      (err: unknown) =>
        err instanceof NativeMessagingProtocolError &&
        (err.code === "NM_CHUNK_SIZE_MISMATCH" || err.code === "NM_CHUNK_SHA_MISMATCH"),
    );
  });

  it("verifies real Windows Named Pipe / POSIX socket IPC roundtrip, reopen recovery & all fail-closed pauses", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r20-ipc-"));
    const pipePath = derivePerUserPipePath({
      scopeId: "r20-unit",
      testNamespace: `r20${process.pid}`,
    });

    // Ensure TCP/HTTP endpoints are rejected outright
    assert.throws(() => new PerUserIpcClient({ endpoint: "http://127.0.0.1:4123" }));
    assert.throws(
      () =>
        new PerUserIpcServer({
          endpoint: "tcp://127.0.0.1:4123",
          handler: async (m) => m,
        }),
    );

    let nextObservation: SessionObservationResponse = {
      tabId: "tab-dedicated-01",
      pageUrl: "https://aistudio.google.com/prompts/new_chat",
      remoteSessionRef: "sess_r20_bound_01",
      sessionActive: true,
      accountAlias: "member-demo-a",
      membershipConfirmed: true,
      billingState: "member_web_free_verified",
      billingEvidence: "web_plan_badge_pro_free_quota_verified",
      activeModel: "gemini-2.5-pro",
    };

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (req) => ({
        protocolVersion: CHROME_NM_PROTOCOL_VERSION,
        id: req.id,
        type: req.type === "session_recover" ? "session_recover_result" : "session_observe_result",
        origin: `chrome-extension://${VALID_EXT_ID}/`,
        timestamp: "2026-12-30T02:01:00.000Z",
        payload: { ...nextObservation },
      }),
    });

    const client = new PerUserIpcClient({
      endpoint: pipePath,
      origin: `chrome-extension://${VALID_EXT_ID}/`,
    });

    await server.start();
    let store1: AiStudioStore | null = null;
    let store2: AiStudioStore | null = null;
    try {
      store1 = new AiStudioStore(tmpDir);
      const harness1 = new AiStudioMemberConnector({
        store: store1,
        executionMode: "isolated_protocol_harness",
        ipcClient: client,
        allowedExtensionIds: [VALID_EXT_ID],
      });

      const prep = harness1.prepareConnection(IPC_PROJECT_ID, {
        expectedAccountAlias: "member-demo-a",
      });
      assert.equal(prep.ok, true);
      assert.equal(prep.state, "awaiting_login");
      // Even in isolated harness, productionUnlocked MUST stay false because R04 is blocked!
      assert.equal(prep.productionUnlocked, false);

      // 1. Positive verification & binding over REAL Named Pipe IPC
      const verified = await harness1.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(verified.ok, true);
      assert.equal(verified.state, "verified_bound");
      assert.equal(verified.productionUnlocked, false);
      assert.equal(verified.status.remoteSessionRef, "sess_r20_bound_01");
      assert.equal(verified.status.boundTabId, "tab-dedicated-01");
      assert.equal(verified.status.billingConfirmed, "member_web_free_verified");
      assert.equal(verified.status.membershipConfirmed, true);

      // R21-R29 guard passes matching context, blocks mismatched model/account/permissions
      const okReady = harness1.assertReadyForToolExecution({
        projectId: IPC_PROJECT_ID,
        toolId: "speech",
        requiredModel: "gemini-2.5-pro",
        expectedAccountAlias: "member-demo-a",
      });
      assert.equal(okReady.allowed, true);
      assert.equal(okReady.binding?.remoteSessionRef, "sess_r20_bound_01");

      const modelChanged = harness1.assertReadyForToolExecution({
        projectId: IPC_PROJECT_ID,
        toolId: "speech",
        requiredModel: "gemini-2.5-flash",
      });
      assert.equal(modelChanged.allowed, false);

      const permEsc = harness1.assertReadyForToolExecution({
        projectId: IPC_PROJECT_ID,
        toolId: "speech",
        requestedPermissions: ["nativeMessaging", "cookies"],
      });
      assert.equal(permEsc.allowed, false);
      assert.equal(permEsc.state, "paused_escalation_rejected");

      store1.close();
      store1 = null;

      // 2. Durable reopen recovery from SQLite aistudio_member_connections
      store2 = new AiStudioStore(tmpDir);
      const harness2 = new AiStudioMemberConnector({
        store: store2,
        executionMode: "isolated_protocol_harness",
        ipcClient: client,
        allowedExtensionIds: [VALID_EXT_ID],
      });
      const recovered = await harness2.recoverAfterReopen(IPC_PROJECT_ID);
      assert.equal(recovered.ok, true);
      assert.equal(recovered.recovered, true);
      assert.equal(recovered.state, "verified_bound");
      assert.equal(recovered.status.remoteSessionRef, "sess_r20_bound_01");

      // 3. Fail-closed pause matrix:
      // (a) Privilege escalation
      nextObservation = {
        ...nextObservation,
        escalationRequested: true,
        requestedPermissions: ["nativeMessaging", "debugger"],
      };
      const escRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(escRes.ok, false);
      assert.equal(escRes.state, "paused_escalation_rejected");

      // (b) Cross-tab / non-AI-Studio URL
      nextObservation = {
        tabId: "tab-other-99",
        pageUrl: "https://mail.google.com/mail/u/0/",
        remoteSessionRef: "sess_other",
        sessionActive: true,
        accountAlias: "member-demo-a",
        membershipConfirmed: true,
        billingState: "member_web_free_verified",
        billingEvidence: "badge",
        activeModel: "gemini-2.5-pro",
      };
      const crossRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(crossRes.ok, false);
      assert.equal(crossRes.state, "paused_cross_tab_rejected");

      // (c) Session expired
      nextObservation = {
        tabId: "tab-dedicated-01",
        pageUrl: "https://aistudio.google.com/prompts/new_chat",
        remoteSessionRef: "sess_r20_bound_01",
        sessionActive: false,
        loginRequired: true,
        accountAlias: "member-demo-a",
        membershipConfirmed: false,
        billingState: "unknown",
        activeModel: "gemini-2.5-pro",
      };
      const expRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(expRes.ok, false);
      assert.equal(expRes.state, "paused_session_expired");

      // (d) Account switch
      nextObservation = {
        tabId: "tab-dedicated-01",
        pageUrl: "https://aistudio.google.com/prompts/new_chat",
        remoteSessionRef: "sess_r20_bound_01",
        sessionActive: true,
        accountAlias: "member-demo-b",
        membershipConfirmed: true,
        billingState: "member_web_free_verified",
        billingEvidence: "badge",
        activeModel: "gemini-2.5-pro",
      };
      const switchRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(switchRes.ok, false);
      assert.equal(switchRes.state, "paused_account_switched");

      // (e) Paid project / API key detected
      nextObservation = {
        tabId: "tab-dedicated-01",
        pageUrl: "https://aistudio.google.com/prompts/new_chat",
        remoteSessionRef: "sess_r20_bound_01",
        sessionActive: true,
        accountAlias: "member-demo-a",
        membershipConfirmed: true,
        billingState: "paid_project_detected",
        paidProjectDetected: true,
        apiKeyDetected: true,
        activeModel: "gemini-2.5-pro",
      };
      const paidRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(paidRes.ok, false);
      assert.equal(paidRes.state, "paused_paid_project");

      // (f) Billing unknown (no key icon ≠ free!)
      nextObservation = {
        tabId: "tab-dedicated-01",
        pageUrl: "https://aistudio.google.com/prompts/new_chat",
        remoteSessionRef: "sess_r20_bound_01",
        sessionActive: true,
        accountAlias: "member-demo-a",
        membershipConfirmed: false,
        billingState: "unknown",
        billingEvidence: null,
        activeModel: "gemini-2.5-pro",
      };
      const unkRes = await harness2.verifyAndBindSession(IPC_PROJECT_ID);
      assert.equal(unkRes.ok, false);
      assert.equal(unkRes.state, "paused_billing_unknown");

      // Tool execution guard stays blocked after pause
      const afterPause = harness2.assertReadyForToolExecution({
        projectId: IPC_PROJECT_ID,
        toolId: "chat",
      });
      assert.equal(afterPause.allowed, false);

      assert.deepEqual(detectSensitivePatterns(JSON.stringify(afterPause)), []);
    } finally {
      store1?.close();
      store2?.close();
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
