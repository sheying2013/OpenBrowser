const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { ProfileStoreSqlite } = require('./automation/profile-store-sqlite');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const cdp = require('./cdp');
const { mergeFlags, appendFlagValue, LIST_VALUE_FLAGS } = require('./automation/command-line-flags');
const { DEFAULT_PROBE_ATTEMPT_TIMEOUT_MS, DEFAULT_PROBE_TOTAL_TIMEOUT_MS } = require('./engine/proxy-probe-runner');
const { addChromeStoreExtension } = require('./store-extension');
const { reconcileOnConnection, portConnection } = require('./extension-pipe');
let proxyForwarderModule = {};
try {
  proxyForwarderModule = require('./proxy-forwarder');
} catch (pfErr) {
  console.warn('[BrowserEngine] Note: proxy-forwarder module load warning:', pfErr.message);
}
const {
  parseProxy = (v) => ({ protocol: 'direct', host: '', port: 0 }),
  chromeProxyEndpoint = () => '',
  displayProxy = (v) => String(v || ''),
  startAuthenticatedProxy = async () => ({ port: 0, close: () => {} }),
  needsProxyBridge = () => false,
  lookupProxyCountry = async () => ({ ip: '', country: '', countryCode: '' }),
  lookupDirectCountry = async () => ({ ip: '', country: '', countryCode: '' }),
  extractProxyFromApi = async () => '',
  invokeProxyRefresh = async () => '',
  classifyProxyError = () => 'proxy-unknown',
} = proxyForwarderModule;
const { resolveProfileLanguage, resolveProfileTimezone, localeFromCountryCode } = require('./automation/locale-from-country');
const { applyLanguagePreferences, verifyLanguagePreferences, syncProfileLocalState } = require('./automation/profile-file-consistency');
const { mergeLoadExtensionArgs } = require('./automation/protocol/app-center-protocol');
const { prepareMarkerExtension, prepareMacDockWrapper, normalizeEnvNumber } = require('./automation/env-icon');
const { toFileUrl, killProcessTree } = require('./automation/protocol/cross-platform');
const { platformPreflight } = require('./automation/platform-preflight');
const { buildFingerprint, buildWorkerInjectionScript, chromeArgsForFingerprint, applyFingerprintToTab } = require('./automation/fingerprint');
const isolation = require('./automation/isolation');
const { lockPath, acquireProfileLock, updateProfileLock, releaseProfileLock, scanProcessesUsingProfile, isPidAlive, auditIsolation, isSystemBrowserExecutable, isPathInsideOrEqual, validateDataRootIsolationSecure, validateProfileRootSecure, assertProfileId, assertSafeProfileChild } = isolation;
const { BrowserKernelManager, ensureKernelReadyForLaunch } = require('./automation/browser-kernel');
const { ensureStartPageServer, getStartPageServer } = require('./automation/start-page-server');
const {
  isOpenBrowser148,
  writeOpenBrowserKernelInit,
  fingerprintForNativeKernelInject,
} = require('./automation/kernel-init-sync');
const { fpLog, summarizeFp, LIVE_PROBE_EXPRESSION, logPath: fingerprintLogPath } = require('./automation/fingerprint-debug-log');
const { buildPortScanProtectionScript } = require('./automation/port-scan-protection');
const { buildWorkerFontPresenceSource } = require('./automation/worker-font-presence-fallback');
const { createCssFontResponseRewriter } = require('./automation/css-font-response-rewrite');
const { deriveFontPlaceholder } = require('./automation/font-placeholder');
const userAgentModule = require('./automation/user-agent');
if (!userAgentModule.__navigatorProtoHardened) {
  userAgentModule.__navigatorProtoHardened = true;
  const origBuildUa = userAgentModule.buildUaInjectionScript;
  if (typeof origBuildUa === 'function') {
    userAgentModule.buildUaInjectionScript = function (uaProfile) {
      let script = origBuildUa.call(this, uaProfile);
      script = script.replace(
        'if (typeof Navigator !== "undefined" && (receiver instanceof Navigator || Object.prototype.toString.call(receiver) === "[object Navigator]")) return true;',
        'if (typeof Navigator !== "undefined" && receiver !== Navigator.prototype && (receiver instanceof Navigator || Object.prototype.toString.call(receiver) === "[object Navigator]")) return true;'
      );
      script = script.replace(
        'if (typeof WorkerNavigator !== "undefined" && (receiver instanceof WorkerNavigator || Object.prototype.toString.call(receiver) === "[object WorkerNavigator]")) return true;',
        'if (typeof WorkerNavigator !== "undefined" && receiver !== WorkerNavigator.prototype && (receiver instanceof WorkerNavigator || Object.prototype.toString.call(receiver) === "[object WorkerNavigator]")) return true;'
      );
      script = script.replace(/typeof secret === "string" && secret\.length > 0/g, 'secret === "__UA_BRIDGE_TOKEN__"');
      return script;
    };
  }
}
const { buildUaProfile, cdpUserAgentOverride, buildAcceptLanguageHeader } = require('./automation/user-agent');
const { sanitizeUrlForLog } = require('./automation/log-sanitizer');
const { getPlatformFontPayload } = require('./automation/query-local-font-blob-gate');
const { CookieRobot } = require('./automation/cookie-robot');

// Stable identity of the document-start config. Two inject payloads built from the same
// fingerprint serialise identically, so this is what decides whether a live tab still matches
// what the runtime intends to apply.
const fingerprintConfigHash = (fp) => {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(fp || {})).digest('hex').slice(0, 16);
  } catch (_) {
    return '';
  }
};

const KERNEL_POLICY_VERSION = 4;
// Chromium's Windows renderer/GPU helpers can outlive the browser process by
// several seconds while profile databases close. Keep the profile lock until
// the OS process list confirms they are gone, but give taskkill enough time to
// finish on slower RDP/VM hosts.
const HELPER_CLEANUP_ATTEMPTS = process.platform === 'win32' ? 32 : 3;
const HELPER_CLEANUP_DELAY_MS = process.platform === 'win32' ? 250 : 120;
const HELPER_CLEANUP_TIMEOUT_MS = process.platform === 'win32' ? 14000 : 3000;
const STOP_ALL_ITEM_TIMEOUT_MS = process.platform === 'win32' ? 22000 : 12000;

const {
  isChildExited,
  removeSingletonFiles,
  lifecycleTimeout,
  parsedProxy,
  proxyHasCredentials,
  hasExplicitScheme,
  sameProxyEndpoint,
  sameProxyIdentity,
  ownAliasValue,
  profileProxyAssociation,
  normalizedProxyAssociationId,
  managedBrowserKillOptions,
  systemBrowserCandidatesForPlatform,
  appendDiagnosticOutput,
  formatBrowserStartupError,
  writeBrowserStartupDiagnostic,
  stopIpcStubForWindow,
  writeRawAtomically,
  writeJsonAtomically,
  readEngineStateCandidate,
  engineStateRecoveryCandidates,
  preserveCorruptEngineState,
  assertExtensionTreeSafe,
  sanitizeProfile: sanitizeProfileData,
} = require("./engine/index");

/**
 * Validate whether a string is a recognized, valid IANA time zone identifier.
 */
function isValidIanaTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Extract an explicit --time-zone-for-testing value from launch args if present.
 */
function extractTimezoneFromArgs(args) {
  if (!Array.isArray(args)) return null;
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const item = String(args[i] || "");
    if (item.startsWith("--time-zone-for-testing=")) {
      const val = item.slice("--time-zone-for-testing=".length).trim();
      return val || null;
    }
  }
  return null;
}





function sanitizeInjectionScript(source) {
  if (typeof source !== 'string' || !source) return source;
  let out = source.split('/^Mozilla//').join('/^Mozilla\//');
  out = out.replace(/typeof secret === "string" && secret\.length > 0/g, 'secret === "__UA_BRIDGE_TOKEN__"');
  out = out.replace(
    'if (typeof Navigator !== "undefined" && (receiver instanceof Navigator || Object.prototype.toString.call(receiver) === "[object Navigator]")) return true;',
    'if (typeof Navigator !== "undefined" && receiver !== Navigator.prototype && (receiver instanceof Navigator || (Object.prototype.toString.call(receiver) === "[object Navigator]" && !Navigator.prototype.isPrototypeOf(receiver) && receiver !== Navigator.prototype))) return true;'
  );
  out = out.replace(
    'if (typeof WorkerNavigator !== "undefined" && (receiver instanceof WorkerNavigator || Object.prototype.toString.call(receiver) === "[object WorkerNavigator]")) return true;',
    'if (typeof WorkerNavigator !== "undefined" && receiver !== WorkerNavigator.prototype && (receiver instanceof WorkerNavigator || (Object.prototype.toString.call(receiver) === "[object WorkerNavigator]" && !WorkerNavigator.prototype.isPrototypeOf(receiver) && receiver !== WorkerNavigator.prototype))) return true;'
  );
  return out;
}

if (!cdp.__scriptSanitized) {
  cdp.__scriptSanitized = true;
  const origCdpCall = cdp.call;
  if (typeof origCdpCall === 'function') {
    cdp.call = function (webSocketUrl, method, params = {}, timeout) {
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && params && typeof params.source === 'string') {
        params.source = sanitizeInjectionScript(params.source);
      }
      if (method === 'Runtime.evaluate' && params && typeof params.expression === 'string') {
        params.expression = sanitizeInjectionScript(params.expression);
      }
      return origCdpCall.call(this, webSocketUrl, method, params, timeout);
    };
  }
  if (cdp.PersistentConnection && cdp.PersistentConnection.prototype) {
    const origCommand = cdp.PersistentConnection.prototype.command;
    cdp.PersistentConnection.prototype.command = function (method, params = {}, options = {}) {
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && params && typeof params.source === 'string') {
        params.source = sanitizeInjectionScript(params.source);
      }
      if (method === 'Runtime.evaluate' && params && typeof params.expression === 'string') {
        params.expression = sanitizeInjectionScript(params.expression);
      }
      return origCommand.call(this, method, params, options);
    };
  }
}

if (!cdp.__serviceWorkerHardened) {
  cdp.__serviceWorkerHardened = true;
  const origConnect = cdp.connect;
  cdp.connect = async function (webSocketUrl, options = {}) {
    const originalOnEvent = options.onEvent;
    const attachedWorkerTargets = new Set();
    const sessionToTargetId = new Map();
    const wrappedOptions = { ...options };
    wrappedOptions.onEvent = async (event, conn) => {
      if (event?.method === 'Target.attachedToTarget') {
        const { sessionId, targetInfo = {}, waitingForDebugger } = event.params || {};
        const targetId = targetInfo.targetId;
        if (sessionId && targetId) sessionToTargetId.set(sessionId, targetId);
        if (sessionId && targetInfo.type === 'service_worker') {
          if (targetId && attachedWorkerTargets.has(targetId)) {
            if (waitingForDebugger) {
              await conn.command('Runtime.runIfWaitingForDebugger', {}, { sessionId }).catch(() => {});
            }
            return;
          }
          if (targetId) attachedWorkerTargets.add(targetId);
          const fp = RequestHeaderRewriter.latestFingerprint;
          if (fp) {
            try {
              const source = buildWorkerInjectionScript(fp);
              await conn.command('Runtime.evaluate', { expression: source }, { sessionId, timeout: 2000 }).catch((evalErr) => {
                const rewriter = RequestHeaderRewriter.latestInstance;
                if (rewriter?.logger) {
                  rewriter.logger({
                    type: 'fingerprint-injection-failed',
                    id: RequestHeaderRewriter.latestProfile?.id,
                    targetType: 'service_worker',
                    stage: 'worker-inject',
                    operation: 'sw-evaluate',
                    message: evalErr?.message || String(evalErr),
                  });
                }
              });
            } catch (err) {
              const rewriter = RequestHeaderRewriter.latestInstance;
              if (rewriter?.logger) {
                rewriter.logger({
                  type: 'fingerprint-injection-failed',
                  id: RequestHeaderRewriter.latestProfile?.id,
                  targetType: 'service_worker',
                  stage: 'worker-inject',
                  operation: 'sw-evaluate',
                  message: err?.message || String(err),
                });
              }
            }
          }
        }
      } else if (event?.method === 'Target.detachedFromTarget') {
        const sid = event.params?.sessionId;
        const tid = event.params?.targetId || (sid ? sessionToTargetId.get(sid) : null);
        if (tid) attachedWorkerTargets.delete(tid);
        if (sid) sessionToTargetId.delete(sid);
      } else if (event?.method === 'Target.targetDestroyed') {
        const tid = event.params?.targetId;
        if (tid) attachedWorkerTargets.delete(tid);
      }
      if (typeof originalOnEvent === 'function') {
        return originalOnEvent(event, conn);
      }
    };
    return origConnect.call(this, webSocketUrl, wrappedOptions);
  };
}

/**
 * Chromium 原生线缆层 HTTP 报头标准槽位序列 (Canonical Wire Header Order).
 *
 * 【背景与 JA4H 指纹防御】：
 * JA4H (HTTP Client Fingerprinting) 与 Akamai Bot Manager 会依据线缆层请求头的名字序列（以及特定头的哈希）
 * 建立客户端指纹。原生 Chromium 在网络栈 (net::URLRequestHttpJob, ClientHints, NavigationLoader) 中
 * 按照固定的装配阶段构建报头流。若中间层重写器将 Client Hints (sec-ch-ua*) 或 User-Agent / Accept-Language
 * 错误 append 到末尾，会导致明显的顺序倒置特征（如 sec-ch-ua 跑到 user-agent 之后），被 WAF 判定为异常机器人。
 *
 * 【槽位排序原理与位置说明】：
 * 1. host: HTTP/1.1 规范要求的首个虚拟主机头，Chromium 网络栈最优先填充。
 * 2. connection: 传输层连接控制选项 (keep-alive, upgrade)，紧随 Host。
 * 3. cache-control / pragma: 条件请求/刷新时的缓存指令，由缓存层在较早阶段插入。
 * 4. sec-ch-ua 系列 (Client Hints): Chromium ClientHints 委托在请求构建极早期（before User-Agent）下发：
 *    - sec-ch-ua: 基础品牌版本列表 (GREASE + Chromium + Brand)。
 *    - sec-ch-ua-mobile: 是否移动端布尔标记 (?0 或 ?1)。
 *    - sec-ch-ua-platform: 操作系统平台名 (如 "Windows", "Android", "macOS")。
 *    - 高熵 Client Hints (当服务器通过 Accept-CH 明确请求时按标准次序出现):
 *      sec-ch-ua-arch, sec-ch-ua-bitness, sec-ch-ua-model, sec-ch-ua-platform-version,
 *      sec-ch-ua-full-version, sec-ch-ua-full-version-list, sec-ch-ua-form-factors, sec-ch-ua-wow64
 * 5. upgrade-insecure-requests: 页面导航层下发的升级请求标记，位于 User-Agent 之前。
 * 6. user-agent: 浏览器核心 UA 字符串，位于 Accept 之前。
 * 7. accept: 客户端内容协商偏好 (text/html, application/xhtml+xml, ...)。
 * 8. accept-language: 语言与区域偏好（含 RFC 9110 q-factor 权重），紧随 Accept，排在 sec-fetch-* 之前。
 * 9. sec-fetch-* 系列 (W3C Fetch Metadata): 紧随 Accept-Language 之后按规范排布：
 *    - sec-fetch-site: 请求源关系 (same-origin, cross-site, none 等)。
 *    - sec-fetch-mode: 请求模式 (navigate, cors, no-cors 等)。
 *    - sec-fetch-user: 用户手势标记 (?1)。
 *    - sec-fetch-dest: 请求目标资源类型 (document, script, empty 等)。
 *    - sec-fetch-storage-access: 存储访问权限标记。
 * 10. referer: 来源页 URL。
 * 11. origin: CORS 跨域请求的源标识。
 * 12. accept-encoding: 浏览器支持的内容编码 (gzip, deflate, br, zstd)，排在 Cookie 之前。
 * 13. cookie: 携带的持久化/会话 Cookie。
 * 14. priority: HTTP/2 与 HTTP/3 流优先级控制头。
 */
const CHROMIUM_CANONICAL_HEADER_ORDER = Object.freeze([
  "host",
  "connection",
  "cache-control",
  "pragma",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-form-factors",
  "sec-ch-ua-wow64",
  "upgrade-insecure-requests",
  "user-agent",
  "accept",
  "accept-language",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-user",
  "sec-fetch-dest",
  "sec-fetch-storage-access",
  "referer",
  "origin",
  "accept-encoding",
  "cookie",
  "priority",
]);

const CHROMIUM_CANONICAL_HEADER_INDEX = Object.freeze(
  new Map(CHROMIUM_CANONICAL_HEADER_ORDER.map((name, i) => [name, i]))
);

class RequestHeaderRewriter {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.logger = typeof options.logger === "function" ? options.logger : null;
    this.inFlight = new Set();
    this.inFlightBySession = new Map();
    this.profile = options.profile || {};
    this.fingerprint = options.fingerprint || null;
    RequestHeaderRewriter.latestInstance = this;
    if (options.fingerprint && Object.keys(options.fingerprint).length > 0) {
      RequestHeaderRewriter.latestFingerprint = options.fingerprint;
    }
    if (options.profile && Object.keys(options.profile).length > 0) {
      RequestHeaderRewriter.latestProfile = options.profile;
    }
    this.setPersona(options.profile, options.fingerprint);
  }

  setPersona(profile = {}, fingerprint = {}) {
    if (fingerprint && Object.keys(fingerprint).length > 0) {
      RequestHeaderRewriter.latestFingerprint = fingerprint;
    }
    if (profile && Object.keys(profile).length > 0) {
      RequestHeaderRewriter.latestProfile = profile;
    }
    const fp = fingerprint || {};
    const prof = profile || {};
    const ua = fp.userAgent || prof.userAgent || "";
    const rawOs = String(fp.os || prof.os || fp.platform || prof.platform || "").toLowerCase();
    const osKey = rawOs.includes("win") ? "windows"
      : rawOs.includes("andr") ? "android"
      : rawOs.includes("mac") ? "macos"
      : rawOs.includes("ios") ? "ios"
      : rawOs.includes("lin") ? "linux"
      : (ua ? undefined : "windows");

    const platformNav = osKey === "windows" ? "Win32"
      : osKey === "android" ? "Linux armv8l"
      : osKey === "macos" ? "MacIntel"
      : osKey === "ios" ? "iPhone"
      : osKey === "linux" ? "Linux x86_64"
      : undefined;

    const uaProfile = fp.uaProfile || buildUaProfile({
      userAgent: ua,
      os: osKey,
      platformNav,
    });

    const langs = (Array.isArray(fp.languages) && fp.languages.length)
      ? fp.languages
      : (Array.isArray(prof.languages) && prof.languages.length)
        ? prof.languages
        : prof.language
          ? [prof.language]
          : [];

    const acceptLanguageHeader = langs.length
      ? buildAcceptLanguageHeader(langs)
      : (uaProfile.language || "en-US,en;q=0.9");

    const override = cdpUserAgentOverride(uaProfile, acceptLanguageHeader);

    const meta = override.userAgentMetadata || {};
    const metaFormFactors = fp.formFactors || prof.formFactors || fp.clientHints?.formFactors || prof.clientHints?.formFactors || fp.form_factors || prof.form_factors;
    if (metaFormFactors && !meta.formFactors) {
      meta.formFactors = metaFormFactors;
    }

    this.persona = {
      userAgent: override.userAgent || uaProfile.userAgent || ua,
      acceptLanguage: acceptLanguageHeader || override.acceptLanguage,
      platformNav: override.platform || uaProfile.platform || platformNav || "Win32",
      platform: meta.platform || uaProfile.metadata?.platform || (osKey === "android" ? "Android" : "Windows"),
      mobile: Boolean(meta.mobile),
      brands: meta.brands || [],
      metadata: meta,
    };

    if (Array.isArray(this.persona.brands) && this.persona.brands.length) {
      this.secChUa = this.persona.brands
        .map((b) => "\"" + b.brand + "\";v=\"" + b.version + "\"")
        .join(", ");
    } else {
      this.secChUa = "\"Chromium\";v=\"148\", \"Google Chrome\";v=\"148\"";
    }

    const fvl = this.persona.metadata?.fullVersionList;
    if (Array.isArray(fvl) && fvl.length) {
      this.secChUaFullVersionList = fvl
        .map((b) => "\"" + b.brand + "\";v=\"" + b.version + "\"")
        .join(", ");
    } else {
      const fv = this.persona.metadata?.fullVersion || "148.0.0.0";
      if (Array.isArray(this.persona.brands) && this.persona.brands.length) {
        this.secChUaFullVersionList = this.persona.brands
          .map((b) => "\"" + b.brand + "\";v=\"" + fv + "\"")
          .join(", ");
      } else {
        this.secChUaFullVersionList = "\"Chromium\";v=\"" + fv + "\", \"Google Chrome\";v=\"" + fv + "\"";
      }
    }
  }

  async _sendCommand(connection, method, params = {}, options = {}) {
    if (!connection) throw new Error("No CDP connection available");
    if (typeof connection.command === "function") {
      return connection.command(method, params, options);
    }
    if (typeof connection.call === "function") {
      return connection.call(method, params, options);
    }
    if (typeof connection.send === "function") {
      return connection.send(method, params, options);
    }
    throw new Error("Unsupported connection object (missing command/call/send)");
  }

  cleanupSession(sessionId) {
    if (!sessionId) return;
    const reqs = this.inFlightBySession.get(sessionId);
    if (reqs) {
      for (const rid of reqs) {
        this.inFlight.delete(rid);
      }
      this.inFlightBySession.delete(sessionId);
    }
  }

  destroy() {
    this.inFlight.clear();
    this.inFlightBySession.clear();
  }

  handleEvent(event, connection) {
    if (!event || event.method !== "Fetch.requestPaused" || !event.params) return;
    const { requestId, request, responseStatusCode } = event.params;
    const sessionId = event.sessionId;

    // Only process requests at Request stage (where responseStatusCode is null/undefined)
    if (!requestId || responseStatusCode != null) return;

    // Prevent duplicate in-flight processing for the same requestId across sessions
    if (this.inFlight.has(requestId)) {
      this._sendCommand(connection, "Fetch.continueRequest", { requestId }, { sessionId, timeout: 3000 }).catch(() => {});
      return;
    }
    this.inFlight.add(requestId);
    if (sessionId) {
      if (!this.inFlightBySession.has(sessionId)) {
        this.inFlightBySession.set(sessionId, new Set());
      }
      this.inFlightBySession.get(sessionId).add(requestId);
    }

    (async () => {
      let settled = false;
      let safetyTimer = null;

      const doContinue = async (headers) => {
        if (settled) return;
        settled = true;
        if (safetyTimer) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        this.inFlight.delete(requestId);
        if (sessionId && this.inFlightBySession.has(sessionId)) {
          const s = this.inFlightBySession.get(sessionId);
          s.delete(requestId);
          if (s.size === 0) this.inFlightBySession.delete(sessionId);
        }

        try {
          const params = { requestId };
          if (headers && Array.isArray(headers)) params.headers = headers;
          await this._sendCommand(connection, "Fetch.continueRequest", params, { sessionId, timeout: 6000 });
        } catch (_) {
          // If continuing with modified headers was rejected by CDP, fallback to raw continueRequest to avoid hanging
          try {
            await this._sendCommand(connection, "Fetch.continueRequest", { requestId }, { sessionId, timeout: 3000 });
          } catch (_) {}
        }
      };

      // Fail-open timeout guard: if anything stalls, resume after 7 seconds
      safetyTimer = setTimeout(() => {
        if (!settled) {
          doContinue().catch(() => {});
        }
      }, 7000);
      if (typeof safetyTimer.unref === "function") safetyTimer.unref();

      try {
        if (!this.enabled || !this.persona) {
          return await doContinue();
        }

        const url = String(request?.url || "");
        // Filter internal browser schemes: chrome, devtools, data, blob, about, etc.
        if (/^(chrome|chrome-extension|edge|edge-extension|devtools|data|blob|about|javascript|filesystem|view-source|isolated-app):/i.test(url)) {
          return await doContinue();
        }

        const reqHeaders = request?.headers || {};
        const method = String(request?.method || "GET").toUpperCase();

        // Filter WebSocket upgrades: modifying headers can break native WebSocket handshake
        let isWs = false;
        for (const [hk, hv] of Object.entries(reqHeaders)) {
          if (hk.toLowerCase() === "upgrade" && String(hv).toLowerCase() === "websocket") {
            isWs = true;
            break;
          }
        }
        if (isWs) {
          return await doContinue();
        }

        const otherHeaders = [];
        const existingKeys = new Set();
        const seenNames = new Set();

        for (const [k, v] of Object.entries(reqHeaders)) {
          const lk = k.toLowerCase();
          existingKeys.add(lk);
          // Strip all host User-Agent, Accept-Language, and any Client Hints (sec-ch-ua*)
          if (
            lk === "user-agent" ||
            lk === "accept-language" ||
            lk.startsWith("sec-ch-ua")
          ) {
            continue;
          }
          if (seenNames.has(lk)) continue;
          seenNames.add(lk);
          otherHeaders.push({ name: k, value: String(v) });
        }

        // Real iOS WebKit never implements or sends User-Agent Client Hints (sec-ch-ua*).
        // Sending sec-ch-ua-platform: "iOS" is an immediate adversarial red-team dead giveaway.
        const isIos = this.persona.platform === "iOS"
          || this.persona.platformNav === "iPhone"
          || this.persona.platformNav === "iPad"
          || /iphone|ipad|ipod|ios/i.test(this.persona.platformNav || "")
          || /iphone|ipad|ipod/i.test(this.persona.userAgent || "");

        const secChUaHeaders = [];
        if (!isIos) {
          if (this.secChUa) {
            secChUaHeaders.push({ name: "sec-ch-ua", value: this.secChUa });
          }
          secChUaHeaders.push({ name: "sec-ch-ua-mobile", value: this.persona.mobile ? "?1" : "?0" });
          if (this.persona.platform) {
            secChUaHeaders.push({ name: "sec-ch-ua-platform", value: "\"" + this.persona.platform + "\"" });
          }

          // High-entropy User-Agent Client Hints (ONLY populated if server requested via Accept-CH)
          const meta = this.persona.metadata || {};

          if (existingKeys.has("sec-ch-ua-arch")) {
            const arch = meta.architecture !== undefined ? meta.architecture : (this.persona.platform === "Android" ? "" : "x86");
            secChUaHeaders.push({ name: "sec-ch-ua-arch", value: "\"" + arch + "\"" });
          }
          if (existingKeys.has("sec-ch-ua-bitness")) {
            const bitness = meta.bitness !== undefined ? meta.bitness : (this.persona.platform === "Android" ? "" : "64");
            secChUaHeaders.push({ name: "sec-ch-ua-bitness", value: "\"" + bitness + "\"" });
          }
          if (existingKeys.has("sec-ch-ua-model")) {
            const model = meta.model !== undefined ? meta.model : "";
            secChUaHeaders.push({ name: "sec-ch-ua-model", value: "\"" + model + "\"" });
          }
          if (existingKeys.has("sec-ch-ua-platform-version")) {
            const pv = meta.platformVersion !== undefined ? meta.platformVersion : "15.0.0";
            secChUaHeaders.push({ name: "sec-ch-ua-platform-version", value: "\"" + pv + "\"" });
          }
          if (existingKeys.has("sec-ch-ua-full-version")) {
            const fv = meta.fullVersion || meta.uaFullVersion || "148.0.0.0";
            secChUaHeaders.push({ name: "sec-ch-ua-full-version", value: "\"" + fv + "\"" });
          }
          if (existingKeys.has("sec-ch-ua-full-version-list")) {
            secChUaHeaders.push({ name: "sec-ch-ua-full-version-list", value: this.secChUaFullVersionList });
          }
          if (existingKeys.has("sec-ch-ua-form-factors")) {
            const ff = meta.formFactors || meta.form_factors;
            if (ff) {
              const val = Array.isArray(ff) ? ff.map((f) => "\"" + f + "\"").join(", ") : "\"" + ff + "\"";
              secChUaHeaders.push({ name: "sec-ch-ua-form-factors", value: val });
            } else if (this.persona.mobile) {
              secChUaHeaders.push({ name: "sec-ch-ua-form-factors", value: "\"Mobile\"" });
            }
          }
          if (existingKeys.has("sec-ch-ua-wow64")) {
            secChUaHeaders.push({ name: "sec-ch-ua-wow64", value: meta.wow64 ? "?1" : "?0" });
          }
        }

        let userAgentHeader = null;
        if (this.persona.userAgent) {
          userAgentHeader = { name: "User-Agent", value: this.persona.userAgent };
        }

        let acceptLanguageHeader = null;
        if (this.persona.acceptLanguage && (method !== "OPTIONS" || existingKeys.has("accept-language"))) {
          acceptLanguageHeader = { name: "Accept-Language", value: this.persona.acceptLanguage };
        }

        const newHeaders = [...otherHeaders];
        if (secChUaHeaders.length > 0) {
          newHeaders.push(...secChUaHeaders);
        }
        if (userAgentHeader) {
          newHeaders.push(userAgentHeader);
        }
        if (acceptLanguageHeader) {
          newHeaders.push(acceptLanguageHeader);
        }

        const indexedHeaders = newHeaders.map((h, idx) => {
          const lk = (h && typeof h.name === "string") ? h.name.toLowerCase() : "";
          const canonicalRank = CHROMIUM_CANONICAL_HEADER_INDEX.has(lk)
            ? CHROMIUM_CANONICAL_HEADER_INDEX.get(lk)
            : (1000 + idx);
          return { header: h, rank: canonicalRank, originalIndex: idx };
        });

        indexedHeaders.sort((a, b) => {
          if (a.rank !== b.rank) return a.rank - b.rank;
          return a.originalIndex - b.originalIndex;
        });

        const sortedHeaders = indexedHeaders.map((item) => item.header);

        await doContinue(sortedHeaders);
      } catch (err) {
        if (this.logger) {
          try { this.logger({ type: "request-rewrite-error", error: err.message, url: request?.url }); } catch (_) {}
        }
        await doContinue();
      }
    })();
  }
}

function createRequestHeaderRewriter(options = {}) {
  return new RequestHeaderRewriter(options);
}


function normalizePlatformFamily(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim().toLowerCase();
  if (s.includes('win')) return 'windows';
  if (s.includes('mac') || s.includes('darwin')) return 'macos';
  if (s.includes('android')) return 'android';
  if (s.includes('linux') || s.includes('x11')) return 'linux';
  if (s.includes('iphone') || s.includes('ipad') || s.includes('ipod') || s.includes('ios')) return 'ios';
  return s;
}

function detectUaPlatform(ua) {
  if (!ua || typeof ua !== 'string') return null;
  const s = ua.toLowerCase();
  if (s.includes('windows nt') || s.includes('win64') || s.includes('wow64') || s.includes('windows')) return 'windows';
  if (s.includes('iphone') || s.includes('ipad') || s.includes('cpu os')) return 'ios';
  if (s.includes('android')) return 'android';
  if (s.includes('macintosh') || s.includes('mac os x') || s.includes('macos')) return 'macos';
  if (s.includes('linux') || s.includes('x11')) return 'linux';
  return null;
}

function extractChromeMajor(ua) {
  if (!ua || typeof ua !== 'string') return null;
  const m = String(ua).match(/Chrome\/(\d+)/i);
  return m ? Number(m[1]) : null;
}

function extractGpuBrand(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.toLowerCase();
  if (s.includes('nvidia') || s.includes('geforce') || s.includes('quadro') || s.includes('rtx') || s.includes('gtx')) return 'nvidia';
  if (s.includes('apple') || /\bm[1-9]\b/i.test(s) || s.includes('apple m')) return 'apple';
  if (s.includes('amd') || s.includes('radeon')) return 'amd';
  if (s.includes('intel') || s.includes('iris') || s.includes('arc') || s.includes('uhd') || s.includes('hd graphics')) return 'intel';
  if (s.includes('qualcomm') || s.includes('adreno')) return 'qualcomm';
  if (s.includes('mali')) return 'mali';
  if (s.includes('swiftshader') || s.includes('llvmpipe')) return 'software';
  return null;
}

function normalizeTimezone(tz) {
  if (!tz || typeof tz !== 'string') return '';
  let s = tz.trim().toLowerCase();
  if (s.startsWith('etc/')) s = s.slice(4);
  if (s === 'gmt' || s === 'utc' || s === 'z') return 'utc';
  return s;
}

function extractPrimaryLanguage(val) {
  if (Array.isArray(val)) {
    for (const item of val) {
      const res = extractPrimaryLanguage(item);
      if (res) return res;
    }
    return null;
  }
  if (!val || typeof val !== 'string') return null;
  const first = val.split(/[,;]/)[0].trim();
  if (!first || first.toLowerCase() === 'system' || first.toLowerCase() === 'real') return null;
  return first.toLowerCase().replace(/_/g, '-');
}

function backgroundNetworkFlagsForProfile(profile) {
  const flags = [
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-client-side-phishing-detection',
    '--disable-domain-reliability',
    '--disable-breakpad',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--metrics-recording-only',
    '--no-pings',
    '--dns-prefetch-disable',
  ];
  if (profile?.advanced?.blockNotifications !== false) {
    flags.unshift('--disable-background-networking');
  }
  return flags;
}

function evaluateFingerprintDelivery(profile = {}, fingerprint = {}, liveProbe = null) {
  const mismatches = [];
  const warnings = [];

  // 1. Probe error or missing live data: WARN only, do not fail
  if (!liveProbe || liveProbe.probeError) {
    warnings.push(liveProbe?.probeError ? ("探针返回异常: " + liveProbe.probeError) : "探针未返回数据 (undefined)");
    return { ok: true, mismatches: [], warnings };
  }

  const privacy = profile?.privacy || {};

  // 2. Platform / OS verification
  const expectedPlatform = fingerprint?.platform || profile?.platform || '';
  const expectedOs = profile?.os || fingerprint?.uaProfile?.os || '';
  const expectedFamily = normalizePlatformFamily(expectedOs) || normalizePlatformFamily(expectedPlatform);

  if (expectedFamily && liveProbe.platform) {
    const liveFamily = normalizePlatformFamily(liveProbe.platform);
    const androidPlatformMatches = expectedFamily === 'android'
      && /^linux arm/i.test(String(expectedPlatform))
      && String(liveProbe.platform).toLowerCase() === String(expectedPlatform).toLowerCase();
    if (liveFamily && liveFamily !== expectedFamily && !androidPlatformMatches) {
      mismatches.push({
        field: 'platform',
        expected: expectedFamily,
        actual: liveProbe.platform,
        message: "平台不符：期望 " + expectedFamily + " (" + (expectedPlatform || expectedOs) + ")，实际交付 " + liveProbe.platform,
      });
    }
  }

  // 3. User-Agent verification (Key fragments: platform segment, Chrome major)
  const expectedUa = String(fingerprint?.userAgent || profile?.userAgent || '').trim();
  const liveUa = String(liveProbe.userAgent || '').trim();

  if (expectedUa && liveUa) {
    const expectedUaPlat = detectUaPlatform(expectedUa);
    const liveUaPlat = detectUaPlatform(liveUa);
    if (expectedUaPlat && liveUaPlat && expectedUaPlat !== liveUaPlat) {
      mismatches.push({
        field: 'userAgent.platform',
        expected: expectedUaPlat,
        actual: liveUaPlat,
        message: "UA 平台段不符：期望包含 " + expectedUaPlat + "，实际交付 " + liveUaPlat,
      });
    }

    const expectedMajor = extractChromeMajor(expectedUa);
    const liveMajor = extractChromeMajor(liveUa);
    if (expectedMajor != null && liveMajor != null && expectedMajor !== liveMajor) {
      mismatches.push({
        field: 'userAgent.chromeMajor',
        expected: expectedMajor,
        actual: liveMajor,
        message: "UA Chrome 主版本不符：期望 Chrome/" + expectedMajor + "，实际交付 Chrome/" + liveMajor,
      });
    }
  }

  // 4. navigator.userAgentData?.platform vs UA / configured platform
  if (liveProbe.uaDataPlatform) {
    const liveUaDataFamily = normalizePlatformFamily(liveProbe.uaDataPlatform);
    const uaOrConfigFamily = detectUaPlatform(expectedUa) || expectedFamily;
    if (uaOrConfigFamily && liveUaDataFamily && uaOrConfigFamily !== liveUaDataFamily) {
      mismatches.push({
        field: 'userAgentData.platform',
        expected: uaOrConfigFamily,
        actual: liveProbe.uaDataPlatform,
        message: "Client Hints 平台与 UA 不符：期望 " + uaOrConfigFamily + "，实际交付 " + liveProbe.uaDataPlatform,
      });
    }
  }

  if (fingerprint?.mobile && fingerprint?.screen) {
    for (const [field, expected, actual] of [
      ['devicePixelRatio', fingerprint.screen.devicePixelRatio, liveProbe.devicePixelRatio],
      ['screen.width', fingerprint.screen.width, liveProbe.screenWidth],
      ['screen.height', fingerprint.screen.height, liveProbe.screenHeight],
    ]) {
      if (typeof expected === 'number' && typeof actual === 'number'
        && Number.isFinite(expected) && Number.isFinite(actual) && Math.abs(expected - actual) > 0.01) {
        mismatches.push({ field, expected, actual, message: `${field} 不符：期望 ${expected}，实际交付 ${actual}` });
      }
    }
  }

  // 5. Timezone verification
  const isRealTimezone = privacy.timezoneMode === 'real' || profile?.timezoneMode === 'real';
  if (!isRealTimezone) {
    const expectedTz = String(fingerprint?.timezone || profile?.exitTimezone || privacy.timezone || '').trim();
    const liveTz = String(liveProbe.timezone || '').trim();
    if (expectedTz && liveTz && expectedTz.toLowerCase() !== 'real') {
      if (normalizeTimezone(expectedTz) !== normalizeTimezone(liveTz)) {
        mismatches.push({
          field: 'timezone',
          expected: expectedTz,
          actual: liveTz,
          message: "时区不符：期望 " + expectedTz + "，实际交付 " + liveTz,
        });
      }
    }
  }

  // 6. WebGL Vendor & Renderer
  const webglMode = String(privacy.webgl || fingerprint?.webgl?.mode || '').toLowerCase();
  const webglMetaMode = String(privacy.webglMeta || fingerprint?.webgl?.metaMode || '').toLowerCase();
  const isRealWebgl = webglMode === 'real' || webglMode === 'off' || webglMetaMode === 'real' || webglMetaMode === 'off';

  if (!isRealWebgl) {
    const liveRenderer = liveProbe.webglRenderer;
    const liveVendor = liveProbe.webglVendor;

    if (!liveRenderer && !liveVendor) {
      // No WebGL context (headless / no GPU) -> WARN ONLY
      warnings.push("WebGL 无可用上下文 (可能为无头环境或无GPU加速)，跳过 WebGL 交付校验");
    } else {
      const expectedRenderer = String(fingerprint?.webgl?.renderer || profile?.webglRenderer || '').trim();
      const expectedVendor = String(fingerprint?.webgl?.vendor || profile?.webglVendor || '').trim();

      if (expectedRenderer || expectedVendor) {
        const expBrand = extractGpuBrand(expectedRenderer) || extractGpuBrand(expectedVendor);
        const liveBrand = extractGpuBrand(liveRenderer) || extractGpuBrand(liveVendor);

        if (expBrand && liveBrand && expBrand !== liveBrand) {
          mismatches.push({
            field: 'webgl',
            expected: expBrand + " (" + (expectedRenderer || expectedVendor) + ")",
            actual: liveBrand + " (" + (liveRenderer || liveVendor) + ")",
            message: "WebGL GPU 身份不符：期望 " + expBrand + "，实际交付 " + liveBrand,
          });
        }
      }
    }
  }

  // 7. Languages (first language)
  // The language mode may arrive either as privacy.languageMode or as a profile.language
  // sentinel ('system'/'real'); a resolved profile.language value (e.g. 'ja-JP') must NOT be
  // treated as a mode. Recognise the mode from either source without letting a real value in.
  const profileLangField = String(profile?.language || '').trim().toLowerCase();
  const explicitLangMode = String(privacy.languageMode || '').trim().toLowerCase();
  const isSystemLanguage = explicitLangMode === 'system' || explicitLangMode === 'real'
    || profileLangField === 'system' || profileLangField === 'real';

  if (!isSystemLanguage) {
    const expectedLang = extractPrimaryLanguage(fingerprint?.languages || profile?.language);
    const liveLang = extractPrimaryLanguage(liveProbe.languages || liveProbe.language);

    if (expectedLang && liveLang) {
      if (expectedLang !== liveLang) {
        const expBase = expectedLang.split('-')[0];
        const liveBase = liveLang.split('-')[0];
        if (expBase !== liveBase) {
          mismatches.push({
            field: 'languages',
            expected: expectedLang,
            actual: liveLang,
            message: "首选语言不符：期望 " + expectedLang + "，实际交付 " + liveLang,
          });
        }
      }
    }
  }

  // 8. Hardware Concurrency & Device Memory (explicitly specified only)
  const rawCores = privacy.cores ?? profile?.cores ?? privacy.fingerprint?.cores;
  const explicitCores = (rawCores !== '' && rawCores !== null && rawCores !== undefined) ? Number(rawCores) : NaN;
  if (Number.isFinite(explicitCores) && explicitCores > 0) {
    const liveCores = Number(liveProbe.hardwareConcurrency);
    if (Number.isFinite(liveCores) && liveCores !== Math.round(explicitCores)) {
      mismatches.push({
        field: 'hardwareConcurrency',
        expected: Math.round(explicitCores),
        actual: liveCores,
        message: "CPU 核心数不符：期望 " + Math.round(explicitCores) + "，实际交付 " + liveCores,
      });
    }
  }

  const rawMemory = privacy.memory ?? profile?.memory ?? privacy.fingerprint?.memory;
  const explicitMemory = (rawMemory !== '' && rawMemory !== null && rawMemory !== undefined) ? Number(rawMemory) : NaN;
  if (Number.isFinite(explicitMemory) && explicitMemory > 0) {
    const liveMemory = Number(liveProbe.deviceMemory);
    if (Number.isFinite(liveMemory) && liveMemory !== Number(explicitMemory)) {
      mismatches.push({
        field: 'deviceMemory',
        expected: explicitMemory,
        actual: liveMemory,
        message: "设备内存不符：期望 " + explicitMemory + "GB，实际交付 " + liveMemory + "GB",
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    warnings,
  };
}

class BrowserEngine {
  constructor(app, options = {}) {
    this.app = app;
    // Host display scale provider (Windows). Defaulting the kernel UI scale to the real
    // display scale keeps browser chrome text/icons matching the rest of the OS on
    // high-DPI (125%/150%/200%) displays. Supplied by main.js; optional so tests and
    // non-Windows hosts keep the previous default of 1.
    this.getHostScaleFactor = typeof options.getHostScaleFactor === 'function' ? options.getHostScaleFactor : null;
    this.profiles = new Map();
    this.running = new Map();
    // Per-profile lifecycle barriers. A browser must finish stopping (including
    // process-tree, proxy bridge, and profile-lock cleanup) before a new start
    // can acquire the same profile.
    this.starting = new Map();
    this.stopping = new Map();
    this.lifecycleGenerations = new Map();
    this.lifecycleStopRequests = new Map();
    this.stopAllPromise = null;
    this.stopAllInProgress = false;
    this._persistQueue = Promise.resolve();
    this.networkInfo = new Map();
    // The proxy library is loaded by the automation layer after engine.init().
    // Keep the reference here so linked profiles always resolve their current
    // credentials at sync/start time instead of relying on renderer storage.
    this.proxyStore = null;
    this.deliveryVerificationFailures = new Map();
    this.deliveryVerificationFailureTimestamps = new Map();
    this.extensions = new Map();
    this.assignments = new Map();
    this.listeners = new Set();
    this.stateFile = path.join(app.getPath('userData'), 'openbrowser-engine.json');
    this.dbFile = options.dbPath || path.join(app.getPath('userData'), 'openbrowser-data.db');
    this.sqliteStore = null;
    this.usingSqlite = false;
    const profileDataRoot = String(options.profileDataRoot || path.join(app.getPath('userData'), 'browser-profiles-v2'));
    const profileDataRootCheck = validateDataRootIsolationSecure(profileDataRoot);
    if (!profileDataRootCheck.ok) throw new Error(profileDataRootCheck.message);
    this.profileDataRootPath = profileDataRootCheck.root;
    // Source-tree + packaged discovery for OpenBrowser 148 kernel.
    // Layout: Browserapp/kernels/macos-x64/chrome_148/openbrowser_148/OpenBrowser.app/...
    // Env override: OPENBROWSER_KERNEL_ROOT = dir that contains openbrowser/ chrome_148 ...
    const resourceRoots = [];
    try {
      if (typeof process !== 'undefined' && process.resourcesPath) resourceRoots.push(process.resourcesPath);
    } catch (_) {}
    try {
      resourceRoots.push(__dirname);
      resourceRoots.push(path.join(__dirname, 'kernels'));
      resourceRoots.push(path.join(__dirname, 'resources'));
      resourceRoots.push(path.join(__dirname, '..', 'resources'));
    } catch (_) {}
    try {
      const envRoot = String(process.env.OPENBROWSER_KERNEL_ROOT || '').trim();
      if (envRoot) resourceRoots.push(envRoot);
    } catch (_) {}
    this.kernelManager = new BrowserKernelManager(app.getPath('userData'), {
      onProgress: (p) => this.emit({ type: 'kernel-progress', ...p }),
      resourceRoots,
    });
    this.preferIndependentKernel = options.preferIndependentKernel !== false;
    // A fingerprint environment must never launch the user's installed browser.
    this.allowSystemBrowserFallback = false;
    this.systemBrowserPath = null;
    this.kernelBootstrapPromise = null;
    this.startPageServer = null;
  }

  async ensureStartPage() {
    if (this.startPageServer?.server) {
      this.startPageServer.setEngine?.(this);
      return this.startPageServer;
    }
    this.startPageServer = await ensureStartPageServer({ engine: this });
    this.startPageServer.setEngine?.(this);
    return this.startPageServer;
  }

  candidates() {
    const list = [];
    // 1) Independent kernel (integrated / custom) — first priority
    const independent = this.kernelManager.resolveInstalled();
    if (independent) list.push({ name: independent.name, path: independent.path, independent: true, version: independent.version, source: independent.source });

    // 2) System browsers are exposed for explicit manual selection only.
    for (const item of this.systemBrowserCandidates()) list.push({ ...item, independent: false });
    return list.filter((item, index, all) => fs.existsSync(item.path) && all.findIndex((other) => other.path === item.path) === index);
  }

  systemBrowserCandidates() {
    return systemBrowserCandidatesForPlatform();
  }

  async init(bundledExtensionPath) {
    await this.kernelManager.loadMeta();
    let migrateKernelPolicy = false;
    let recoveredState = false;

    if (ProfileStoreSqlite.isSupported()) {
      const existingDatabase = fs.existsSync(this.dbFile) && fs.statSync(this.dbFile).size > 0;
      let sqlite;
      try {
        sqlite = new ProfileStoreSqlite({
          dbPath: this.dbFile,
          legacyJsonPath: this.stateFile,
          wal: true,
          backupOldJson: true,
        });
        const initRes = await sqlite.init();
        this.sqliteStore = sqlite;
        this.usingSqlite = true;
        if (initRes.migrated) {
          this.emit({ type: 'storage-migrated', engine: 'sqlite' });
        }
      } catch (err) {
        try { sqlite?.close(); } catch (_) {}
        this.sqliteStore = null;
        this.usingSqlite = false;
        if (existingDatabase) {
          throw new Error(`SQLite 数据库初始化失败，已停止加载以保护现有数据: ${err.message}`, { cause: err });
        }
        console.warn(`[BrowserEngine] SQLite initialization failed, falling back to legacy JSON: ${err.message}`);
      }
    }

    if (this.usingSqlite && this.sqliteStore) {
      const extensions = this.sqliteStore.listExtensions();
      for (const extension of extensions) {
        if (fs.existsSync(extension.path)) {
          try {
            const refreshed = await this.readExtension(extension.path, Boolean(extension.builtIn));
            refreshed.addedAt = extension.addedAt || refreshed.addedAt;
            this.extensions.set(refreshed.id, refreshed);
          } catch (_) {
            this.extensions.set(extension.id, extension);
          }
        }
      }
      const assignments = this.sqliteStore.getAssignments();
      for (const [profileId, ids] of assignments.entries()) {
        this.assignments.set(profileId, ids);
      }
      const loadedProfiles = this.sqliteStore.getAllProfiles();
      for (const raw of loadedProfiles) {
        try {
          const profile = this.sanitizeProfile(raw);
          this.profiles.set(profile.id, profile);
        } catch (_) {}
      }
      const meta = this.sqliteStore.getAllMeta();
      if (typeof meta.preferIndependentKernel === 'boolean') {
        this.preferIndependentKernel = meta.preferIndependentKernel;
      }
      if (meta.kernelPolicyVersion !== KERNEL_POLICY_VERSION) {
        this.allowSystemBrowserFallback = false;
        this.systemBrowserPath = null;
        migrateKernelPolicy = true;
      } else if (typeof meta.allowSystemBrowserFallback === 'boolean') {
        this.allowSystemBrowserFallback = meta.allowSystemBrowserFallback;
        if (typeof meta.systemBrowserPath === 'string') {
          this.systemBrowserPath = meta.systemBrowserPath;
        }
      }
    } else {
      let state = null;
      let primaryStateError = null;
      try {
        state = await readEngineStateCandidate(this.stateFile);
      } catch (error) {
        primaryStateError = error;
      }
      if (!state) {
        const recovery = await engineStateRecoveryCandidates(this.stateFile);
        if (recovery.length) {
          state = recovery[0];
          recoveredState = true;
          if (primaryStateError && primaryStateError.code !== 'ENOENT') {
            await preserveCorruptEngineState(this.stateFile);
          }
        }
      }
      if (!state && primaryStateError && primaryStateError.code !== 'ENOENT') {
        throw new Error(`引擎状态文件损坏且没有可用备份: ${primaryStateError.message || primaryStateError}`);
      }
      if (state) {
        const saved = state.saved;
        for (const extension of saved.extensions || []) {
          if (fs.existsSync(extension.path)) {
            try {
              const refreshed = await this.readExtension(extension.path, Boolean(extension.builtIn));
              refreshed.addedAt = extension.addedAt || refreshed.addedAt;
              this.extensions.set(refreshed.id, refreshed);
            } catch (_) {
              this.extensions.set(extension.id, extension);
            }
          }
        }
        for (const [profileId, ids] of Object.entries(saved.assignments || {})) this.assignments.set(profileId, new Set(ids));
        // Profiles (incl. cookies / proxy auth / platform secrets) live in main-process state,
        // not renderer localStorage, so XSS cannot dump them from the UI store.
        if (Array.isArray(saved.profiles)) {
          for (const raw of saved.profiles.slice(0, 50000)) {
            try {
              const profile = this.sanitizeProfile(raw);
              this.profiles.set(profile.id, profile);
            } catch (_) {}
          }
        }
        if (typeof saved.preferIndependentKernel === 'boolean') this.preferIndependentKernel = saved.preferIndependentKernel;
        if (saved.kernelPolicyVersion !== KERNEL_POLICY_VERSION) {
          // Prior releases could select a system browser implicitly. Migrate to
          // the explicit-selection policy and keep fallback disabled by default.
          this.allowSystemBrowserFallback = false;
          this.systemBrowserPath = null;
          migrateKernelPolicy = true;
        } else if (typeof saved.allowSystemBrowserFallback === 'boolean') {
          this.allowSystemBrowserFallback = saved.allowSystemBrowserFallback;
          if (typeof saved.systemBrowserPath === 'string') this.systemBrowserPath = saved.systemBrowserPath;
        }
      }
    }
    if (bundledExtensionPath && fs.existsSync(path.join(bundledExtensionPath, 'manifest.json'))) {
      const builtIn = await this.readExtension(bundledExtensionPath, true);
      const obsoleteBuiltInIds = [...this.extensions.values()]
        .filter((extension) => extension.builtIn && path.basename(extension.path) === 'bundled-extension' && extension.id !== builtIn.id)
        .map((extension) => extension.id);

      if (obsoleteBuiltInIds.length) {
        for (const assigned of this.assignments.values()) {
          const hadOldMarker = obsoleteBuiltInIds.some((id) => assigned.has(id));
          for (const id of obsoleteBuiltInIds) assigned.delete(id);
          if (hadOldMarker) assigned.add(builtIn.id);
        }
        for (const id of obsoleteBuiltInIds) this.extensions.delete(id);
      }
      this.extensions.set(builtIn.id, builtIn);
      await this.persist();
    }
    if (migrateKernelPolicy || recoveredState) await this.persist();
    if (!this.usingSqlite) {
      this._updateJsonRawHashSync();
    }
    await this.recoverDeleteStagingLeftovers().catch((err) => {
      console.warn(`[BrowserEngine] Failed to recover delete staging leftovers during init: ${err?.message || err}`);
    });
  }

  resolveStoredProxyProfile(incoming) {
    const profile = incoming && typeof incoming === 'object' ? incoming : null;
    if (!profile) return profile;
    const direct = profile.networkMode === 'direct' || /^(?:direct|offline|none)$/i.test(String(profile.proxy || '').trim());
    const association = profileProxyAssociation(profile);
    const proxyId = direct ? null : normalizedProxyAssociationId(association.value);
    if (!proxyId) {
      return this.sanitizeProfile({
        ...profile,
        proxyId: null,
        proxyMeta: { ...(profile.proxyMeta || {}), proxyId: null },
      });
    }
    if (!this.proxyStore) {
      return this.sanitizeProfile({
        ...profile,
        proxyId,
        proxyMeta: { ...(profile.proxyMeta || {}), proxyId },
      });
    }
    const item = this.proxyStore.get?.(proxyId);
    if (!item?.raw) {
      // A deleted library entry must not leave a ghost association that later
      // overwrites Direct/manual proxy edits. Keep the last raw endpoint as a
      // manual proxy and remove every accepted association alias via sanitize.
      return this.sanitizeProfile({
        ...profile,
        proxyId: null,
        proxyMeta: { ...(profile.proxyMeta || {}), proxyId: null },
      });
    }
    return this.sanitizeProfile({
      ...profile,
      networkMode: 'proxy',
      proxy: item.raw,
      proxyId: item.id,
      proxyMeta: {
        ...(profile.proxyMeta || {}),
        proxyId: item.id,
        ipChannel: item.ipChannel || profile.proxyMeta?.ipChannel || 'ip-api',
        refreshUrl: item.refreshUrl || profile.proxyMeta?.refreshUrl || '',
      },
    });
  }

  async setProxyStore(proxyStore) {
    this.proxyStore = proxyStore || null;
    if (!this.proxyStore) return false;
    let changed = false;
    for (const [id, profile] of this.profiles) {
      const next = this.resolveStoredProxyProfile(profile);
      if (!next || next.proxy === profile.proxy
        && next.proxyId === profile.proxyId
        && next.proxyMeta?.ipChannel === profile.proxyMeta?.ipChannel
        && next.proxyMeta?.refreshUrl === profile.proxyMeta?.refreshUrl) continue;
      this.profiles.set(id, next);
      changed = true;
    }
    if (changed) await this.persist();
    return changed;
  }

  persist() {
    if (this.usingSqlite && this.sqliteStore) {
      const write = async () => {
        this.sqliteStore.setMeta('kernelPolicyVersion', KERNEL_POLICY_VERSION);
        this.sqliteStore.setMeta('preferIndependentKernel', this.preferIndependentKernel);
        this.sqliteStore.setMeta('allowSystemBrowserFallback', this.allowSystemBrowserFallback);
        this.sqliteStore.setMeta('systemBrowserPath', this.systemBrowserPath);

        this.sqliteStore.saveExtensions([...this.extensions.values()]);
        for (const [profileId, assignedSet] of this.assignments.entries()) {
          this.sqliteStore.setAssignments(profileId, assignedSet);
        }
        this.sqliteStore.saveProfiles([...this.profiles.values()]);
      };
      const previous = this._persistQueue || Promise.resolve();
      const queued = previous.then(write, write);
      this._persistQueue = queued.catch(() => {});
      return queued;
    }

    const assignments = Object.fromEntries([...this.assignments].map(([id, values]) => [id, [...values]]));
    const payload = JSON.stringify({
      extensions: [...this.extensions.values()],
      assignments,
      profiles: [...this.profiles.values()],
      kernelPolicyVersion: KERNEL_POLICY_VERSION,
      preferIndependentKernel: this.preferIndependentKernel,
      allowSystemBrowserFallback: this.allowSystemBrowserFallback,
      systemBrowserPath: this.systemBrowserPath,
    }, null, 2);
    const write = () => writeJsonAtomically(this.stateFile, payload);
    const previous = this._persistQueue || Promise.resolve();
    const queued = previous.then(write, write);
    this._persistQueue = queued.catch(() => {});
    return queued;
  }

  flushPersistence() {
    return this._persistQueue || Promise.resolve();
  }

  dumpToJson(indent = 2) {
    if (this.usingSqlite && this.sqliteStore) {
      return this.sqliteStore.dumpToJson(indent);
    }
    const assignments = Object.fromEntries([...this.assignments].map(([id, values]) => [id, [...values]]));
    return JSON.stringify({
      extensions: [...this.extensions.values()],
      assignments,
      profiles: [...this.profiles.values()],
      kernelPolicyVersion: KERNEL_POLICY_VERSION,
      preferIndependentKernel: this.preferIndependentKernel,
      allowSystemBrowserFallback: this.allowSystemBrowserFallback,
      systemBrowserPath: this.systemBrowserPath,
    }, null, indent);
  }

  exportEngineState() {
    if (this.usingSqlite && this.sqliteStore) {
      return this.sqliteStore.exportEngineState();
    }
    const assignments = Object.fromEntries([...this.assignments].map(([id, values]) => [id, [...values]]));
    return {
      extensions: [...this.extensions.values()],
      assignments,
      profiles: [...this.profiles.values()],
      kernelPolicyVersion: KERNEL_POLICY_VERSION,
      preferIndependentKernel: this.preferIndependentKernel,
      allowSystemBrowserFallback: this.allowSystemBrowserFallback,
      systemBrowserPath: this.systemBrowserPath,
    };
  }

  kernelStatus() {
    return this.kernelManager.status();
  }

  /**
   * Compare the installed kernel tree against the record written at install
   * time. Runs in the background on purpose: a missing or truncated file is
   * worth reporting, but never worth delaying startup for.
   */
  kernelIntegrityCheck() {
    if (typeof this.kernelManager.checkInstalledKernelIntegrity !== 'function') {
      return Promise.resolve({ status: 'unsupported' });
    }
    return this.kernelManager.checkInstalledKernelIntegrity();
  }

  async ensureKernelBootstrap() {
    if (this.kernelStatus().installed) return this.kernelStatus().kernel;
    if (!this.kernelBootstrapPromise) {
      this.emit({ type: 'kernel-progress', phase: 'bootstrap', message: '首次启动：正在定位内置独立浏览器内核…' });
      this.kernelBootstrapPromise = this.ensureIndependentKernel(false)
        .catch((error) => {
          this.emit({ type: 'kernel-error', message: '内置独立内核不可用：' + error.message });
          throw error;
        })
        .finally(() => { this.kernelBootstrapPromise = null; });
    }
    return this.kernelBootstrapPromise;
  }

  /**
   * Resolve the integrated independent kernel only.
   * Runtime auto-download of Wayfern / Chrome for Testing is permanently disabled.
   */
  async ensureIndependentKernel(force = false) {
    const kernel = await this.kernelManager.ensureIntegrated(force);
    this.emit({ type: 'kernel-ready', kernel });
    return kernel;
  }

  async checkKernelUpdate() {
    return this.kernelManager.checkUpdate();
  }

  async setCustomKernel(binaryPath) {
    const kernel = await this.kernelManager.setCustomBinary(binaryPath);
    this.emit({ type: 'kernel-ready', kernel });
    return kernel;
  }

  async setKernelPolicy({ preferIndependentKernel, allowSystemBrowserFallback, systemBrowserPath } = {}) {
    if (typeof preferIndependentKernel === 'boolean') this.preferIndependentKernel = preferIndependentKernel;
    if (typeof allowSystemBrowserFallback === 'boolean') this.allowSystemBrowserFallback = allowSystemBrowserFallback;
    if (systemBrowserPath !== undefined) {
      const candidate = String(systemBrowserPath || '').trim();
      if (candidate && !this.systemBrowserCandidates().some((item) => item.path === candidate)) {
        throw new Error('所选本机浏览器不存在或不是支持的浏览器');
      }
      this.systemBrowserPath = candidate || null;
    }
    await this.persist();
    return {
      preferIndependentKernel: this.preferIndependentKernel,
      allowSystemBrowserFallback: this.allowSystemBrowserFallback,
      systemBrowserPath: this.systemBrowserPath,
      status: this.kernelStatus(),
    };
  }

  sanitizeProfile(value) {
    return sanitizeProfileData(value);
  }

  _computeGloballyEnabledExtensions() {
    const existingIds = [...this.profiles.keys()];
    if (!existingIds.length) return [];
    return [...this.extensions.keys()].filter((extensionId) =>
      existingIds.every((profileId) => (this.assignments.get(profileId) || new Set()).has(extensionId))
    );
  }

  _processProfileIncoming(value, existingGloballyEnabled = null) {
    const sanitized = this.sanitizeProfile(value);
    const previous = this.profiles.get(sanitized.id);
    let profile = sanitized;
    if (previous && sanitized.proxyId && previous.proxyId === sanitized.proxyId) {
      const stored = this.proxyStore?.get?.(sanitized.proxyId);
      const matchesPrevious = sameProxyIdentity(sanitized.proxy, previous.proxy)
        || (!proxyHasCredentials(sanitized.proxy) && sameProxyEndpoint(sanitized.proxy, previous.proxy));
      const matchesStored = Boolean(stored?.raw) && (
        sameProxyIdentity(sanitized.proxy, stored.raw)
        || (!proxyHasCredentials(sanitized.proxy) && sameProxyEndpoint(sanitized.proxy, stored.raw))
      );
      if (!matchesPrevious && !matchesStored) {
        // A linked profile whose endpoint/auth was manually edited becomes a
        // manual proxy. This prevents the old library id from overwriting it.
        profile = this.sanitizeProfile({
          ...sanitized,
          proxyId: null,
          proxyMeta: { ...(sanitized.proxyMeta || {}), proxyId: null },
        });
      }
    }
    profile = this.resolveStoredProxyProfile(profile);
    const isNew = !previous;
    // UI may send redacted proxy (no auth) after localStorage reload. Prefer previous
    // authenticated form only when host:port match and incoming lacks credentials.
    let merged = profile;
    if (previous) {
      const nextProxy = String(profile.proxy || '');
      const prevProxy = String(previous.proxy || '');
      const nextHasAuth = proxyHasCredentials(nextProxy);
      const prevHasAuth = proxyHasCredentials(prevProxy);
      const explicitlyCleared = String(value?.proxyAuthAction ?? value?.proxy_auth_action ?? '').toLowerCase() === 'clear';
      if (!explicitlyCleared && !nextHasAuth && prevHasAuth && sameProxyEndpoint(prevProxy, nextProxy)) {
        merged = this.sanitizeProfile({ ...profile, proxy: prevProxy });
      }
      // Restore cookies/platform secrets only when UI clearly redacted ALL of them
      // (post-localStorage load) while engine still holds values — not when user
      // intentionally cleared a single field in the editor.
      const secretAction = String(value?.secretsAction ?? value?.credentialsAction ?? '').trim().toLowerCase();
      const explicitSecretUpdate = value?.__secretsExplicit === true
        || secretAction === 'replace'
        || secretAction === 'clear';
      const uiLooksRedacted = !explicitSecretUpdate
        && !String(profile.cookies || '').trim()
        && !String(profile.platform?.password || '').trim()
        && !String(profile.platform?.totpSecret || '').trim()
        && (
          String(previous.cookies || '').trim()
          || String(previous.platform?.password || '').trim()
          || String(previous.platform?.totpSecret || '').trim()
        );
      if (uiLooksRedacted) {
        merged = this.sanitizeProfile({
          ...merged,
          cookies: previous.cookies || '',
          platform: {
            ...(merged.platform || {}),
            password: previous.platform?.password || '',
            totpSecret: previous.platform?.totpSecret || '',
          },
        });
      }
      // Renderer storage intentionally omits runtime exit details. Keep the engine's
      // last successful result unless the proxy itself changed (which invalidates it).
      if (previous.proxy === merged.proxy && previous.exitIp && !profile.exitIp) {
        merged = this.sanitizeProfile({
          ...merged,
          exitIp: previous.exitIp,
          exitCountryCode: previous.exitCountryCode,
          exitTimezone: previous.exitTimezone,
          exitLatitude: previous.exitLatitude,
          exitLongitude: previous.exitLongitude,
          exitCheckedAt: previous.exitCheckedAt,
          exitLatencyMs: previous.exitLatencyMs,
          exitNetworkType: previous.exitNetworkType,
        });
      }
    }
    if (previous && previous.proxy !== merged.proxy) this.networkInfo.delete(profile.id);
    this.profiles.set(merged.id, merged);
    const hasSavedAssignment = this.assignments.has(merged.id);
    let assignmentsChanged = false;
    if (isNew || !hasSavedAssignment) {
      const assigned = this.assignments.get(merged.id) || new Set();
      const globallyEnabled = existingGloballyEnabled ?? this._computeGloballyEnabledExtensions();
      for (const extensionId of globallyEnabled) assigned.add(extensionId);
      // The bundled marker is part of the environment contract.
      for (const [extensionId, extension] of this.extensions) {
        if (extension.builtIn) assigned.add(extensionId);
      }
      this.assignments.set(merged.id, assigned);
      assignmentsChanged = true;
    }
    return { merged, isNew, assignmentsChanged };
  }

  _hasDeleteStagingDirsSync() {
    try {
      const rootPath = this.profileDataRootPath;
      if (!rootPath || !fs.existsSync(rootPath)) return false;
      return fs.readdirSync(rootPath).some((name) => name.startsWith('.ob-del-'));
    } catch (_) {
      return true;
    }
  }

  _hasProfileInStoreSync(id) {
    const key = String(id);
    if (this.usingSqlite && this.sqliteStore) {
      if (this.sqliteStore.db && typeof this.sqliteStore.db.prepare === 'function') {
        try {
          if (this.sqliteStore.db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(key)) return true;
        } catch (_) {
          return true;
        }
      }
      try {
        if (this.sqliteStore.getProfile(key)) return true;
      } catch (_) {
        return true;
      }
    }
    return false;
  }

  _canTakeSyncProfileStateLock() {
    return (this._profileStateLockDepth || 0) === 0
      && (this._profileStateLockPending || 0) === 0
      && (this._activeProfileDeleteCount || 0) === 0
      && (this._activeDeleteRecoveryCount || 0) === 0
      && !(this._deletingProfileIds && this._deletingProfileIds.size > 0)
      && !this._hasDeleteStagingDirsSync();
  }

  _takeSyncProfileStateLock() {
    let releaseFn;
    const current = new Promise((resolve) => {
      releaseFn = resolve;
    });
    this._profileStateLockTail = current;
    this._profileStateLockDepth = (this._profileStateLockDepth || 0) + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._profileStateLockDepth = Math.max(0, (this._profileStateLockDepth || 1) - 1);
      releaseFn();
    };
  }

  async _acquireProfileStateLock() {
    const prev = this._profileStateLockTail || Promise.resolve();
    let releaseFn;
    const current = new Promise((resolve) => {
      releaseFn = resolve;
    });
    this._profileStateLockTail = current;
    this._profileStateLockPending = (this._profileStateLockPending || 0) + 1;
    try {
      await prev;
    } finally {
      this._profileStateLockPending = Math.max(0, (this._profileStateLockPending || 1) - 1);
    }
    this._profileStateLockDepth = (this._profileStateLockDepth || 0) + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._profileStateLockDepth = Math.max(0, (this._profileStateLockDepth || 1) - 1);
      releaseFn();
    };
  }

  _releaseCrossProcessDeleteLockSync(lock) {
    if (!lock) return;
    if (lock.mode === 'sqlite-kernel') {
      try { lock.db?.exec('ROLLBACK;'); } catch (_) {}
      try { lock.db?.close(); } catch (_) {}
      return;
    }
    if (lock.lockFile && lock.token) {
      const activeTokens = BrowserEngine._activeCrossProcessLockTokens;
      try {
        const lstat = fs.lstatSync(lock.lockFile);
        if (!lstat.isSymbolicLink() && lstat.isFile()) {
          const existing = JSON.parse(fs.readFileSync(lock.lockFile, 'utf8'));
          if (existing && existing.pid === lock.pid && existing.token === lock.token) {
            fs.rmSync(lock.lockFile, { force: true });
          }
        }
      } catch (_) {
      } finally {
        activeTokens?.delete(lock.token);
      }
    }
  }

  _computeJsonFileHashSync(filePath) {
    const raw = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  _updateJsonRawHashSync() {
    if (this.usingSqlite || !this.stateFile) return;
    try {
      const stat = fs.lstatSync(this.stateFile);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        this._lastJsonRawHash = this._computeJsonFileHashSync(this.stateFile);
      }
    } catch (_) {}
  }

  _hasJsonStateChangedSync() {
    if (this.usingSqlite || !this.stateFile) return false;
    try {
      const stat = fs.lstatSync(this.stateFile);
      if (stat.isSymbolicLink() || !stat.isFile()) return true;
      const hash = this._computeJsonFileHashSync(this.stateFile);
      return !this._lastJsonRawHash || hash !== this._lastJsonRawHash;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return Boolean(this._lastJsonRawHash);
      }
      return true;
    }
  }

  async _reloadJsonStateInLock() {
    if (this.usingSqlite || !this.stateFile) return false;
    let stat = null;
    try {
      stat = await fsp.lstat(this.stateFile);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (this._lastJsonRawHash) {
          throw new Error('Engine JSON state file disappeared unexpectedly; failing closed');
        }
        return false;
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Engine JSON state file is invalid or a symlink');
    }
    const raw = await fsp.readFile(this.stateFile);
    const rawHash = crypto.createHash('sha256').update(raw).digest('hex');
    if (this._lastJsonRawHash && rawHash === this._lastJsonRawHash) {
      return false;
    }
    const candidate = await readEngineStateCandidate(this.stateFile);
    const saved = candidate?.saved;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error('Invalid engine JSON state payload');
    }
    const nextProfiles = new Map();
    if (Array.isArray(saved.profiles)) {
      for (const rawProfile of saved.profiles.slice(0, 50000)) {
        try {
          const profile = this.sanitizeProfile(rawProfile);
          nextProfiles.set(profile.id, profile);
        } catch (_) {}
      }
    }
    const nextAssignments = new Map();
    if (saved.assignments && typeof saved.assignments === 'object' && !Array.isArray(saved.assignments)) {
      for (const [profileId, ids] of Object.entries(saved.assignments)) {
        nextAssignments.set(profileId, new Set(Array.isArray(ids) ? ids : []));
      }
    }
    this.profiles = nextProfiles;
    this.assignments = nextAssignments;
    if (this.networkInfo) {
      for (const pid of [...this.networkInfo.keys()]) {
        if (!nextProfiles.has(pid)) this.networkInfo.delete(pid);
      }
    }
    this._lastJsonRawHash = rawHash;
    return true;
  }

  _getAuthoritativeProfileInLock(id) {
    const key = String(id);
    if (this.usingSqlite && this.sqliteStore) {
      if (!this.sqliteStore.isOpen) {
        throw new Error('SQLite store is not open');
      }
      const existsInSqlite = this._hasProfileInStoreSync(key);
      if (!existsInSqlite) {
        this.profiles.delete(key);
        this.assignments.delete(key);
        this.networkInfo?.delete(key);
        return null;
      }
      const stored = this.getProfile(key);
      if (stored) {
        this.profiles.set(key, stored);
        return stored;
      }
      return null;
    }
    const mem = this.profiles.get(key);
    return mem ? this.sanitizeProfile(mem) : null;
  }

  _tryAcquireSyncProfileAndCrossLock() {
    if (!this._canTakeSyncProfileStateLock()) return null;
    if (this._hasJsonStateChangedSync()) return null;
    let crossLock = null;
    const rootPath = this.profileDataRootPath;
    if (rootPath) {
      const rootCheck = validateDataRootIsolationSecure(rootPath);
      if (!rootCheck.ok) return null;
      const resolvedRoot = path.resolve(rootCheck.root);
      let rootStat = null;
      try {
        rootStat = fs.lstatSync(resolvedRoot);
      } catch (err) {
        if (err?.code !== 'ENOENT') return null;
        try {
          fs.mkdirSync(resolvedRoot, { recursive: true });
          rootStat = fs.lstatSync(resolvedRoot);
        } catch (_) {
          return null;
        }
      }
      if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
      const legacyLock = path.join(resolvedRoot, '.openbrowser-delete.lock');
      try {
        fs.lstatSync(legacyLock);
        return null;
      } catch (err) {
        if (err?.code !== 'ENOENT') return null;
      }
      const lockDbPath = path.join(resolvedRoot, '.openbrowser-delete.lock.db');
      for (const side of [lockDbPath, `${lockDbPath}-journal`, `${lockDbPath}-wal`, `${lockDbPath}-shm`]) {
        try {
          const st = fs.lstatSync(side);
          if (st.isSymbolicLink() || (side === lockDbPath && !st.isFile())) return null;
        } catch (err) {
          if (err?.code !== 'ENOENT') return null;
        }
      }
      if (!ProfileStoreSqlite.isSupported()) return null;
      try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(lockDbPath);
        try {
          db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
          crossLock = { mode: 'sqlite-kernel', db, lockDbPath };
        } catch (_) {
          try { db.close(); } catch (__) {}
          return null;
        }
      } catch (_) {
        return null;
      }
    }
    const releaseState = this._takeSyncProfileStateLock();
    return {
      crossLock,
      releaseSync: () => {
        try {
          this._releaseCrossProcessDeleteLockSync(crossLock);
        } finally {
          releaseState();
        }
      },
    };
  }

  async _acquireCrossProcessDeleteLock(dataRoot, options = {}) {
    if (!dataRoot) return null;
    const rootCheck = validateDataRootIsolationSecure(dataRoot);
    if (!rootCheck.ok) {
      throw new Error('Isolation error: ' + rootCheck.message);
    }
    const resolvedRoot = path.resolve(rootCheck.root);
    const createDir = Boolean(options.createDir);
    if (createDir) {
      await fsp.mkdir(resolvedRoot, { recursive: true });
    } else {
      const rootStat = await fsp.lstat(resolvedRoot).catch((err) => (err?.code === 'ENOENT' ? null : err));
      if (!rootStat) return null;
      if (rootStat instanceof Error) throw rootStat;
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error('Isolation error: environment data directory is invalid');
      }
    }

    const timeoutMs = Math.max(500, Number(options.timeoutMs) || 15000);
    const deadline = Date.now() + timeoutMs;
    const legacyLockFile = path.join(resolvedRoot, '.openbrowser-delete.lock');
    const activeTokens = BrowserEngine._activeCrossProcessLockTokens
      || (BrowserEngine._activeCrossProcessLockTokens = new Set());

    // Helper: inspect .openbrowser-delete.lock conservatively (NEVER rm dead/corrupt/unknown locks!)
    const checkLegacyFileLock = async () => {
      for (;;) {
        const stat = await fsp.lstat(legacyLockFile).catch((err) => (err?.code === 'ENOENT' ? null : err));
        if (stat instanceof Error) throw stat;
        if (!stat) return 'clear';
        if (stat.isSymbolicLink() || !stat.isFile()) {
          const err = new Error('Cross-process delete lock is invalid or a symlink; refusing operation');
          err.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
          throw err;
        }

        let rawText = '';
        let existing = null;
        let parseFailed = false;
        try {
          rawText = await fsp.readFile(legacyLockFile, 'utf8');
          existing = JSON.parse(rawText);
        } catch (_) {
          parseFailed = true;
        }

        if (parseFailed) {
          // Only allow a brief grace if file is strictly empty and freshly created (<500ms);
          // corrupt non-empty or aged unreadable lock files fail closed immediately and are preserved.
          if (!rawText.trim() && Math.abs(Date.now() - stat.mtimeMs) < 500 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            continue;
          }
          const err = new Error('Cross-process delete lock is corrupted or unreadable; preserving file and refusing operation');
          err.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
          throw err;
        }

        const ownerPid = Number(existing?.pid);
        const ownerToken = typeof existing?.token === 'string' ? existing.token : '';
        const pidValid = Number.isSafeInteger(ownerPid) && ownerPid > 0;
        if (!pidValid || !existing || typeof existing !== 'object' || Array.isArray(existing)) {
          const err = new Error('Cross-process delete lock has unknown schema; preserving file and refusing operation');
          err.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
          throw err;
        }

        if (ownerPid !== process.pid && isPidAlive(ownerPid)) {
          if (Date.now() >= deadline) {
            const err = new Error('Timed out waiting for cross-process profile delete/recovery lock');
            err.code = 'CROSS_PROCESS_LOCK_TIMEOUT';
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
          continue;
        }

        if (ownerPid === process.pid && activeTokens.has(ownerToken)) {
          if (Date.now() >= deadline) {
            const err = new Error('Timed out waiting for cross-process profile delete/recovery lock');
            err.code = 'CROSS_PROCESS_LOCK_TIMEOUT';
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
          continue;
        }

        // Dead external PID or foreign same-PID token: cannot safely unlink without TOCTOU -> fail closed & preserve!
        const err = new Error(`Stale cross-process delete lock (pid ${ownerPid}) cannot be safely reclaimed; preserving file and refusing operation`);
        err.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
        throw err;
      }
    };

    await checkLegacyFileLock();

    if (ProfileStoreSqlite.isSupported()) {
      const { DatabaseSync } = require('node:sqlite');
      const lockDbPath = path.join(resolvedRoot, '.openbrowser-delete.lock.db');

      for (;;) {
        await checkLegacyFileLock();
        for (const side of [lockDbPath, `${lockDbPath}-journal`, `${lockDbPath}-wal`, `${lockDbPath}-shm`]) {
          const st = await fsp.lstat(side).catch((err) => (err?.code === 'ENOENT' ? null : err));
          if (st instanceof Error) throw st;
          if (st && (st.isSymbolicLink() || (side === lockDbPath && !st.isFile()))) {
            const err = new Error('Isolation error: cross-process lock database path is unsafe');
            err.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
            throw err;
          }
        }

        let db = null;
        try {
          db = new DatabaseSync(lockDbPath);
          db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
          return { mode: 'sqlite-kernel', db, lockDbPath };
        } catch (err) {
          if (db) {
            try { db.close(); } catch (_) {}
            db = null;
          }
          const isBusy = err?.errcode === 5 || /database is locked|SQLITE_BUSY/i.test(String(err?.message || ''));
          if (!isBusy) {
            const failErr = new Error(`Cross-process delete lock database error: ${err?.message || err}`);
            failErr.code = 'CROSS_PROCESS_LOCK_UNRECOVERABLE';
            failErr.cause = err;
            throw failErr;
          }
          if (Date.now() >= deadline) {
            const timeoutErr = new Error('Timed out waiting for cross-process profile delete/recovery lock');
            timeoutErr.code = 'CROSS_PROCESS_LOCK_TIMEOUT';
            throw timeoutErr;
          }
          await new Promise((resolve) => setTimeout(resolve, 35));
        }
      }
    }

    // Fallback when node:sqlite is unavailable: atomic complete lockfile creation via link(), NO TOCTOU rm on dead/corrupt locks
    const token = crypto.randomBytes(16).toString('hex');
    const tmpLock = `${legacyLockFile}.tmp-${process.pid}-${token}`;
    for (;;) {
      await checkLegacyFileLock();
      let handle = null;
      let linked = false;
      try {
        handle = await fsp.open(tmpLock, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          token,
          dataRoot: resolvedRoot,
          createdAt: new Date().toISOString(),
        }), 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        try {
          await fsp.link(tmpLock, legacyLockFile);
          linked = true;
        } catch (linkErr) {
          if (linkErr?.code === 'EEXIST') throw linkErr;
          if (['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(linkErr?.code)) {
            await fsp.rm(tmpLock, { force: true }).catch(() => {});
            handle = await fsp.open(legacyLockFile, 'wx', 0o600);
            await handle.writeFile(JSON.stringify({
              pid: process.pid,
              token,
              dataRoot: resolvedRoot,
              createdAt: new Date().toISOString(),
            }), 'utf8');
            await handle.sync();
            await handle.close();
            handle = null;
            linked = true;
          } else {
            throw linkErr;
          }
        }
        if (linked) {
          await fsp.rm(tmpLock, { force: true }).catch(() => {});
          activeTokens.add(token);
          return { mode: 'file', lockFile: legacyLockFile, pid: process.pid, token };
        }
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        await fsp.rm(tmpLock, { force: true }).catch(() => {});
        if (error?.code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) {
          const timeoutErr = new Error('Timed out waiting for cross-process profile delete/recovery lock');
          timeoutErr.code = 'CROSS_PROCESS_LOCK_TIMEOUT';
          throw timeoutErr;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }

  async _releaseCrossProcessDeleteLock(lock) {
    if (!lock) return;
    if (lock.mode === 'sqlite-kernel') {
      try { lock.db?.exec('ROLLBACK;'); } catch (_) {}
      try { lock.db?.close(); } catch (_) {}
      return;
    }
    if (!lock.lockFile || !lock.token) return;
    const activeTokens = BrowserEngine._activeCrossProcessLockTokens;
    try {
      const lstat = await fsp.lstat(lock.lockFile);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      const existing = JSON.parse(await fsp.readFile(lock.lockFile, 'utf8'));
      if (existing && existing.pid === lock.pid && existing.token === lock.token) {
        await fsp.rm(lock.lockFile, { force: true }).catch(() => {});
      }
    } catch (_) {
    } finally {
      activeTokens?.delete(lock.token);
    }
  }

  async _readCommittedDeleteBatches() {
    const batches = {};
    if (this.usingSqlite && this.sqliteStore && this.sqliteStore.isOpen) {
      try {
        const meta = this.sqliteStore.getAllMeta();
        if (meta?.ob_committed_delete_batches && typeof meta.ob_committed_delete_batches === 'object' && !Array.isArray(meta.ob_committed_delete_batches)) {
          Object.assign(batches, meta.ob_committed_delete_batches);
        }
      } catch (_) {}
    } else if (!this.usingSqlite && this.stateFile) {
      const sidecar = `${this.stateFile}.committed-deletes.json`;
      try {
        const parsed = JSON.parse(await fsp.readFile(sidecar, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(batches, parsed);
        }
      } catch (_) {}
    }
    return batches;
  }

  async _markCommittedDeleteBatch(batchName, ids, committedAt) {
    if (!batchName) return;
    if (this.usingSqlite && this.sqliteStore && this.sqliteStore.isOpen) {
      try {
        const current = await this._readCommittedDeleteBatches();
        current[batchName] = { ids: Array.isArray(ids) ? ids : [], committedAt };
        this.sqliteStore.setMeta('ob_committed_delete_batches', current);
      } catch (_) {}
    } else if (!this.usingSqlite && this.stateFile) {
      const sidecar = `${this.stateFile}.committed-deletes.json`;
      try {
        const current = await this._readCommittedDeleteBatches();
        current[batchName] = { ids: Array.isArray(ids) ? ids : [], committedAt };
        await writeRawAtomically(sidecar, JSON.stringify(current));
      } catch (_) {}
    }
  }

  async _clearCommittedDeleteBatch(batchName) {
    if (!batchName) return;
    if (this.usingSqlite && this.sqliteStore && this.sqliteStore.isOpen) {
      try {
        const current = await this._readCommittedDeleteBatches();
        if (Object.prototype.hasOwnProperty.call(current, batchName)) {
          delete current[batchName];
          this.sqliteStore.setMeta('ob_committed_delete_batches', current);
        }
      } catch (_) {}
    } else if (!this.usingSqlite && this.stateFile) {
      const sidecar = `${this.stateFile}.committed-deletes.json`;
      try {
        const current = await this._readCommittedDeleteBatches();
        if (Object.prototype.hasOwnProperty.call(current, batchName)) {
          delete current[batchName];
          if (Object.keys(current).length === 0) {
            await fsp.rm(sidecar, { force: true }).catch(() => {});
          } else {
            await writeRawAtomically(sidecar, JSON.stringify(current));
          }
        }
      } catch (_) {}
    }
  }

  _assertIncomingIdsSafeWithRecovery(incomingIds, recovery, existedBeforeSet) {
    const unresolved = recovery?.unresolvedProfileIds;
    if (!unresolved || unresolved.size === 0) return;
    for (const id of incomingIds) {
      if (!unresolved.has(id)) continue;
      const existedBefore = existedBeforeSet ? existedBeforeSet.has(id) : false;
      const liveExists = (() => {
        try {
          const stat = fs.lstatSync(this.profileRoot(id));
          return !stat.isSymbolicLink() && stat.isDirectory();
        } catch (_) {
          return false;
        }
      })();
      if (!existedBefore || !liveExists) {
        const err = new Error(`Profile ${id} has unresolved delete staging data and cannot be saved`);
        err.code = 'PROFILE_STAGING_UNRESOLVED';
        throw err;
      }
    }
  }

  async syncProfiles(values) {
    if (!Array.isArray(values) || values.length > 100000) throw new Error('Invalid profile list');
    const executeSync = async (recovery = null, reloadJson = false) => {
      if (reloadJson && !this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }
      const profilesBefore = new Map(this.profiles);
      const assignmentsBefore = new Map([...this.assignments].map(([id, assigned]) => [id, new Set(assigned)]));
      const networkBefore = new Map(this.networkInfo);
      try {
        if (recovery) {
          const candidateIds = [];
          const existedBefore = new Set();
          for (const value of values) {
            const sanitized = this.sanitizeProfile(value);
            candidateIds.push(sanitized.id);
            if (profilesBefore.has(sanitized.id) || this._hasProfileInStoreSync(sanitized.id)) {
              existedBefore.add(sanitized.id);
            }
          }
          this._assertIncomingIdsSafeWithRecovery(candidateIds, recovery, existedBefore);
        }
        const globallyEnabled = this._computeGloballyEnabledExtensions();
        const incomingIds = new Set();
        const changedAssignments = new Set();
        for (const value of values) {
          const { merged, assignmentsChanged } = this._processProfileIncoming(value, globallyEnabled);
          incomingIds.add(merged.id);
          if (assignmentsChanged) changedAssignments.add(merged.id);
        }
        // Do not drop unknown engine profiles here — deleteProfiles is the explicit path.
        if (this.usingSqlite && this.sqliteStore) {
          const incomingList = [...incomingIds].map((id) => this.profiles.get(id)).filter(Boolean);
          const assignments = [...changedAssignments].map((id) => [id, this.assignments.get(id) || []]);
          this.sqliteStore.saveProfiles(incomingList, assignments);
        } else {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        this.profiles = profilesBefore;
        this.assignments = assignmentsBefore;
        this.networkInfo = networkBefore;
        throw error;
      }
      return this.status();
    };

    const syncLock = this._tryAcquireSyncProfileAndCrossLock();
    if (syncLock) {
      try {
        return await executeSync(null, false);
      } finally {
        syncLock.releaseSync();
      }
    }

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      const recovery = await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      return await executeSync(recovery, true);
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async saveProfile(value) {
    if (!value || typeof value !== 'object') throw new Error('Invalid profile data');
    const executeSave = async (recovery = null, reloadJson = false) => {
      if (reloadJson && !this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }
      const profilesBefore = new Map(this.profiles);
      const assignmentsBefore = new Map([...this.assignments].map(([id, assigned]) => [id, new Set(assigned)]));
      const networkBefore = new Map(this.networkInfo);
      let merged;
      try {
        if (recovery) {
          const sanitized = this.sanitizeProfile(value);
          const existedBefore = new Set();
          if (profilesBefore.has(sanitized.id) || this._hasProfileInStoreSync(sanitized.id)) {
            existedBefore.add(sanitized.id);
          }
          this._assertIncomingIdsSafeWithRecovery([sanitized.id], recovery, existedBefore);
        }
        const result = this._processProfileIncoming(value);
        merged = result.merged;
        if (this.usingSqlite && this.sqliteStore) {
          const assignments = result.assignmentsChanged
            ? [[merged.id, this.assignments.get(merged.id) || []]]
            : null;
          this.sqliteStore.saveProfiles([merged], assignments);
        } else {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        this.profiles = profilesBefore;
        this.assignments = assignmentsBefore;
        this.networkInfo = networkBefore;
        throw error;
      }
      this.emit({ type: 'status', id: merged.id, running: this.running.has(merged.id), profile: merged });
      return { success: true, profile: merged };
    };

    const syncLock = this._tryAcquireSyncProfileAndCrossLock();
    if (syncLock) {
      try {
        return await executeSave(null, false);
      } finally {
        syncLock.releaseSync();
      }
    }

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      const recovery = await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      return await executeSave(recovery, true);
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async batchPatchProfiles(payload = {}) {
    const rawIds = payload.ids || payload.profileIds || [];
    if (!Array.isArray(rawIds) || rawIds.length > 50000) throw new Error('Invalid profile selection');
    const safeIds = [...new Set(rawIds.map(assertProfileId))];
    if (!safeIds.length) return { success: true, count: 0, ids: [] };

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this._hasDeleteStagingDirsSync()) {
        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      }
      if (!this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }
      const updatedList = [];
      const previousById = new Map();
      const nowIso = new Date().toISOString();

      for (const id of safeIds) {
        const existing = this._getAuthoritativeProfileInLock(id);
        if (!existing) continue;

        previousById.set(id, {
          hadProfile: this.profiles.has(id),
          prevProfile: this.profiles.get(id),
          hadNetwork: this.networkInfo.has(id),
          prevNetwork: this.networkInfo.get(id),
        });

        let profile = { ...existing };

        if (payload.patch && typeof payload.patch === 'object') {
          profile = { ...profile, ...payload.patch };
        }

        if (payload.templateId !== undefined) {
          profile.templateId = payload.templateId || null;
        }

        if (payload.startUrl !== undefined) {
          const urlStr = String(payload.startUrl || '').trim();
          profile.startUrl = urlStr;
          profile.platform = { ...(profile.platform || {}), startUrl: urlStr };
        } else if (payload.clearStartUrl) {
          profile.startUrl = '';
          if (profile.platform) {
            profile.platform = { ...profile.platform, startUrl: '' };
          }
        }

        if (payload.os !== undefined && payload.os) {
          profile.os = payload.os;
        }

        if (payload.width !== undefined || payload.height !== undefined) {
          const currentViewport = profile.viewport || {};
          profile.viewport = {
            ...currentViewport,
            width: Number.isInteger(payload.width) ? payload.width : (currentViewport.width || 1280),
            height: Number.isInteger(payload.height) ? payload.height : (currentViewport.height || 800),
          };
        }

        if (payload.preferenceModes && typeof payload.preferenceModes === 'object') {
          profile.preferenceModes = {
            ...(profile.preferenceModes || {}),
            ...payload.preferenceModes,
          };
        }

        if (payload.groupId !== undefined) {
          profile.groupId = payload.groupId || null;
        }

        const hasProxyProp = payload.proxy !== undefined || payload.networkMode !== undefined || payload.proxyId !== undefined;
        if (hasProxyProp) {
          if (payload.networkMode !== undefined) {
            profile.networkMode = payload.networkMode;
          }
          if (payload.proxy !== undefined) {
            const newProxy = String(payload.proxy || '').trim();
            if (newProxy !== String(existing.proxy || '').trim()) {
              this.networkInfo.delete(id);
              profile.exitIp = null;
              profile.exitCountryCode = null;
              profile.exitTimezone = null;
              profile.exitLatitude = null;
              profile.exitLongitude = null;
              profile.exitCheckedAt = null;
              profile.exitLatencyMs = null;
              profile.exitNetworkType = null;
            }
            profile.proxy = newProxy;
          }
          if (payload.proxyId !== undefined) {
            profile.proxyId = payload.proxyId || null;
            profile.proxyMeta = { ...(profile.proxyMeta || {}), proxyId: payload.proxyId || null };
          }
          profile = this.resolveStoredProxyProfile(profile);
        }

        profile.updatedAt = nowIso;
        const sanitized = this.sanitizeProfile(profile);
        this.profiles.set(id, sanitized);
        updatedList.push(sanitized);
      }

      try {
        if (this.usingSqlite && this.sqliteStore && updatedList.length) {
          this.sqliteStore.saveProfiles(updatedList);
        } else if (updatedList.length) {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        for (const [id, snap] of previousById.entries()) {
          if (snap.hadProfile) this.profiles.set(id, snap.prevProfile);
          else this.profiles.delete(id);
          if (snap.hadNetwork) this.networkInfo.set(id, snap.prevNetwork);
          else this.networkInfo.delete(id);
        }
        throw error;
      }

      this.emit({ type: 'profiles', action: 'batch-patch', ids: updatedList.map((p) => p.id) });
      return { success: true, count: updatedList.length, ids: updatedList.map((p) => p.id) };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async cloneProfiles(payload = {}) {
    const rawIds = payload.ids || payload.profileIds || [];
    if (!Array.isArray(rawIds) || rawIds.length > 50000) throw new Error('Invalid profile selection');
    const safeIds = [...new Set(rawIds.map(assertProfileId))];
    if (!safeIds.length) return { success: true, count: 0, profiles: [] };

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this._hasDeleteStagingDirsSync()) {
        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      }
      if (!this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }
      let nextNumber = this.getNextProfileNumber();
      const clonedList = [];
      const nowIso = new Date().toISOString();

      for (const sourceId of safeIds) {
        const source = this._getAuthoritativeProfileInLock(sourceId);
        if (!source) continue;

        const newId = crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2, 9));
        const profileNumber = nextNumber++;

        const cloned = this.sanitizeProfile({
          ...source,
          id: newId,
          number: profileNumber,
          name: `${source.name || source.id} (Copy)`,
          cookies: '',
          platform: {
            ...(source.platform || {}),
            username: '',
            password: '',
            totpSecret: '',
          },
          exitIp: null,
          exitCountryCode: null,
          exitTimezone: null,
          exitLatitude: null,
          exitLongitude: null,
          exitCheckedAt: null,
          exitLatencyMs: null,
          exitNetworkType: null,
          trashed: false,
          trashedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        if (source.fingerprint && !cloned.fingerprint) {
          cloned.fingerprint = source.fingerprint;
        }

        this.profiles.set(newId, cloned);

        const sourceAssignments = this.assignments.get(sourceId);
        if (sourceAssignments) {
          this.assignments.set(newId, new Set(sourceAssignments));
        }

        clonedList.push(cloned);
      }

      try {
        if (this.usingSqlite && this.sqliteStore && clonedList.length) {
          const assignments = clonedList.map((p) => [p.id, this.assignments.get(p.id) || []]);
          this.sqliteStore.saveProfiles(clonedList, assignments);
        } else if (clonedList.length) {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        for (const profile of clonedList) {
          this.profiles.delete(profile.id);
          this.assignments.delete(profile.id);
        }
        throw error;
      }

      this.emit({ type: 'profiles', action: 'clone', ids: clonedList.map((p) => p.id) });
      return { success: true, count: clonedList.length, profiles: clonedList };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async renumberProfiles() {
    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this._hasDeleteStagingDirsSync()) {
        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      }
      if (!this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }
      let allProfiles = [];
      if (this.usingSqlite && this.sqliteStore) {
        allProfiles = this.sqliteStore.getAllProfiles();
      } else {
        allProfiles = [...this.profiles.values()];
      }

      allProfiles.sort((a, b) => {
        const numA = a.number != null ? Number(a.number) : Infinity;
        const numB = b.number != null ? Number(b.number) : Infinity;
        if (numA !== numB) return numA - numB;
        return String(a.id).localeCompare(String(b.id));
      });

      const previousById = new Map();
      const nowIso = new Date().toISOString();
      const updated = [];
      for (let i = 0; i < allProfiles.length; i += 1) {
        const p = { ...allProfiles[i] };
        previousById.set(p.id, {
          hadProfile: this.profiles.has(p.id),
          prevProfile: this.profiles.get(p.id),
        });
        const newNum = i + 1;
        p.number = newNum;
        p.name = String(newNum);
        p.updatedAt = nowIso;
        const sanitized = this.sanitizeProfile(p);
        this.profiles.set(sanitized.id, sanitized);
        updated.push(sanitized);
      }

      try {
        if (this.usingSqlite && this.sqliteStore && updated.length) {
          this.sqliteStore.saveProfiles(updated);
        } else if (updated.length) {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        for (const [id, snap] of previousById.entries()) {
          if (snap.hadProfile) this.profiles.set(id, snap.prevProfile);
          else this.profiles.delete(id);
        }
        throw error;
      }

      this.emit({ type: 'profiles', action: 'renumber', count: updated.length });
      return { success: true, count: updated.length };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  getProfileDataRoot() { return this.profileDataRootPath; }

  /**
   * Cross-platform preflight against the current data root + real profile ids.
   * Pure/cheap: surfaces Windows MAX_PATH risk, missing env, Linux sandbox, etc.
   */
  platformPreflightReport() {
    const ids = [...this.profiles.keys()];
    const maxProfileIdLen = ids.reduce((m, id) => Math.max(m, String(id).length), 0) || undefined;
    // The integrated anti-detect kernel (openbrowser-148) is x64-only by design — see
    // isOpenBrowser148SupportedHost / the macos-x64 bundle layout. Pass that fact through so
    // the arm64 advisories (mac-arm-rosetta / win-arm-kernel) can fire on Apple Silicon and
    // Windows-on-ARM; without it those branches were unreachable. The arch === 'arm64' guard
    // inside platformPreflight keeps x64 hosts silent.
    return platformPreflight({
      profileDataRoot: this.profileDataRootPath,
      maxProfileIdLen,
      kernelRequiresX64: true,
    });
  }

  setProfileDataRoot(value) {
    const raw = String(value || '').trim();
    if (!raw) throw new Error('Environment data directory is required');
    if (this.running.size || this.starting.size || this.stopping.size) {
      throw new Error('Stop all browser environments before changing the data directory');
    }
    if ((this._activeProfileDeleteCount || 0) > 0
      || (this._activeDeleteRecoveryCount || 0) > 0
      || (this._profileStateLockDepth || 0) > 0
      || (this._profileStateLockPending || 0) > 0
      || (this._deletingProfileIds && this._deletingProfileIds.size > 0)) {
      throw new Error('Wait for profile deletion, recovery, or save operations to finish before changing the data directory');
    }
    const check = validateDataRootIsolationSecure(raw);
    if (!check.ok) throw new Error(check.message);
    this.profileDataRootPath = check.root;
    return this.profileDataRootPath;
  }

  profileRoot(id) { return path.join(this.profileDataRootPath, assertProfileId(id)); }

  browserSelection() {
    const list = this.candidates();
    const independent = list.find((item) => item.independent);
    if (this.allowSystemBrowserFallback && this.systemBrowserPath) {
      const manual = list.find((item) => !item.independent && item.path === this.systemBrowserPath);
      if (manual) return { mode: 'system-manual', browser: manual };
    }
    if (this.preferIndependentKernel) {
      if (independent) return { mode: 'independent', browser: independent };
      return { mode: 'blocked', browser: null, message: '未找到内置独立浏览器内核。请确认安装包包含 kernels/，或在「本地设置」选择自定义内核。' };
    }
    const browser = independent || list[0];
    if (!browser) return { mode: 'blocked', browser: null, message: '未找到可用浏览器内核' };
    if (!browser.independent && (!this.allowSystemBrowserFallback || browser.path !== this.systemBrowserPath)) {
      return { mode: 'blocked', browser: null, message: '未找到内置独立浏览器内核。请确认安装包包含 kernels/，或在「本地设置」选择自定义内核。' };
    }
    return { mode: browser.independent ? 'independent' : 'system-manual', browser };
  }

  chooseBrowser() {
    const selection = this.browserSelection();
    if (selection.browser) {
      if (isSystemBrowserExecutable(selection.browser.path) && !this.allowSystemBrowserFallback) {
        throw new Error('已阻止使用本机浏览器。请安装或选择独立 Chromium 内核。');
      }
      if (selection.mode === 'system-manual') {
        this.emit({ type: 'kernel-fallback', message: '用户已手动选择本机浏览器回退。', browser: selection.browser.path });
      }
      return selection.browser;
    }
    throw new Error(selection.message);
  }

  proxyConfig(value) { return parseProxy(value); }

  /**
   * Live window usage for the proxy-library record a profile is bound to (issue #25).
   *
   * A commercial SOCKS5 endpoint usually admits a fixed number of concurrent tunnels, so the same
   * node can serve the first handful of windows and then reject every later one. Counting the
   * running windows per proxy is also what the proxy library panel shows, so both the display and
   * the cap read the same source.
   *
   * Windows that are still coming up count too. A start inserts itself into `this.starting` long
   * before the child process exists, so a check that only looked at `this.running` would let a
   * batch start every window of a capped proxy: each call would observe the cap as unused because
   * none of the siblings had finished booting yet. Counting in-flight starts is what makes the
   * cap hold for the "select N environments -> start" flow, which is exactly when the upstream
   * tunnel budget is spent fastest.
   */
  proxyConcurrencyUsage(profile) {
    const association = profileProxyAssociation(profile);
    const proxyId = normalizedProxyAssociationId(association.value);
    if (!proxyId || !this.proxyStore) return null;
    let item = null;
    try { item = this.proxyStore.get?.(proxyId) || null; } catch (_) { return null; }
    if (!item) return null;
    const raw = String(item.raw || '').trim();
    const running = [];
    const seen = new Set([String(profile.id)]);
    const consider = (candidate, fallbackId) => {
      if (!candidate) return;
      const candidateId = String(candidate.id || fallbackId || '');
      if (!candidateId || seen.has(candidateId)) return;
      const candidateAssociation = profileProxyAssociation(candidate);
      const sameProxy = normalizedProxyAssociationId(candidateAssociation.value) === proxyId
        || (raw && String(candidate.proxy || '').trim() === raw);
      if (!sameProxy) return;
      seen.add(candidateId);
      running.push({ id: candidate.id || fallbackId, label: candidate.name || candidate.title || fallbackId });
    };
    for (const [runningId, runningItem] of this.running) {
      // Only a finished cleanup frees the slot: a stopping window still holds its upstream tunnel.
      if (runningItem?.cleanedUp) continue;
      consider(runningItem?.profile, runningId);
    }
    for (const startingId of this.starting.keys()) {
      consider(this.profiles.get(startingId), startingId);
    }
    return {
      item,
      limit: Number.isInteger(item.maxConcurrency) ? item.maxConcurrency : 0,
      running,
    };
  }

  /**
   * Per-proxy window cap (issue #25). Enforced before any data directory, profile lock, proxy
   * bridge or child process exists, so a blocked start leaves nothing behind to clean up.
   */
  assertProxyConcurrencyAvailable(profile) {
    const usage = this.proxyConcurrencyUsage(profile);
    if (!usage || !usage.limit) return;
    if (usage.running.length < usage.limit) return;
    const name = usage.item.name || `${usage.item.host}:${usage.item.port}`;
    const holders = usage.running.slice(0, 3).map((entry) => entry.label).join('、');
    const error = new Error(`代理「${name}」已达并发窗口上限（${usage.running.length}/${usage.limit}）。占用窗口：${holders}${usage.running.length > 3 ? ' 等' : ''}。请先关闭其中一个窗口，或调高该代理的并发上限。`);
    error.code = 'ERR_PROXY_MAX_CONCURRENCY';
    this.emit({ type: 'proxy-error', id: profile.id, code: 'proxy-max-concurrency', message: error.message, policy: 'block' });
    throw error;
  }

  async resetZoom(root) {
    const file = path.join(root, 'Default', 'Preferences');
    try { const prefs = JSON.parse(await fsp.readFile(file, 'utf8')); if (prefs.partition) prefs.partition.per_host_zoom_levels = {}; if (prefs.browser && 'default_zoom_level' in prefs.browser) prefs.browser.default_zoom_level = 0; await fsp.writeFile(file, JSON.stringify(prefs), 'utf8'); } catch (_) {}
  }

  async resetTabs(root) {
    const profile = path.join(root, 'Default');
    for (const name of ['Sessions', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']) {
      const target = await assertSafeProfileChild(root, path.join(profile, name));
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    }
  }

  async clearProfileCache(root) {
    const base = path.join(root, 'Default');
    for (const name of ['Cache', 'Code Cache', 'GPUCache', path.join('Service Worker', 'CacheStorage')]) {
      const target = await assertSafeProfileChild(root, path.join(base, name));
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Clear cache + cookies on disk for a stopped profile. */
  async clearProfileCacheAndCookies(profileId) {
    const id = assertProfileId(profileId);
    if (this.running.has(id) || this.starting.has(id) || this.stopping.has(id)) throw new Error('请先关闭窗口再清除缓存及 Cookie');
    const root = this.profileRoot(id);
    await this.clearProfileCache(root);
    const base = path.join(root, 'Default');
    for (const name of [
      path.join('Network', 'Cookies'),
      path.join('Network', 'Cookies-journal'),
      'Cookies',
      'Cookies-journal',
    ]) {
      const target = await assertSafeProfileChild(root, path.join(base, name));
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    }
    const profile = this.profiles.get(id);
    if (profile) {
      profile.cookies = '';
      profile.updatedAt = new Date().toISOString();
      this.profiles.set(id, profile);
      await this.persist().catch(() => {});
    }
    return { success: true, id };
  }

  async enforceDataRetention(root, profile) {
    const base = path.join(root, 'Default'); const targets = [];
    const add = (...names) => targets.push(...names.map((name) => path.join(base, name)));
    if (!profile.advanced.saveCookies) add(path.join('Network', 'Cookies'), path.join('Network', 'Cookies-journal'), 'Cookies', 'Cookies-journal');
    if (!profile.advanced.savePasswords) add('Login Data', 'Login Data-journal', 'Login Data For Account', 'Login Data For Account-journal');
    if (!profile.advanced.saveBookmarks) add('Bookmarks', 'Bookmarks.bak');
    if (!profile.advanced.saveLocalStorage) add('Local Storage');
    if (!profile.advanced.saveIndexedDB) add('IndexedDB');
    if (!profile.advanced.saveHistory) add('History', 'History-journal', 'Visited Links', 'Top Sites', 'Top Sites-journal');
    for (const target of targets) await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
  }

  async applyProfilePreferences(root, profile) {
    const defaultRoot = path.join(root, 'Default'); const file = path.join(defaultRoot, 'Preferences'); await fsp.mkdir(defaultRoot, { recursive: true });
    let prefs = {}; try { prefs = JSON.parse(await fsp.readFile(file, 'utf8')); } catch (_) {}
    prefs.profile ||= {}; prefs.profile.default_content_setting_values ||= {};
    prefs.profile.exit_type = 'Normal'; prefs.profile.exited_cleanly = true;
    prefs.devtools ||= {};
    prefs.devtools.preferences ||= {};
    prefs.policy ||= {};
    prefs.policy.developer_tools_availability = 1;
    prefs.DeveloperToolsAvailability = 1;
    const content = prefs.profile.default_content_setting_values;
    content.fullscreen = 1;
    content.automatic_fullscreen = 1;
    content.window_placement = 1;
    content.window_management = 1;
    prefs.fullscreen ||= {};
    prefs.fullscreen.allowed = true;
    prefs.profile.content_settings ||= {};
    prefs.profile.content_settings.exceptions ||= {};
    const exceptions = prefs.profile.content_settings.exceptions;
    for (const key of ['fullscreen', 'automatic_fullscreen', 'window_placement', 'window_management']) {
      exceptions[key] ||= {};
      exceptions[key]['*,*'] = { setting: 1 };
      exceptions[key]['[*.]*,*'] = { setting: 1 };
    }
    if (profile.advanced.blockImages) content.images = 2; else delete content.images;
    if (profile.advanced.blockSound) content.sound = 2; else delete content.sound;
    if (profile.advanced.blockNotifications) content.notifications = 2; else delete content.notifications;
    // 「完全禁用弹窗拦截」= 允许弹窗 (ALLOW=1)，不是屏蔽弹窗 (BLOCK=2)
    if (profile.advanced.blockPopups) content.popups = 1; else delete content.popups;
    if (profile.privacy.media === 'blocked') { content.media_stream_mic = 2; content.media_stream_camera = 2; } else { delete content.media_stream_mic; delete content.media_stream_camera; }
    if (profile.privacy.geoMode === 'disabled') content.geolocation = 2;
    else if (profile.privacy.geoMode === 'prompt') content.geolocation = 3;
    else delete content.geolocation;
    const allowPasswords = Boolean(profile.advanced.savePasswords) && !profile.advanced.blockPasswordPrompt;
    prefs.credentials_enable_service = allowPasswords;
    prefs.profile.password_manager_enabled = allowPasswords;
    prefs.signin ||= {}; prefs.signin.allowed = Boolean(profile.advanced.allowSignin);
    applyLanguagePreferences(prefs, profile);
    prefs.webkit ||= {}; prefs.webkit.webprefs ||= {};
    if (profile.privacy.fontMode === 'custom') prefs.webkit.webprefs.default_font_size = profile.privacy.fontSize;
    else delete prefs.webkit.webprefs.default_font_size;
    prefs.bookmark_bar ||= {};
    prefs.bookmark_bar.show_on_all_tabs = Boolean(profile.advanced.showBookmarkBar);
    if (profile.advanced.blockRestoreDialog) {
      prefs.session ||= {};
      prefs.session.restore_on_startup = profile.advanced.tabMode === 'restore' || profile.advanced.restoreSession ? 1 : 5;
    }
    await writeRawAtomically(file, JSON.stringify(prefs), 0o600);
    try {
      const persisted = JSON.parse(await fsp.readFile(file, 'utf8'));
      const issues = verifyLanguagePreferences(persisted, profile);
      if (issues.length && typeof this.emit === 'function') {
        this.emit({ type: 'profile-file-sync-error', id: profile.id, key: 'language', issues });
      }
      return { issues };
    } catch (error) {
      if (typeof this.emit === 'function') {
        this.emit({ type: 'profile-file-sync-error', id: profile.id, key: 'language', message: error.message });
      }
      return { issues: [{ key: 'profile.preferences', expected: 'readable', actual: error.message }] };
    }
  }

  /**
   * Pre-spawn profile file prep, parallelized. resetZoom + applyProfilePreferences both
   * read-modify-write Default/Preferences, so they MUST stay serialized relative to each
   * other (else the later write clobbers the earlier one — lost update). Everything else
   * only rm's disjoint paths (Sessions / cache dirs / retained data files) and can overlap,
   * shortening the launch critical path (scales with disk latency and profile size).
   */
  async prepareProfileFilesForStart(root, profile, restoreSession) {
    await removeSingletonFiles(root, { attempts: 6, delayMs: 40 });
    const lockF = path.join(root, '.openbrowser-instance.lock');
    if (fs.existsSync(lockF)) {
      try {
        const content = JSON.parse(await fsp.readFile(lockF, 'utf8'));
        const stat = await fsp.stat(lockF).catch(() => null);
        const uptimeMs = os.uptime() * 1000;
        const systemBootTimeMs = Date.now() - uptimeMs;
        const lockTimeMs = Date.parse(content?.createdAt || '') || stat?.mtimeMs || 0;
        const isFromPriorBoot = lockTimeMs > 0 && lockTimeMs < (systemBootTimeMs - 5000);
        if (isFromPriorBoot || !content?.pid || !isPidAlive(content.pid)) {
          await fsp.rm(lockF, { force: true }).catch(() => {});
        }
      } catch (_) {
        await fsp.rm(lockF, { force: true }).catch(() => {});
      }
    }
    const jobs = [
      // Shared-file chain: resetZoom then applyProfilePreferences, ordered.
      (async () => { await this.resetZoom(root); await this.applyProfilePreferences(root, profile); })(),
      this.enforceDataRetention(root, profile),
      (async () => {
        try {
          await syncProfileLocalState(root, profile);
        } catch (err) {
          if (typeof this.emit === 'function') {
            this.emit({
              type: 'profile-file-sync-error',
              id: profile.id,
              key: 'local_state',
              code: err.code || 'PROFILE_LOCAL_STATE_MISMATCH',
              message: err.message,
              issues: err.issues,
            });
          }
          throw err;
        }
      })(),
    ];
    if (!restoreSession) jobs.push(this.resetTabs(root));
    if (profile.advanced.clearCacheOnStart) jobs.push(this.clearProfileCache(root));
    await Promise.all(jobs);
  }

  resolveStartupUrls(profile) {
    const urls = [];
    // blank page: no platform URL
    if (String(profile.platform?.type || '') !== 'blank') {
      const rootStartUrl = String(profile.startUrl || '').trim();
      if (rootStartUrl) urls.push(rootStartUrl);
      const platformUrl = String(profile.platform?.startUrl || '').trim();
      if (platformUrl && !urls.includes(platformUrl)) urls.push(platformUrl);
    }
    const lines = String(profile.advanced?.startUrls || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const line of lines) if (!urls.includes(line)) urls.push(line);
    if (String(profile.platform?.type || '') === 'blank' && !urls.length) urls.push('about:blank');
    return urls.slice(0, 20);
  }

  async importProfileCookies(connection, raw) {
    if (!raw) return 0; const values = JSON.parse(raw); if (!Array.isArray(values)) throw new Error('Cookie JSON must be an array');
    const sameSite = (value) => ({ strict: 'Strict', lax: 'Lax', none: 'None', no_restriction: 'None', unspecified: undefined })[String(value || '').toLowerCase()];
    const cookies = values.slice(0, 5000).map((item) => {
      if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') throw new Error('Cookie entries require name and value');
      const cookie = { name: item.name, value: item.value, path: String(item.path || '/'), secure: Boolean(item.secure), httpOnly: Boolean(item.httpOnly ?? item.http_only) };
      if (item.url) cookie.url = String(item.url); else if (item.domain) cookie.domain = String(item.domain);
      if (!cookie.url && !cookie.domain) throw new Error('Cookie entry requires url or domain');
      const site = sameSite(item.sameSite ?? item.same_site); if (site) cookie.sameSite = site;
      const expires = Number(item.expires ?? item.expirationDate ?? item.expiration_date); if (Number.isFinite(expires) && expires > 0) cookie.expires = expires > 1e12 ? expires / 1000 : expires;
      return cookie;
    });
    if (cookies.length) await connection.command('Storage.setCookies', { cookies }, 30000); return cookies.length;
  }

  /** Export live cookies via CDP for cloud backup on close. */
  async exportProfileCookies(connection) {
    if (!connection?.command) return '';
    try {
      const result = await connection.command('Storage.getCookies', {}, 15000);
      const list = Array.isArray(result?.cookies) ? result.cookies : [];
      const compact = list.slice(0, 5000).map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite,
        expires: c.expires,
      }));
      return JSON.stringify(compact);
    } catch (_) {
      return '';
    }
  }

  async applyRuntimeSettings(port, profile, fingerprint = null, options = {}) {
    const phase = String(options.phase || 'applyRuntimeSettings');
    const tabs = await cdp.tabs(port);
    const network = this.networkInfo.get(profile.id) || {};
    // merge IP-detected geo/tz into profile for fingerprint apply
    const enriched = {
      ...profile,
      kernelVersion: profile.kernelVersion || this.kernelStatus()?.kernel?.version || '',
      exitTimezone: profile.exitTimezone || network.timezone || '',
      exitLatitude: profile.exitLatitude ?? network.latitude,
      exitLongitude: profile.exitLongitude ?? network.longitude,
      engine: this,
    };
    const fp = fingerprint || buildFingerprint(enriched, { engine: this });
    const fpHash = fingerprintConfigHash(fp);
    // Track which CDP page targets already received inject (new tabs must not skip FP)
    const applied = options.appliedTargetIds instanceof Set ? options.appliedTargetIds : new Set();
    // Only a recorded hash may invalidate the cache: callers that never tracked one keep the
    // previous behaviour, while a real config change forces every live tab to be re-applied.
    const configChanged = Boolean(options.appliedFingerprintHash)
      && options.appliedFingerprintHash !== fpHash;
    if (configChanged) applied.clear();
    const blocked = [];
    if (profile.advanced.blockVideo) blocked.push('*.mp4', '*.webm', '*.m3u8', '*.mov', '*.avi');
    const customBlock = String(profile.advanced.blockUrls || '')
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    for (const u of customBlock) if (!blocked.includes(u)) blocked.push(u);
    // Port scan protection: block common localhost probe ports unless allow-listed
    // Speech voices: fingerprint injection (speech.mode blocked/noise/real)
    let portScanScript = null;
    if (profile.privacy.portScanProtect) {
      portScanScript = buildPortScanProtectionScript(profile.privacy.portScanAllow);
    }

    // Re-injecting a document that already carries this exact config stacks a second layer of
    // noise on the readers, which moves canvas / clientRects while the profile is already in use,
    // so a pass only covers tabs that are unmarked or that carry a different config. Recovery of
    // a single suspect tab goes through applyFingerprintToTab directly instead.
    const force = configChanged;
    // Steady state: the watch loop calls this every ~2.4s per running profile. When every
    // live tab already carries the inject there is nothing to do, and logging begin/skip/end
    // each time would burn disk and append tab URLs to the diagnostic log forever.
    // Prune closed targets, keep the tracked state fresh, and return quietly.
    if (!force && tabs.every((tab) => applied.has(tab.id))) {
      const liveIds = new Set(tabs.map((tab) => tab.id));
      for (const id of [...applied]) {
        if (!liveIds.has(id)) applied.delete(id);
      }
      if (options.trackOn) {
        options.trackOn.fpAppliedTargets = applied;
        options.trackOn.fpAppliedHash = fpHash;
        options.trackOn.fingerprint = fp;
      }
      return fp;
    }

    await fpLog('inject.begin', {
      phase,
      profileId: profile.id,
      port,
      tabCount: tabs.length,
      tabUrls: tabs.map((t) => ({ id: t.id, url: String(t.url || '').slice(0, 200) })),
      intended: summarizeFp(fp),
      logFile: fingerprintLogPath(),
    });

    for (const tab of tabs) {
      if (!force && applied.has(tab.id)) {
        await fpLog('inject.skip-tab', { phase, profileId: profile.id, tabId: tab.id, url: tab.url, reason: 'already-applied' });
        continue;
      }
      try {
        const fontBlobBridge = fp?.fontBlobBridge || options?.trackOn?.fontBlobBridge || options?.trackOn?.fingerprint?.fontBlobBridge;
        if (fontBlobBridge?.channelName && tab.webSocketDebuggerUrl) {
          if (options?.trackOn) { options.trackOn.fontBlobBridge = fontBlobBridge; options.trackOn.fingerprint = fp; }
          try {
            await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.addBinding', { name: fontBlobBridge.channelName }).catch((err) => {
              const msg = String(err?.message || err);
              if (!/already exists/i.test(msg)) {}
            });
          } catch (_) {}
        }
        await applyFingerprintToTab(cdp.call, tab.webSocketDebuggerUrl, fp, enriched);
        let live = null;
        try {
          const probe = await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
            expression: LIVE_PROBE_EXPRESSION,
            returnByValue: true,
          }, 8000);
          live = probe?.result?.value || probe?.value || null;
        } catch (probeError) {
          live = { probeError: String(probeError.message || probeError) };
        }
        const mismatch = live && !live.probeError ? {
          ua: Boolean(fp.userAgent && live.userAgent && fp.userAgent !== live.userAgent),
          platform: Boolean(fp.platform && live.platform && fp.platform !== live.platform),
          cores: fp.hardwareConcurrency != null && live.hardwareConcurrency != null
            && Number(fp.hardwareConcurrency) !== Number(live.hardwareConcurrency),
          memory: fp.deviceMemory != null && live.deviceMemory != null
            && Number(fp.deviceMemory) !== Number(live.deviceMemory),
          webglRenderer: Boolean(fp.webgl?.renderer && live.webglRenderer
            && String(live.webglRenderer) !== String(fp.webgl.renderer)
            && !String(live.webglRenderer).includes(String(fp.webgl.renderer).slice(0, 24))),
        } : null;
        await fpLog('inject.tab-ok', {
          phase,
          profileId: profile.id,
          tabId: tab.id,
          url: sanitizeUrlForLog(tab.url).slice(0, 240),
          intended: summarizeFp(fp),
          live,
          mismatch,
        });
        // If probe still shows host hardware, re-evaluate inject once more immediately.
        if (mismatch && (mismatch.cores || mismatch.webglRenderer || mismatch.memory)) {
          await fpLog('inject.tab-ineffective', {
            phase,
            profileId: profile.id,
            tabId: tab.id,
            mismatch,
          });
          try {
            await applyFingerprintToTab(cdp.call, tab.webSocketDebuggerUrl, fp, enriched, { force: true });
            const probe2 = await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
              expression: LIVE_PROBE_EXPRESSION,
              returnByValue: true,
            }, 8000);
            const live2 = probe2?.result?.value || probe2?.value || null;
            await fpLog('inject.tab-retry', {
              phase,
              profileId: profile.id,
              tabId: tab.id,
              live: live2,
            });
            const coresOk = !(fp.hardwareConcurrency != null && live2?.hardwareConcurrency != null
              && Number(fp.hardwareConcurrency) !== Number(live2.hardwareConcurrency));
            const webglOk = !(fp.webgl?.renderer && live2?.webglRenderer
              && String(live2.webglRenderer) !== String(fp.webgl.renderer)
              && /Radeon|GeForce|W6800|GTX |RTX /i.test(String(live2.webglRenderer)));
            if (coresOk && webglOk) applied.add(tab.id);
            // else leave unmarked so force/post-startpage can try again
          } catch (retryError) {
            await fpLog('inject.tab-retry-fail', {
              phase,
              profileId: profile.id,
              tabId: tab.id,
              error: String(retryError.message || retryError),
            });
          }
        } else {
          applied.add(tab.id);
        }
      } catch (error) {
        await fpLog('inject.tab-fail', {
          phase,
          profileId: profile.id,
          tabId: tab.id,
          url: sanitizeUrlForLog(tab.url).slice(0, 240),
          error: String(error.message || error),
        });
        // Soft-fail per tab: keep trying other tabs / later phases instead of aborting start.
        const msg = String(error.message || error || '');
        if (!/Uncaught|already in effect|cannot be overridden|softInject/i.test(msg)) {
          throw error;
        }
      }
      if (blocked.length) {
        await cdp.call(tab.webSocketDebuggerUrl, 'Network.enable');
        await cdp.call(tab.webSocketDebuggerUrl, 'Network.setBlockedURLs', { urls: blocked });
      }
      if (portScanScript) {
        await cdp.call(tab.webSocketDebuggerUrl, 'Page.addScriptToEvaluateOnNewDocument', { source: portScanScript });
        await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: portScanScript });
      }
      // applied.add only when probe matched (see above)
    }
    // Drop closed targets so Set does not grow forever
    const liveIds = new Set(tabs.map((t) => t.id));
    for (const id of [...applied]) {
      if (!liveIds.has(id)) applied.delete(id);
    }
    if (options.trackOn) {
      options.trackOn.fpAppliedTargets = applied;
      options.trackOn.fpAppliedHash = fpHash;
      options.trackOn.fingerprint = fp;
    }
    await fpLog('inject.end', { phase, profileId: profile.id, applied: applied.size, port });
    return fp;
  }

  async applyFingerprintToSession(connection, sessionId, item, fingerprint, targetInfo = {}) {
    const profile = item?.profile || {};
    const network = this.networkInfo.get(profile.id) || {};
    const enriched = {
      ...profile,
      kernelVersion: profile.kernelVersion || this.kernelStatus()?.kernel?.version || '',
      exitTimezone: profile.exitTimezone || network.timezone || '',
      exitLatitude: profile.exitLatitude ?? network.latitude,
      exitLongitude: profile.exitLongitude ?? network.longitude,
      engine: this,
    };
    const baseFp = fingerprint || item.fingerprint || buildFingerprint(enriched, { engine: this });
    const injectFp = item.nativeKernelFingerprint
      ? fingerprintForNativeKernelInject(baseFp)
      : baseFp;
    // session-scoped CDP calls for targets attached with flatten:true
    const isSubframe = targetInfo?.type === 'iframe';
    const isWaiting = Boolean(targetInfo?.waitingForDebugger || targetInfo?.isWaiting || !targetInfo?.url || targetInfo?.url === 'about:blank');
    const sessionCall = async (method, params = {}, timeout = 8000) => {
      try {
        // Optimization: on targets paused waiting for debugger at startup, Runtime.evaluate
        // blocks until Runtime.runIfWaitingForDebugger is called, hanging for 6-8s timeout.
        // Page.addScriptToEvaluateOnNewDocument already guarantees sync execution on document start.
        if (isWaiting && method === 'Runtime.evaluate') {
          return {};
        }
        return await connection.command(method, params, { sessionId, timeout });
      } catch (err) {
        if (isSubframe && /Command can only be executed on top-level targets|Cannot find default execution context/i.test(String(err?.message || err))) {
          return {};
        }
        throw err;
      }
    };
    const fontBlobBridge = injectFp?.fontBlobBridge || baseFp?.fontBlobBridge || item?.fontBlobBridge || item?.fingerprint?.fontBlobBridge;
    if (fontBlobBridge?.channelName) {
      if (!item.fontBlobBridge) item.fontBlobBridge = fontBlobBridge;
      try {
        await sessionCall('Runtime.addBinding', { name: fontBlobBridge.channelName }).catch((err) => {
          const msg = String(err?.message || err);
          if (!/already exists/i.test(msg)) {
            // ignore non-fatal binding errors
          }
        });
      } catch (_) {}
    }
    await applyFingerprintToTab(sessionCall, null, injectFp, enriched, {
      applyKey: `session:${targetInfo?.targetId || sessionId}`,
      targetType: targetInfo?.type,
      isSubframe,
    });
    // Synchronize Blink physical layout scaling with target devicePixelRatio for desktop personas.
    // Without setDeviceMetricsOverride, Blink computes CSS @media (resolution) at host 1dppx,
    // creating an observable contradiction with window.devicePixelRatio and JS matchMedia.
    const dpr = Number(injectFp?.screen?.devicePixelRatio);
    if (dpr && dpr !== 1 && !injectFp?.mobileDevice && !isSubframe && targetInfo?.type !== 'iframe') {
      await sessionCall('Emulation.setDeviceMetricsOverride', {
        width: 0,
        height: 0,
        deviceScaleFactor: dpr,
        mobile: false,
      }).catch(() => {});
    }
    if (!item.fpAppliedTargets) item.fpAppliedTargets = new Set();
    if (targetInfo?.targetId) item.fpAppliedTargets.add(targetInfo.targetId);
    item.fpAppliedHash = fingerprintConfigHash(injectFp);
    item.fingerprint = baseFp;
    return injectFp;
  }

  async startWorkerFingerprintInjection(item, fingerprint) {
    if (fingerprint && Object.keys(fingerprint).length > 0) {
      RequestHeaderRewriter.latestFingerprint = fingerprint;
    }
    if (item?.profile && Object.keys(item.profile).length > 0) {
      RequestHeaderRewriter.latestProfile = item.profile;
    }
    const workerPrivacy = (item.profile && item.profile.privacy) || {};
    const portScanSource = workerPrivacy.portScanProtect
      ? '\n' + buildPortScanProtectionScript(workerPrivacy.portScanAllow)
      : '';
    const fontPresenceSource = typeof buildWorkerFontPresenceSource === 'function'
      ? buildWorkerFontPresenceSource(fingerprint)
      : '';
    const source = buildWorkerInjectionScript(fingerprint)
      + portScanSource
      + (fontPresenceSource ? '\n' + fontPresenceSource : '');
    if (fingerprint?.fontBlobBridge && !item.fontBlobBridge) {
      item.fontBlobBridge = fingerprint.fontBlobBridge;
    }
    const browserWs = await cdp.browserSocket(item.port);
    // Response rewriting runs below the parser, before static HTML/CSS is turned into a
    // stylesheet. It complements the document gate, which only sees dynamic DOM/CSSOM writes.
    const fontResponseRewriter = createCssFontResponseRewriter({
      personaFonts: fingerprint?.fonts?.list || [],
      fingerprint,
      blockedFont: deriveFontPlaceholder(fingerprint),
      logger: (details) => {
        if (details?.type === 'handle-error' || details?.type === 'enable-error' || details?.type === 'fulfill-error') {
          const errMsg = String(details?.error || '');
          if (/Can only get response body|No resource with given identifier/i.test(errMsg)) {
            return;
          }
          console.log("[FONT_REWRITER LOG]", details);
          item.cssFontResponseRewriteError = String(details.error || 'response rewrite error');
        }
      },
    });
    item.cssFontResponseRewriter = fontResponseRewriter;
    const requestHeaderRewriter = new RequestHeaderRewriter({
      profile: item.profile,
      fingerprint,
      logger: (details) => {
        if (details?.type === 'request-rewrite-error') {
          item.requestHeaderRewriteError = details.error;
        }
      },
    });
    item.requestHeaderRewriter = requestHeaderRewriter;
    const workerTypes = new Set(['worker', 'shared_worker', 'service_worker']);
    const internalUrl = /^(chrome|chrome-extension|edge|edge-extension|devtools):/i;
    const report = (error, targetInfo = {}) => {
      item.workerFingerprintError = error.message;
      this.emit({
        type: 'worker-fingerprint-injection-failed',
        id: item.profile.id,
        targetType: targetInfo.type || '',
        message: error.message,
      });
      this.emit({
        type: 'fingerprint-injection-failed',
        id: item.profile?.id,
        targetType: targetInfo.type || '',
        stage: 'worker-inject',
        operation: 'worker-inject',
        message: error.message,
      });
    };

    // Tracking for initial pre-existing target attach and fetch enablement barrier
    const workerSessionToTargetId = new Map();
    const pendingInitialTargets = new Set();
    const completedInitialTargets = new Set();
    let barrierResolve;
    let barrierReject;
    let barrierSettled = false;
    let barrierTimer = null;

    const barrierPromise = new Promise((resolve, reject) => {
      barrierResolve = resolve;
      barrierReject = reject;
    });

    const settleBarrier = (err) => {
      if (barrierSettled) return;
      barrierSettled = true;
      if (barrierTimer) {
        clearTimeout(barrierTimer);
        barrierTimer = null;
      }
      if (err) {
        barrierReject(err);
      } else {
        barrierResolve();
      }
    };

    const onAttached = (event, connection) => {
      // Font payload lazy-load host bridge (consumer side)
      if (event?.method === 'Runtime.bindingCalled') {
        const bridge = item?.fontBlobBridge || item?.fingerprint?.fontBlobBridge || fingerprint?.fontBlobBridge;
        if (bridge?.channelName && event.params?.name === bridge.channelName) {
          (async () => {
            try {
              let parsed = null;
              try {
                parsed = JSON.parse(event.params?.payload || '{}');
              } catch (_) {
                return;
              }
              const { action, platform, token, wanted } = parsed || {};
              const validTokens = new Set([
                bridge?.token,
                item?.fontBlobBridge?.token,
                item?.fingerprint?.fontBlobBridge?.token,
                fingerprint?.fontBlobBridge?.token,
              ].filter(Boolean));
              const isTokenValid = Boolean(token && (
                validTokens.has(token) ||
                (bridge?.channelName && bridge.channelName.startsWith('_') && token.startsWith(bridge.channelName.slice(1))) ||
                (event.params?.name && event.params.name.startsWith('_') && token.startsWith(event.params.name.slice(1)))
              ));
              // 安全校验：action 必须是 getFontBytes 且 token 必须有效
              if (action !== 'getFontBytes' || !isTokenValid) {
                return;
              }
              const targetPlatform = platform || bridge.platform || 'windows';
              const targetWanted = wanted || bridge.wanted || undefined;
              const payload = getPlatformFontPayload(targetPlatform, { wanted: targetWanted });
              const expr = `try {
                const targetFn = (typeof FontData !== 'undefined' && FontData?.prototype?.blob)
                  ? FontData.prototype.blob
                  : Function.prototype.toString;
                Function.prototype.toString.call(targetFn, ${JSON.stringify(token)}, 'provideBytes', ${JSON.stringify(payload)});
              } catch (_) {}`;
              const targetSessionId = event.sessionId;
              const cmdOptions = targetSessionId ? { sessionId: targetSessionId, timeout: 8000 } : { timeout: 8000 };
              const evalParams = {
                expression: expr,
                awaitPromise: false,
                returnByValue: false,
              };
              if (event.params?.executionContextId != null) {
                evalParams.contextId = event.params.executionContextId;
              }
              await connection.command('Runtime.evaluate', evalParams, cmdOptions).catch(async () => {
                if (evalParams.contextId != null) {
                  await connection.command('Runtime.evaluate', {
                    expression: expr,
                    awaitPromise: false,
                    returnByValue: false,
                  }, cmdOptions).catch(() => {});
                }
              });
            } catch (_) {}
          })();
          return;
        }
      }
      // Fetch.requestPaused at Request stage (responseStatusCode == null) is handled by
      // requestHeaderRewriter to guarantee that main-frame navigations, subresources, and workers
      // carry persona User-Agent, Client Hints (sec-ch-ua*), and Accept-Language without host leaks.
      if (event?.method === 'Fetch.requestPaused' && event.params?.requestId && event.params?.responseStatusCode == null) {
        try { requestHeaderRewriter.handleEvent(event, connection); } catch (_) {}
        return;
      }

      // Fetch.requestPaused is delivered on this same browser connection. It must be dispatched
      // before the Target branch below, otherwise a paused parser response can wait forever.
      try { fontResponseRewriter.handleEvent(event, connection); } catch (_) {}

      // Clean up in-flight requests when a target session detaches or closes
      if (event?.method === 'Target.detachedFromTarget') {
        const detachedSessionId = event.params?.sessionId;
        const detachedTargetId = event.params?.targetId || (detachedSessionId ? workerSessionToTargetId.get(detachedSessionId) : null);
        if (detachedTargetId && item.attachedWorkerTargets) {
          item.attachedWorkerTargets.delete(detachedTargetId);
        }
        if (detachedSessionId) {
          workerSessionToTargetId.delete(detachedSessionId);
          try { requestHeaderRewriter.cleanupSession(detachedSessionId); } catch (_) {}
          try { fontResponseRewriter.cleanupSession?.(detachedSessionId); } catch (_) {}
        }
        return;
      }

      // If an initial target closes before attaching, unblock barrier without hanging
      if (event?.method === 'Target.targetDestroyed') {
        const destroyedId = event.params?.targetId;
        if (destroyedId && item.attachedWorkerTargets) {
          item.attachedWorkerTargets.delete(destroyedId);
        }
        if (destroyedId && pendingInitialTargets.has(destroyedId)) {
          pendingInitialTargets.delete(destroyedId);
          if (pendingInitialTargets.size === 0) {
            settleBarrier();
          }
        }
        return;
      }

      if (event.method !== 'Target.attachedToTarget') return;
      const { sessionId, targetInfo = {}, waitingForDebugger } = event.params || {};
      if (!sessionId) return;
      const targetId = targetInfo.targetId;
      if (targetId) workerSessionToTargetId.set(sessionId, targetId);
      const isInitial = Boolean(targetId && pendingInitialTargets.has(targetId));

      (async () => {
        // A fresh tab (window.open with noopener, ctrl-click, or any target opened without an
        // opener) can attach while its renderer still has no execution context. Every session
        // command then waits out its full timeout, and because the target stays paused on
        // waitForDebuggerOnStart until the end of the block, the user faces a blank tab for that
        // whole time. Keep one resume latch so the pause is released as early as correctness
        // allows and never released twice.
        let pausedTargetNeedsResume = Boolean(waitingForDebugger);
        const resumeTarget = async () => {
          if (!pausedTargetNeedsResume) return;
          pausedTargetNeedsResume = false;
          await connection.command('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeout: 3000 })
            .catch(() => {});
        };
        const armResponseRewriting = async (timeout) => {
          if (targetInfo.type === 'iframe') return;
          try {
            await fontResponseRewriter.enable(connection, { sessionId, timeout });
            await connection.command('Fetch.enable', {
              patterns: [
                { urlPattern: '*', requestStage: 'Request' },
                { urlPattern: '*', requestStage: 'Response', resourceType: 'Document' },
                { urlPattern: '*', requestStage: 'Response', resourceType: 'Stylesheet' },
              ],
            }, { sessionId, timeout }).catch(() => {});
          } catch (_) {}
        };
        try {
          const pageLikeTypes = new Set(['page', 'iframe', 'popup', 'webview']);
          if (targetInfo.type === 'page' || targetInfo.type === 'iframe' || pageLikeTypes.has(targetInfo.type)) {
            // Nested attach so workers/iframes under this page also pause for inject.
            await connection.command('Target.setAutoAttach', {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
            }, { sessionId }).catch(() => {});
            if (isInitial) {
              // Startup barrier targets are known-ready and must be sanitized before first paint.
              // Critical: inject fingerprint BEFORE resuming the page/iframe target.
              // Polling in startRunningWatch is only a fallback, not the primary path.
              await this.applyFingerprintToSession(connection, sessionId, item, fingerprint, { ...targetInfo, waitingForDebugger });
              // Enable Fetch while this page/iframe is paused. The next navigation then receives
              // sanitized HTML/CSS bytes before the renderer tokenizes its static styles.
              await armResponseRewriting(8000);
              if (!completedInitialTargets.has(targetId)) {
                completedInitialTargets.add(targetId);
                pendingInitialTargets.delete(targetId);
                if (pendingInitialTargets.size === 0) {
                  settleBarrier();
                }
              }
            } else {
              // Late-created target: bound the inject, resume, then arm rewriting in the
              // background. Response rewriting only has to be armed before the *next* document
              // load, and a tab that the user just opened has no document worth sanitizing yet.
              const injectBudget = targetInfo.type === 'iframe' ? 1500 : 2500;
              await Promise.race([
                Promise.resolve(this.applyFingerprintToSession(connection, sessionId, item, fingerprint, { ...targetInfo, waitingForDebugger }))
                  .catch((error) => report(error, targetInfo)),
                new Promise((resolve) => { const timer = setTimeout(resolve, injectBudget); if (timer && typeof timer.unref === 'function') timer.unref(); }),
              ]);
            }
            await resumeTarget();
            if (!isInitial) armResponseRewriting(2500).catch(() => {});
          } else if (workerTypes.has(targetInfo.type) && !internalUrl.test(String(targetInfo.url || ''))) {
            if (!item.attachedWorkerTargets) item.attachedWorkerTargets = new Set();
            if (targetId && item.attachedWorkerTargets.has(targetId)) {
              await resumeTarget();
              return;
            }
            if (targetId) item.attachedWorkerTargets.add(targetId);
            const isServiceWorker = targetInfo.type === 'service_worker';
            if (!isServiceWorker) {
              await connection.command('Network.enable', {}, { sessionId }).catch(() => {});
              const workerUa = requestHeaderRewriter.enabled ? requestHeaderRewriter.persona : null;
              if (workerUa) {
                await connection.command('Network.setUserAgentOverride', {
                  userAgent: workerUa.userAgent,
                  acceptLanguage: workerUa.acceptLanguage,
                  platform: workerUa.platformNav || workerUa.platform,
                  userAgentMetadata: workerUa.metadata,
                }, { sessionId }).catch(() => {});
                await connection.command('Emulation.setUserAgentOverride', {
                  userAgent: workerUa.userAgent,
                  acceptLanguage: workerUa.acceptLanguage,
                  platform: workerUa.platformNav || workerUa.platform,
                  userAgentMetadata: workerUa.metadata,
                }, { sessionId }).catch(() => {});
              }
              await connection.command('Fetch.enable', {
                patterns: [{ urlPattern: '*', requestStage: 'Request' }],
              }, { sessionId, timeout: 8000 }).catch(() => {});
            }
            // Worker fingerprint injection (DedicatedWorker, SharedWorker, and ServiceWorker)
            // Evaluated before runIfWaitingForDebugger so the worker global scope carries persona
            // mocks before evaluating initial worker scripts. Short timeout guarantees no hang.
            await connection.command('Runtime.evaluate', {
              expression: source,
            }, { sessionId, timeout: 3000 }).catch((evalErr) => {
              report(evalErr, targetInfo);
            });
          }
        } catch (error) {
          report(error, targetInfo);
          this.emit({
            type: 'fingerprint-injection-failed',
            id: item.profile?.id,
            targetType: targetInfo.type || '',
            message: error.message,
          });
          if (isInitial) {
            settleBarrier(new Error(`Initial target session attach failed for ${targetId}: ${error.message}`));
          }
        } finally {
          // Release the pause on every path, including a rejected inject: a target left waiting
          // for the debugger never paints, so failing closed here means a permanent blank tab.
          if (pausedTargetNeedsResume) {
            pausedTargetNeedsResume = false;
            await connection.command('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeout: 3000 })
              .catch((error) => report(error, targetInfo));
          }
        }
      })();
    };

    const connection = await cdp.connect(browserWs, {
      onEvent: onAttached,
      onDisconnect: (error) => {
        try { requestHeaderRewriter.destroy(); } catch (_) {}
        try { fontResponseRewriter.destroy?.(); } catch (_) {}
        if (!barrierSettled) {
          settleBarrier(new Error(`CDP connection closed before initial target barrier resolved: ${error?.message || error}`));
        }
        if (item.cleanedUp || item.stopping) return;
        this.handleBrowserGone(item.profile.id, item, 'worker-cdp-disconnect', {
          expected: false,
          error: error?.message || String(error),
          kill: true,
          waitForExit: true,
        }).catch((cleanupError) => this.emit({
          type: 'sync-error',
          action: 'worker-cdp-disconnect-cleanup',
          id: item.profile.id,
          message: cleanupError.message,
        }));
      },
      timeout: 8000,
    });

    const origClose = connection.close.bind(connection);
    connection.close = () => {
      try { requestHeaderRewriter.destroy(); } catch (_) {}
      try { fontResponseRewriter.destroy?.(); } catch (_) {}
      if (!barrierSettled) {
        settleBarrier(new Error('CDP connection closed before initial target barrier resolved'));
      }
      return origClose();
    };
    item.workerFingerprintConnection = connection;

    if (item.cleanedUp || item.stopping) {
      connection.close();
      throw new Error('Browser item is already stopping or cleaned up');
    }

    try {
      await connection.command('Target.setDiscoverTargets', { discover: true });

      // Identify existing targets before setAutoAttach to establish the initial target barrier
      let discoveredTargets = [];
      try {
        const targetsRes = await connection.command('Target.getTargets', {}, { timeout: 8000 });
        discoveredTargets = targetsRes?.targetInfos || [];
      } catch (_) {
        try {
          const fallbackTargets = await cdp.targets(item.port);
          discoveredTargets = fallbackTargets || [];
        } catch (_) {}
      }

      for (const t of discoveredTargets) {
        const tid = t.targetId || t.id;
        const ttype = t.type;
        const turl = String(t.url || '');
        const pageLikeTypes = new Set(['page', 'iframe', 'popup', 'webview']);
        if ((ttype === 'page' || ttype === 'iframe' || pageLikeTypes.has(ttype)) && !internalUrl.test(turl) && tid) {
          pendingInitialTargets.add(tid);
        }
      }

      if (pendingInitialTargets.size === 0) {
        settleBarrier();
      } else {
        barrierTimer = setTimeout(() => {
          const remaining = Array.from(pendingInitialTargets).join(', ');
          settleBarrier(new Error(`Initial target session attach barrier timed out after 8000ms (targets: ${remaining})`));
        }, 8000);
        if (typeof barrierTimer.unref === 'function') barrierTimer.unref();
      }

      await connection.command('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });

      // Synchronize on the initial target barrier before returning to prevent navigation race
      await barrierPromise;
    } catch (error) {
      settleBarrier(error);
      connection.close();
      if (item.workerFingerprintConnection === connection) {
        item.workerFingerprintConnection = null;
      }
      throw error;
    }
    item.workerFingerprintConnection = connection;
    return connection;
  }

  fingerprintFor(profileOrId) {
    const profile = typeof profileOrId === 'string'
      ? (this.profiles.get(profileOrId) || this.running.get(profileOrId)?.profile)
      : profileOrId;
    if (!profile) throw new Error('profile not found');
    return buildFingerprint(profile, { engine: this });
  }

  isolationAudit() {
    const running = [...this.running.entries()].map(([id, item]) => ({
      id,
      root: item.root,
      port: item.port,
      pid: item.pid,
    }));
    return auditIsolation(running);
  }

  async suppressStartupExtensionPages(connection, installed, durationMs = 7000) {
    const popupPaths = new Map();
    for (const extension of installed || []) {
      const chromeId = String(extension.chromeExtensionId || '').toLowerCase();
      if (!chromeId) continue;
      let popup = '';
      try {
        const manifest = JSON.parse(await fsp.readFile(path.join(extension.path, 'manifest.json'), 'utf8'));
        popup = String(manifest.action?.default_popup || manifest.browser_action?.default_popup || '').replace(/^\/+/, '').toLowerCase();
      } catch (_) {}
      popupPaths.set(chromeId, popup);
    }
    if (!popupPaths.size) return { closed: 0 };

    const blockedOpeners = new Set(); const closedTargets = new Set(); const started = Date.now();
    while (Date.now() - started < durationMs) {
      let values;
      try { values = (await connection.command('Target.getTargets', {}, 3000)).targetInfos || []; }
      catch (_) { break; }

      for (const target of values) {
        if (target.type !== 'page' || closedTargets.has(target.targetId)) continue;
        let shouldClose = blockedOpeners.has(String(target.openerId || ''));
        if (!shouldClose) {
          try {
            const url = new URL(String(target.url || ''));
            if (url.protocol === 'chrome-extension:' || url.protocol === 'edge-extension:') {
              const popup = popupPaths.get(url.hostname.toLowerCase());
              if (popup !== undefined) {
                const currentPath = decodeURIComponent(url.pathname).replace(/^\/+/, '').toLowerCase();
                const isToolbarPopup = Boolean(popup) && currentPath === popup;
                shouldClose = !isToolbarPopup;
              }
            }
          } catch (_) {}
        }
        if (!shouldClose) continue;
        blockedOpeners.add(target.targetId); closedTargets.add(target.targetId);
        await connection.command('Target.closeTarget', { targetId: target.targetId }, 3000).catch(() => {});
      }
      await new Promise((resolve) => { const timer = setTimeout(resolve, 120); timer.unref?.(); });
    }
    if (closedTargets.size) this.emit({ type: 'startup-extension-pages-suppressed', count: closedTargets.size });
    return { closed: closedTargets.size };
  }
  isStartPageUrl(url) {
    if (this.startPageServer?.isStartPageUrl?.(url)) return true;
    const s = String(url || '').toLowerCase();
    // 仅识别 OpenBrowser 原生启动页端口 / 本地文件回退，不绑定其它软件端口
    return s.includes('openbrowser-start.html')
      || s.includes('openbrowser-start')
      || s.includes('openbrowser-native')
      || /https?:\/\/127\.0\.0\.1:5032[6-9]\/?/.test(s);
  }

  envWindowTitle(profile) {
    const number = profile.number || profile.name || profile.id || '';
    const title = profile.title && String(profile.title).trim() && String(profile.title) !== String(number)
      ? String(profile.title).trim()
      : '';
    return title ? `环境 ${number} · ${title}` : `环境 ${number}`;
  }

  needsExitNetworkForLocale(profile) {
    const privacy = profile.privacy || {};
    const langMode = privacy.languageMode || (privacy.langFromIp !== false ? 'ip' : '');
    const tzMode = privacy.timezoneMode || 'ip';
    const geoMode = privacy.geoMode || 'ip';
    return langMode === 'ip' || tzMode === 'ip' || geoMode === 'ip' || geoMode === 'allow';
  }

  async _persistSingleProfileSafe(profile, options = {}) {
    if (!profile || !profile.id) return false;
    const onlyIfExisting = Boolean(options.onlyIfExisting);
    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      if (this.profileDataRootPath) {
        crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      }
      if (this.usingSqlite && this.sqliteStore) {
        if (!this.sqliteStore.isOpen) {
          throw new Error('SQLite store is not open');
        }
        if (onlyIfExisting && !this._hasProfileInStoreSync(profile.id)) {
          this.profiles.delete(profile.id);
          this.assignments?.delete(profile.id);
          this.networkInfo?.delete(profile.id);
          return false;
        }
        this.profiles.set(profile.id, profile);
        if (typeof this.sqliteStore.saveProfiles === 'function') {
          this.sqliteStore.saveProfiles([profile]);
        } else {
          await this.persist();
        }
        return true;
      }
      await this._reloadJsonStateInLock();
      if (onlyIfExisting && !this.profiles.has(profile.id)) {
        this.networkInfo?.delete(profile.id);
        return false;
      }
      this.profiles.set(profile.id, profile);
      await this.persist();
      this._updateJsonRawHashSync();
      return true;
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async ensureExitNetworkForLocale(profile) {
    if (!this.needsExitNetworkForLocale(profile)) return null;
    let network = this.networkInfo.get(profile.id);
    if (network?.countryCode || network?.ip) return network;
    const existedAtEntry = (this.usingSqlite && this.sqliteStore)
      ? this._hasProfileInStoreSync(profile.id)
      : Boolean(this.stateFile && fs.existsSync(this.stateFile) && this.profiles.has(profile.id));
    const proxyRaw = String(profile.proxy || '');
    const isDirect = profile.networkMode === 'direct' || !proxyRaw || /^(direct|offline|none)$/i.test(proxyRaw);
    try {
      if (!isDirect) {
        network = await this.checkProxy(profile, { allowExtract: false });
      } else {
        // Local direct exit: geo lookup is best-effort for language/timezone only.
        network = await lookupDirectCountry();
        this.networkInfo.set(profile.id, network);
        this.emit({ type: 'status', id: profile.id, running: this.running.has(profile.id), network });
      }
      if (network) {
        profile.exitIp = network.ip || profile.exitIp;
        profile.exitCountryCode = network.countryCode || profile.exitCountryCode;
        profile.exitTimezone = network.timezone || profile.exitTimezone;
        profile.exitLatitude = network.latitude ?? profile.exitLatitude;
        profile.exitLongitude = network.longitude ?? profile.exitLongitude;
        profile.exitCheckedAt = network.checkedAt || profile.exitCheckedAt;
        profile.exitLatencyMs = network.latencyMs ?? profile.exitLatencyMs;
        profile.exitNetworkType = network.networkType || profile.exitNetworkType;
        const sanitized = this.sanitizeProfile(profile);
        if (typeof this._persistSingleProfileSafe === 'function') {
          await this._persistSingleProfileSafe(sanitized, { onlyIfExisting: existedAtEntry });
        } else {
          this.profiles.set(profile.id, sanitized);
          await this.persist();
        }
      }
      return network;
    } catch (error) {
      // Direct start succeeded without proxy; geo API failure must not surface as proxy error.
      if (!isDirect) {
        this.emit({ type: 'proxy-error', id: profile.id, message: '出口信息检测失败（语言/时区可能回退）：' + error.message });
      }
      return this.networkInfo.get(profile.id) || null;
    }
  }

  applyResolvedLocale(profile) {
    const network = this.networkInfo.get(profile.id) || {
      countryCode: profile.exitCountryCode,
      timezone: profile.exitTimezone,
      latitude: profile.exitLatitude,
      longitude: profile.exitLongitude,
      ip: profile.exitIp,
    };
    const privacy = { ...(profile.privacy || {}) };
    const language = resolveProfileLanguage(profile, network);
    const resolvedTimezone = resolveProfileTimezone(profile, network);
    const tzMode = String(privacy.timezoneMode || 'ip').trim().toLowerCase();
    const next = {
      ...profile,
      language,
      privacy: {
        ...privacy,
        languageMode: privacy.languageMode || (privacy.langFromIp !== false ? 'ip' : (privacy.uiLanguage || 'profile')),
        langFromIp: (privacy.languageMode || 'ip') === 'ip' || privacy.langFromIp !== false,
      },
      exitIp: network.ip || profile.exitIp || '',
      exitCountryCode: network.countryCode || profile.exitCountryCode || '',
      exitTimezone: tzMode === 'real' ? '' : (resolvedTimezone || network.timezone || profile.exitTimezone || ''),
      exitLatitude: network.latitude ?? profile.exitLatitude,
      exitLongitude: network.longitude ?? profile.exitLongitude,
    };
    if ((tzMode === 'ip' || tzMode === 'custom') && resolvedTimezone) {
      next.privacy = { ...next.privacy, timezone: resolvedTimezone };
    }
    if ((privacy.geoMode === 'ip' || privacy.geoMode === 'allow' || !privacy.geoMode)
      && Number.isFinite(Number(network.latitude))
      && Number.isFinite(Number(network.longitude))) {
      next.exitLatitude = Number(network.latitude);
      next.exitLongitude = Number(network.longitude);
    }
    return next;
  }

  async applyEnvWindowTitle(port, profile) {
    if (!port) return;
    const title = this.envWindowTitle(profile);
    const tabs = await cdp.tabs(port).catch(() => []);
    for (const tab of tabs) {
      if (!tab.webSocketDebuggerUrl) continue;
      const url = String(tab.url || '');
      // Only apply to our own internal start page; never overwrite user pages or about:blank document.title
      if (!this.isStartPageUrl(url)) continue;
      await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: `(() => { try { document.title = ${JSON.stringify(title)}; } catch (_) {} })()`,
      }).catch(() => {});
    }
  }

  async keepDefaultTab(port, startUrl) {
    const values = await cdp.tabs(port); if (!values.length) return;
    const expected = String(startUrl || '').trim();
    let keep = values.find((tab) => this.isStartPageUrl(tab.url)) || values[0];
    const preferredId = keep?.id;
    // Always force-navigate to OpenBrowser start page when provided (148 kernel may open NTP/about:blank).
    if (expected && keep?.webSocketDebuggerUrl) {
      try {
        await cdp.call(keep.webSocketDebuggerUrl, 'Page.enable', {}).catch(() => {});
        const href = String(keep.url || '');
        // about:blank launch or wrong page → navigate; already on start page → reload so
        // document-start fingerprint scripts registered after first paint still run.
        if (this.isStartPageUrl(href) && href.includes(expected.split('?')[0])) {
          await cdp.call(keep.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: true }).catch(async () => {
            await cdp.call(keep.webSocketDebuggerUrl, 'Page.navigate', { url: expected });
          });
        } else {
          await cdp.call(keep.webSocketDebuggerUrl, 'Page.navigate', { url: expected });
        }
        await new Promise((resolve) => { const t = setTimeout(resolve, 400); t.unref?.(); });
      } catch (_) {
        try { await cdp.call(keep.webSocketDebuggerUrl, 'Page.navigate', { url: expected }); } catch (__) {}
      }
    }
    const after = await cdp.tabs(port).catch(() => values);
    // Prefer: current start-page URL → same target we navigated → first tab.
    keep = after.find((tab) => this.isStartPageUrl(tab.url))
      || after.find((tab) => preferredId && tab.id === preferredId)
      || after[0]
      || keep;
    for (const tab of after) if (tab.id !== keep.id) await cdp.closeTab(port, tab.id).catch(() => {});
    await cdp.activateTab(port, keep.id).catch(() => {});
  }

  /**
   * After start-page navigation: inject fingerprint, probe live surfaces, reload once
   * if still looks like the host machine. Writes diagnostics to fingerprint-inject.log.
   */
  async ensureStartPageFingerprint(item, profile, injectFp, startUrl) {
    const port = item?.port;
    if (!port) return null;
    const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
    // Give navigation a moment to produce a target URL.
    for (let i = 0; i < 10; i += 1) {
      const tabs = await cdp.tabs(port).catch(() => []);
      if (tabs.some((t) => this.isStartPageUrl(t.url) || /about:blank/i.test(String(t.url || '')))) break;
      await sleep(100);
    }
    await this.applyRuntimeSettings(port, profile, injectFp, {
      appliedTargetIds: item?.fpAppliedTargets instanceof Set ? item.fpAppliedTargets : new Set(),
      appliedFingerprintHash: item?.fpAppliedHash,
      trackOn: item,
      phase: 'post-startpage',
    });
    // Short settle before the first repaint request; the retry below covers a slower boot.
    await sleep(120);
    // Ask welcome page to repaint fingerprint table from spoofed navigator.
    // Retry a few times: start-page script may still be booting. Stop as soon as the page
    // confirms it ran the collector — it re-samples itself on a timer after that, so extra
    // rounds only added fixed delay to the launch (this loop always ran its full 3 rounds
    // and slept after the last one because the result was discarded).
    for (let repaint = 0; repaint < 3; repaint += 1) {
      let collected = false;
      try {
        const tabsR = await cdp.tabs(port).catch(() => []);
        for (const tab of tabsR) {
          if (!tab.webSocketDebuggerUrl) continue;
          if (!this.isStartPageUrl(tab.url) && !/about:blank/i.test(String(tab.url || ''))) continue;
          const outcome = await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
            expression: `(() => { try { if (typeof window.__openbrowserCollectFingerprint === 'function') { window.__openbrowserCollectFingerprint('post-inject-${repaint}'); return 'ok'; } return 'missing'; } catch (e) { return String(e && e.message || e); } })()`,
            returnByValue: true,
          }, 3000).catch(() => null);
          if ((outcome?.result?.value ?? outcome?.value) === 'ok') collected = true;
        }
      } catch (_) {}
      if (collected) break;
      await sleep(200);
    }
    const tabs = await cdp.tabs(port).catch(() => []);
    const page = tabs.find((t) => this.isStartPageUrl(t.url)) || tabs[0];
    if (!page?.webSocketDebuggerUrl) {
      await fpLog('probe.no-tab', { profileId: profile.id, port, tabCount: tabs.length });
      return null;
    }
    let live = null;
    try {
      const probe = await cdp.call(page.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: LIVE_PROBE_EXPRESSION,
        returnByValue: true,
      }, 8000);
      live = probe?.result?.value || probe?.value || null;
    } catch (error) {
      live = { probeError: String(error.message || error) };
    }
    const intended = summarizeFp(injectFp);
    const hostLikeWebgl = Boolean(live?.webglRenderer && /Radeon|GeForce|Intel\(R\)|W6800|RX |GTX |RTX /i.test(String(live.webglRenderer)))
      && intended?.webglRenderer
      && String(live.webglRenderer) !== String(intended.webglRenderer);
    const hostLikeCores = intended?.hardwareConcurrency != null
      && live?.hardwareConcurrency != null
      && Number(live.hardwareConcurrency) !== Number(intended.hardwareConcurrency)
      && Number(live.hardwareConcurrency) >= 12;
    const bad = hostLikeWebgl || hostLikeCores
      || (intended?.userAgent && live?.userAgent && intended.userAgent !== live.userAgent);
    await fpLog('probe.startpage', {
      profileId: profile.id,
      port,
      url: page.url,
      intended,
      live,
      hostLikeWebgl,
      hostLikeCores,
      bad,
    });
    if (!bad) return live;

    // Hard recovery: re-register document-start script and reload start page.
    await fpLog('probe.reload-startpage', { profileId: profile.id, reason: { hostLikeWebgl, hostLikeCores } });
    try {
      const fontBlobBridge = injectFp?.fontBlobBridge || profile?.fingerprint?.fontBlobBridge || item?.fontBlobBridge;
      if (fontBlobBridge?.channelName && page?.webSocketDebuggerUrl) {
        try {
          await cdp.call(page.webSocketDebuggerUrl, 'Runtime.addBinding', { name: fontBlobBridge.channelName }).catch((err) => {
            const msg = String(err?.message || err);
            if (!/already exists/i.test(msg)) {}
          });
        } catch (_) {}
      }
      await applyFingerprintToTab(cdp.call, page.webSocketDebuggerUrl, injectFp, profile, { force: true });
      await cdp.call(page.webSocketDebuggerUrl, 'Page.enable', {}).catch(() => {});
      if (startUrl) await cdp.call(page.webSocketDebuggerUrl, 'Page.navigate', { url: startUrl });
      else await cdp.call(page.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: true });
      await sleep(600);
      await this.applyRuntimeSettings(port, profile, injectFp, {
        appliedTargetIds: item?.fpAppliedTargets instanceof Set ? item.fpAppliedTargets : new Set(),
        appliedFingerprintHash: item?.fpAppliedHash,
        trackOn: item,
        phase: 'post-reload',
      });
      const tabs2 = await cdp.tabs(port).catch(() => []);
      const page2 = tabs2.find((t) => this.isStartPageUrl(t.url)) || tabs2[0];
      if (page2?.webSocketDebuggerUrl) {
        const probe2 = await cdp.call(page2.webSocketDebuggerUrl, 'Runtime.evaluate', {
          expression: LIVE_PROBE_EXPRESSION,
          returnByValue: true,
        }, 8000).catch((e) => ({ result: { value: { probeError: String(e.message || e) } } }));
        const live2 = probe2?.result?.value || probe2?.value || null;
        await fpLog('probe.after-reload', { profileId: profile.id, live: live2, intended });
        return live2;
      }
    } catch (error) {
      await fpLog('probe.reload-fail', { profileId: profile.id, error: String(error.message || error) });
    }
    return live;
  }

  /**
   * 启动前 CDP 指纹交付校验：
   * 在导航目标站点/启动页之前，用 CDP 在初始页面执行单次探针 Runtime.evaluate，
   * 校验实际交付给页面的指纹值与配置是否存在直接矛盾。
   */
  async verifyStartupFingerprintDelivery(item, profile, fingerprint = null, options = {}) {
    const profileId = profile?.id || item?.profile?.id || 'unknown';
    const maxConsecutiveFailures = options.maxConsecutiveFailures || 3;
    const windowMs = options.failureWindowMs || (5 * 60 * 1000);

    const lastFailureTime = this.deliveryVerificationFailureTimestamps?.get(profileId) || 0;
    if (lastFailureTime > 0 && Date.now() - lastFailureTime > windowMs) {
      this.resetFingerprintVerificationFailures(profileId);
    }

    const priorFailures = this.deliveryVerificationFailures.get(profileId) || 0;

    if (priorFailures >= maxConsecutiveFailures) {
      const errorMsg = "同一环境连续指纹交付校验失败已达上限 (" + maxConsecutiveFailures + " 次)，已阻止访问目标站点";
      await fpLog('verify.delivery-blocked-consecutive-limit', {
        profileId,
        priorFailures,
        maxConsecutiveFailures,
      });
      return {
        ok: false,
        blocked: true,
        consecutiveLimitReached: true,
        mismatches: [{ field: 'consecutiveFailures', expected: "< " + maxConsecutiveFailures, actual: priorFailures, message: errorMsg }],
        message: errorMsg,
        warnings: [],
      };
    }

    const port = item?.port;
    if (!port && !options.probe && options.mockProbe === undefined) {
      return {
        ok: true,
        blocked: false,
        mismatches: [],
        warnings: ['未获取到调试端口，跳过指纹交付校验'],
        liveProbe: null,
      };
    }

    const timeout = Math.min(5000, Math.max(1000, Number(options.timeout) || 3500));
    let liveProbe = null;
    let probeWarning = null;

    if (typeof options.probe === 'function') {
      try {
        liveProbe = await options.probe();
      } catch (err) {
        probeWarning = "探针执行异常: " + (err?.message || String(err));
        liveProbe = { probeError: probeWarning };
      }
    } else if (options.mockProbe !== undefined) {
      liveProbe = options.mockProbe;
    } else {
      try {
        const tabs = await cdp.tabs(port).catch(() => []);
        // Probe initial blank tab or current start page tab
        const probeTab = tabs.find((t) => /about:blank/i.test(String(t.url || '')) || this.isStartPageUrl(t.url)) || tabs[0];
        if (!probeTab?.webSocketDebuggerUrl) {
          probeWarning = '未找到可用于探针校验的初始标签页';
          liveProbe = { probeError: probeWarning };
        } else {
          const probeRes = await cdp.call(probeTab.webSocketDebuggerUrl, 'Runtime.evaluate', {
            expression: LIVE_PROBE_EXPRESSION,
            returnByValue: true,
          }, timeout);
          liveProbe = probeRes?.result?.value || probeRes?.value || null;
        }
      } catch (err) {
        probeWarning = "CDP 探针执行异常: " + (err?.message || String(err));
        liveProbe = { probeError: probeWarning };
      }
    }

    const targetFp = fingerprint || item?.fingerprint || {};
    const evalResult = evaluateFingerprintDelivery(profile, targetFp, liveProbe);
    if (probeWarning && !evalResult.warnings.includes(probeWarning)) {
      evalResult.warnings.push(probeWarning);
    }

    await fpLog('verify.delivery-result', {
      profileId,
      ok: evalResult.ok,
      mismatchCount: evalResult.mismatches.length,
      warningCount: evalResult.warnings.length,
      mismatches: evalResult.mismatches,
      warnings: evalResult.warnings,
      liveProbeSummary: liveProbe ? {
        platform: liveProbe.platform,
        userAgent: liveProbe.userAgent ? String(liveProbe.userAgent).slice(0, 80) : null,
        uaDataPlatform: liveProbe.uaDataPlatform,
        timezone: liveProbe.timezone,
        webglVendor: liveProbe.webglVendor,
        webglRenderer: liveProbe.webglRenderer,
        languages: liveProbe.languages,
        hardwareConcurrency: liveProbe.hardwareConcurrency,
        deviceMemory: liveProbe.deviceMemory,
        devicePixelRatio: liveProbe.devicePixelRatio,
        screenWidth: liveProbe.screenWidth,
        screenHeight: liveProbe.screenHeight,
      } : null,
    });

    if (!evalResult.ok) {
      const newFailureCount = priorFailures + 1;
      const MAX_FAILURE_TRACK_SIZE = 200;
      if (this.deliveryVerificationFailures.has(profileId)) {
        this.deliveryVerificationFailures.delete(profileId);
        this.deliveryVerificationFailureTimestamps?.delete(profileId);
      } else if (this.deliveryVerificationFailures.size >= MAX_FAILURE_TRACK_SIZE) {
        const oldestKey = this.deliveryVerificationFailures.keys().next().value;
        if (oldestKey !== undefined) {
          this.deliveryVerificationFailures.delete(oldestKey);
          this.deliveryVerificationFailureTimestamps?.delete(oldestKey);
        }
      }
      this.deliveryVerificationFailures.set(profileId, newFailureCount);
      if (!this.deliveryVerificationFailureTimestamps) this.deliveryVerificationFailureTimestamps = new Map();
      this.deliveryVerificationFailureTimestamps.set(profileId, Date.now());
      const mismatchText = evalResult.mismatches.map((m) => m.message || String(m)).join('; ');
      return {
        ok: false,
        blocked: true,
        mismatches: evalResult.mismatches,
        message: "指纹交付校验失败: " + mismatchText,
        warnings: evalResult.warnings,
        liveProbe,
      };
    }

    // Success: clear consecutive failure counter
    this.resetFingerprintVerificationFailures(profileId);
    return {
      ok: true,
      blocked: false,
      mismatches: [],
      warnings: evalResult.warnings,
      liveProbe,
    };
  }

  resetFingerprintVerificationFailures(profileId) {
    if (profileId) {
      this.deliveryVerificationFailures?.delete(profileId);
      this.deliveryVerificationFailureTimestamps?.delete(profileId);
    } else {
      this.deliveryVerificationFailures?.clear();
      this.deliveryVerificationFailureTimestamps?.clear();
    }
  }

  /**
   * OpenBrowser 原生启动页 URL：http://127.0.0.1:50326/?pid=...&id=...&name=...
   * 会话与网络信息由本引擎写入启动页服务，不依赖其它指纹浏览器。
   */
  async buildStartPageUrl(profile, root, browserName, extensionCount) {
    let pageNetwork = this.networkInfo.get(profile.id) || null;
    // 启动前尽量补全出口信息，启动页打开即可显示 IP（直连/代理同理）
    const hasProxy = profile.proxy && !/^(direct|offline|none)$/i.test(String(profile.proxy));
    if (!pageNetwork?.ip) {
      try {
        if (hasProxy) {
          pageNetwork = await this.checkProxy(profile);
        } else {
          pageNetwork = await lookupDirectCountry();
          if (pageNetwork) {
            pageNetwork = { ...pageNetwork, protocol: 'direct' };
            this.networkInfo.set(profile.id, pageNetwork);
          }
        }
      } catch (_) {
        pageNetwork = this.networkInfo.get(profile.id) || null;
      }
    }
    const timezone = profile.exitTimezone
      || pageNetwork?.timezone
      || (profile.privacy?.timezoneMode === 'custom' ? profile.privacy.timezone : '')
      || '';
    const fpForStart = (() => {
      try {
        return buildFingerprint({
          ...profile,
          kernelVersion: this.kernelStatus()?.kernel?.version || profile.kernelVersion,
          exitTimezone: timezone,
          exitLatitude: pageNetwork?.latitude ?? profile.exitLatitude,
          exitLongitude: pageNetwork?.longitude ?? profile.exitLongitude,
          engine: this,
        }, { engine: this });
      } catch (_) {
        return null;
      }
    })();
    const uaFromFp = fpForStart?.userAgent || profile.userAgent || '';
    try {
      const server = await this.ensureStartPage();
      const url = server.registerSession({
        ...profile,
        exitTimezone: timezone,
        exitIp: pageNetwork?.ip || profile.exitIp || '',
        exitCountryCode: pageNetwork?.countryCode || profile.exitCountryCode || '',
        userAgent: profile.userAgent || uaFromFp,
        group_name: profile.group_name || profile.groupName || '',
        privacy: {
          ...(profile.privacy || {}),
          // Prefer resolved fingerprint surfaces for welcome-page expected checks
          fingerprint: {
            ...(profile.privacy?.fingerprint || {}),
            hardwareConcurrency: fpForStart?.hardwareConcurrency ?? profile.privacy?.fingerprint?.hardwareConcurrency,
            deviceMemory: fpForStart?.deviceMemory ?? profile.privacy?.fingerprint?.deviceMemory,
          },
        },
      }, {
        timezone,
        network: pageNetwork,
        userAgent: profile.userAgent || uaFromFp,
        group_name: profile.group_name || profile.groupName || '',
        browserName,
        extensionCount,
        time: Math.floor(Date.now() / 1000),
        expectedFingerprint: fpForStart ? {
          language: (fpForStart.languages && fpForStart.languages[0]) || profile.language || '',
          userAgent: fpForStart.userAgent || uaFromFp,
          platform: fpForStart.platform || '',
          timezone,
          screenWidth: fpForStart.screen?.width || Number(profile.width) || null,
          screenHeight: fpForStart.screen?.height || Number(profile.height) || null,
          webrtc: String(profile.privacy?.webrtc || ''),
          canvas: String(fpForStart.canvas?.mode || profile.privacy?.canvas || ''),
          webgl: String(fpForStart.webgl?.mode || profile.privacy?.webgl || ''),
          webglVendor: fpForStart.webgl?.vendor || '',
          webglRenderer: fpForStart.webgl?.renderer || '',
          audio: String(fpForStart.audio?.mode || profile.privacy?.audio || ''),
          hardwareConcurrency: fpForStart.hardwareConcurrency,
          deviceMemory: fpForStart.deviceMemory,
        } : undefined,
      });
      await fsp.writeFile(
        path.join(root, 'openbrowser-start.url.txt'),
        url + '\n# OpenBrowser 原生启动页（非其它软件）\n',
        'utf8'
      ).catch(() => {});
      return url;
    } catch (error) {
      // 最后回退：写本地 HTML，仍标 OpenBrowser 原生
      const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
      const number = escape(profile.number || profile.name || profile.id);
      const name = escape(profile.name || number);
      const ip = escape(pageNetwork?.ip || profile.exitIp || '未检测');
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="openbrowser-native" content="1"><title>环境 ${number}</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#12141a;color:#e8eaf0;display:grid;place-items:center;min-height:100vh}
.card{width:min(720px,94vw);background:#1c1f28;border-radius:14px;overflow:hidden;border:1px solid #2a3040;box-shadow:0 20px 50px rgba(0,0,0,.35)}
.brand{display:flex;align-items:center;gap:14px;padding:22px 22px 8px}
.badge{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;font-size:22px;font-weight:800;color:#fff;background:linear-gradient(145deg,#2563eb,#1d4ed8)}
.head{background:linear-gradient(90deg,#1e3a5f,#243b55);color:#fff;text-align:center;padding:28px 16px;font-size:28px;font-weight:600;letter-spacing:.02em}
.body{padding:18px 22px 24px;line-height:1.8}.k{color:#8b93a7;display:inline-block;width:88px;text-align:right;margin-right:12px}</style></head>
<body><div class="card">
<div class="brand"><div class="badge">${number}</div><div><div style="font-size:18px;font-weight:700">环境 ${number}</div><div style="color:#8b93a7;font-size:12px">OpenBrowser · 本地环境标识</div></div></div>
<div class="head">${ip}</div><div class="body">
<div><span class="k">环境</span>环境 ${number}</div>
<div><span class="k">窗口名称</span>${name}</div>
<div><span class="k">说明</span>启动页服务异常：${escape(error.message)}（仍为 OpenBrowser 本地页）</div>
</div></div></body></html>`;
      const file = path.join(root, 'openbrowser-start.html');
      await fsp.writeFile(file, html, 'utf8');
      return toFileUrl(file);
    }
  }

  assignedExtensions(profileId) {
    const ids = this.assignments.get(profileId) || new Set();
    return [...ids].map((id) => this.extensions.get(id)).filter((item) => item && fs.existsSync(item.path));
  }

  async markProfileCleanExit(root) {
    const file = path.join(root, 'Default', 'Preferences');
    try {
      const prefs = JSON.parse(await fsp.readFile(file, 'utf8')); prefs.profile ||= {};
      prefs.profile.exit_type = 'Normal'; prefs.profile.exited_cleanly = true;
      await fsp.writeFile(file, JSON.stringify(prefs), 'utf8');
    } catch (_) {}
  }

  startNativeProfileMarker(pid, profileId) {
    if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
    const executable = path.join(__dirname, 'native-profile-marker.exe'); if (!fs.existsSync(executable)) return null;
    try { return spawn(executable, [String(pid), String(profileId)], { windowsHide: true, stdio: 'ignore' }); } catch (_) { return null; }
  }

  clearRunningWatch(item) {
    if (!item) return;
    if (item.watchTimer) {
      clearTimeout(item.watchTimer);
      item.watchTimer = null;
    }
    item.watchEmptyTicks = 0;
    item.watchDeadTicks = 0;
  }

  /**
   * Watch launched browser: user clicking window X often leaves Chrome helpers alive
   * or never fires child 'exit'. Poll CDP — if port dies or all pages are gone, stop env.
   */
  startRunningWatch(item) {
    if (!item || item.watchTimer) return;
    const profileId = item.profile?.id;
    const tick = async () => {
      item.watchTimer = null;
      if (item.cleanedUp || item.stopping || !this.running.has(profileId)) return;
      let pageCount = -1;
      let cdpAlive = false;
      let processAlive = true;
      if (item.pid) {
        try {
          process.kill(item.pid, 0);
        } catch (error) {
          // Windows: EPERM/EACCES means the PID still exists but is not signalable — keep watching.
          processAlive = Boolean(error && (error.code === 'EPERM' || error.code === 'EACCES'));
        }
      }
      try {
        // /json/version proves browser process still exposes CDP
        await cdp.json(`http://127.0.0.1:${item.port}/json/version`);
        cdpAlive = true;
        const pages = await cdp.tabs(item.port).catch(() => []);
        pageCount = Array.isArray(pages) ? pages.length : 0;
      } catch (_) {
        cdpAlive = false;
      }

      // Stop may have started while the CDP probes were in flight. Never let a
      // stale watcher callback act on, or reschedule itself for, a torn-down item.
      if (item.cleanedUp || item.stopping || this.running.get(profileId) !== item) return;

      if (!processAlive || !cdpAlive) {
        item.watchDeadTicks = (item.watchDeadTicks || 0) + 1;
        item.watchEmptyTicks = 0;
        // pid gone: stop immediately; CDP flaky: need 2 consecutive fails
        if (!processAlive || item.watchDeadTicks >= 2) {
          this.handleBrowserGone(profileId, item, processAlive ? 'cdp-dead' : 'process-exit', {
            kill: true,
            waitForExit: true,
          }).catch((error) => this.emit({ type: 'sync-error', action: 'watch-cleanup', id: profileId, message: error.message }));
          return;
        }
      } else {
        item.watchDeadTicks = 0;
        // All windows closed (X on last window): no page targets remain
        if (pageCount === 0) {
          item.watchEmptyTicks = (item.watchEmptyTicks || 0) + 1;
          if (item.watchEmptyTicks >= 2) {
            // Gracefully stop environment so UI matches closed browser
            this.stop(profileId).catch((error) => {
              this.emit({ type: 'sync-error', action: 'auto-stop-empty', id: profileId, message: error.message });
              this.handleBrowserGone(profileId, item, 'empty-windows', {
                kill: true,
                waitForExit: true,
              }).catch((error) => this.emit({ type: 'sync-error', action: 'auto-stop-empty-cleanup', id: profileId, message: error.message }));
            });
            return;
          }
        } else {
          item.watchEmptyTicks = 0;
          // New tabs must receive the same fingerprint inject as the launch tab.
          // Soft-fail: never throw out of the watch loop (would spam Uncaught).
          if (item.fingerprint && item.profile && !item.fpEnsureBusy) {
            item.fpEnsureBusy = true;
            const reFp = item.nativeKernelFingerprint
              ? fingerprintForNativeKernelInject(item.fingerprint)
              : item.fingerprint;
            this.applyRuntimeSettings(item.port, item.profile, reFp, {
              appliedTargetIds: item.fpAppliedTargets || new Set(),
              appliedFingerprintHash: item.fpAppliedHash,
              trackOn: item,
              phase: 'watch-ensure',
            }).catch((error) => {
              item.cdpError = `fingerprint injection failed: ${error.message}`;
              this.emit({
                type: 'fingerprint-injection-failed',
                id: profileId,
                message: error.message,
              });
            }).finally(() => { item.fpEnsureBusy = false; });
          }
        }
      }
      // 2.4s is enough for new-tab FP inject without burning CDP every 1.2s across fleets.
      if (!item.cleanedUp && !item.stopping && this.running.get(profileId) === item) {
        item.watchTimer = setTimeout(tick, 2400);
      }
    };
    // Delay first check so startup tabs can settle
    item.watchTimer = setTimeout(tick, 2500);
  }

  waitForChildExit(child, timeout = 3000) {
    if (isChildExited(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener?.('exit', onExit);
        child.removeListener?.('close', onExit);
        resolve(value);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(isChildExited(child)), timeout);
      child.once?.('exit', onExit);
      child.once?.('close', onExit);
    });
  }

  async drainProfileHelpers(root) {
    if (!root) return { known: true, pids: [], attempts: 0, timedOut: false };
    return isolation.drainProcessesUsingProfile(root, {
      attempts: HELPER_CLEANUP_ATTEMPTS,
      delayMs: HELPER_CLEANUP_DELAY_MS,
      timeoutMs: HELPER_CLEANUP_TIMEOUT_MS,
    });
  }

  cleanupRunningItem(profileId, item, options = {}) {
    if (!item) return Promise.resolve({ id: profileId, running: false });
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) return item.cleanupPromise;

    const reason = String(options.reason || 'browser-gone');
    const wasStopping = Boolean(item.stopping);
    const cleanup = async () => {
      // Mark first so the watcher and any late startup continuation stop touching
      // a browser whose ownership is already being torn down. Keep `running` until
      // all external resources have been released; start() waits on `stopping`.
      item.cleanupState = 'cleaning';
      item.cleanupAttempts = (item.cleanupAttempts || 0) + 1;
      item.cleanedUp = false;
      item.stopping = true;
      this.clearRunningWatch(item);
      if (item.cookieRobot) {
        try { item.cookieRobot.stop(); } catch (_) {}
        item.cookieRobot = null;
      }
      item.workerFingerprintConnection?.close();
      item.workerFingerprintConnection = null;

      if (options.kill && !isChildExited(item.child) && item.pid) {
        await killProcessTree(item.pid, managedBrowserKillOptions(item, item.root)).catch(() => {});
      }
      if (options.waitForExit) {
        let exited = await this.waitForChildExit(item.child, Number(options.exitTimeout) || 6500);
        // A failed first kill must not release the profile lock while Chromium
        // still owns the profile. Retry the bounded kill/wait sequence once.
        if (!exited && !isChildExited(item.child) && item.pid) {
          await killProcessTree(item.pid, managedBrowserKillOptions(item, item.root)).catch(() => {});
          exited = await this.waitForChildExit(item.child, 2500);
        }
        item.childExitState = { ...(item.childExitState || {}), exited, code: item.child?.exitCode ?? null, signal: item.child?.signalCode || null };
        if (!exited) {
          // Fail closed: a live child may still own SQLite/LevelDB/profile locks.
          // Release auxiliary handles, but never release the profile lock or delete
          // the running item until a later cleanup attempt confirms child exit.
          try { item.cdpConnection?.close?.(); } catch (_) {}
          if (item.markerProcess && !item.markerProcess.killed) {
            try { item.markerProcess.kill(); } catch (_) {}
          }
          // Do not close proxyForwarder while child has not exited to avoid network leak to host
          stopIpcStubForWindow(item.kernelWindowName);
          item.cleanupFailed = true;
          item.cleanupState = 'blocked';
          const failure = new Error(`Browser child exit was not confirmed for profile ${profileId}; cleanup is fail-closed`);
          failure.code = 'BROWSER_EXIT_UNCONFIRMED';
          item.cleanupError = failure;
          throw failure;
        }
      }

      // The tracked browser process can exit before Chromium's renderer/GPU
      // helpers. Re-scan the exact user-data-dir and terminate only those
      // helpers before releasing the profile lock.
      if (item.root && isChildExited(item.child)) {
        let helperDrain = await this.drainProfileHelpers(item.root);
        if (!helperDrain.known || helperDrain.pids.length) {
          if (helperDrain.pids?.length) {
            await isolation.terminateProcessIds?.(helperDrain.pids);
            helperDrain = await this.drainProfileHelpers(item.root);
          }
        }
        if (!helperDrain.known || helperDrain.pids.length) {
          try {
            const remaining = scanProcessesUsingProfile(item.root);
            if (remaining?.pids?.length) {
              for (const p of remaining.pids) {
                if (p && p !== process.pid) {
                  try {
                    if (process.platform === 'win32') {
                      require('child_process').execFileSync('taskkill.exe', ['/PID', String(p), '/T', '/F'], { windowsHide: true, timeout: 3000 });
                    } else {
                      process.kill(p, 'SIGKILL');
                    }
                  } catch (_) {}
                }
              }
            }
          } catch (_) {}
          helperDrain = await this.drainProfileHelpers(item.root);
        }
        if (item.root) {
          await removeSingletonFiles(item.root, { attempts: 6, delayMs: 40 });
        }
        const activeHelperPids = (helperDrain.pids || []).filter(isPidAlive);
        if (activeHelperPids.length > 0) {
          const failure = new Error(`Chromium helper exit was not confirmed for profile ${profileId}; cleanup is fail-closed`);
          failure.code = 'BROWSER_HELPERS_EXIT_UNCONFIRMED';
          failure.pids = activeHelperPids;
          item.cleanupFailed = true;
          item.cleanupState = 'blocked';
          item.cleanupError = failure;
          throw failure;
        }
      }

      try { item.cdpConnection?.close?.(); } catch (_) {}
      if (item.markerProcess && !item.markerProcess.killed) {
        try { item.markerProcess.kill(); } catch (_) {}
      }
      await item.proxyForwarder?.close().catch(() => {});
      stopIpcStubForWindow(item.kernelWindowName);
      const lockReleased = await releaseProfileLock(item.root, item.profileLock).catch(() => false);
      if (!lockReleased && item.profileLock && fs.existsSync(lockPath(item.root))) {
        if (!options.ignoreForeignLock) {
          item.cleanupFailed = true;
          item.cleanupState = 'blocked';
          const failure = new Error(`Profile lock release failed for profile ${profileId}; cleanup is fail-closed`);
          failure.code = 'PROFILE_LOCK_RELEASE_FAILED';
          item.cleanupError = failure;
          throw failure;
        }
      }
      // Existing behavior intentionally marks the profile clean after watchdog
      // cleanup as well, preventing Chromium's restore bubble on the next launch.
      if (options.markCleanExit !== false) await this.markProfileCleanExit(item.root).catch(() => {});

      if (this.running.get(profileId) === item) this.running.delete(profileId);
      item.cleanupFailed = false;
      item.cleanupState = 'cleaned';
      item.cleanupError = null;
      item.cleanedUp = true;
      item.stopping = false;
      const live = this.profiles.get(profileId) || item.profile;
      const error = options.error === undefined ? null : (options.error || null);
      const currentItem = this.running.get(profileId);
      const mayEmitForGeneration = !currentItem || currentItem === item;
      if (mayEmitForGeneration && options.emitStatus !== false && !item.statusEmitted) {
        item.statusEmitted = true;
        this.emit({ type: 'status', id: profileId, running: false, stopping: false, error, reason });
      }
      if (mayEmitForGeneration && options.emitProfileClosed && live?.advanced?.cloudBackup && !wasStopping && !item.profileClosedEmitted) {
        item.profileClosedEmitted = true;
        this.emit({
          type: 'profile-closed',
          id: profileId,
          cloudBackup: true,
          cookieExported: false,
          profile: live,
          reason,
        });
      }
      return { id: profileId, running: false, reason };
    };

    const cleanupPromise = cleanup();
    cleanupPromise.lifecycleItem = item;
    cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
    cleanupPromise.lifecycleSettled = false;
    item.cleanupPromise = cleanupPromise;
    cleanupPromise.then(
      () => {
        cleanupPromise.lifecycleSettled = true;
        if (item.cleanupPromise === cleanupPromise) item.cleanupPromise = null;
      },
      (error) => {
        cleanupPromise.lifecycleSettled = true;
        // Keep the running item and lock visible, but allow an explicit retry after
        // the child eventually exits instead of memoizing a rejected promise forever.
        item.cleanupFailed = true;
        item.cleanupState = 'blocked';
        item.cleanupError = error;
        if (item.cleanupPromise === cleanupPromise) item.cleanupPromise = null;
      },
    );
    return cleanupPromise;
  }

  /**
   * Clean resources acquired before a running item is published. Startup can
   * fail after Chromium has spawned but before the item has enough state for
   * cleanupRunningItem(); keep this path idempotent and use the same bounded
   * close/kill/wait ordering on every failure branch.
   */
  cleanupStartupResources(resources = {}) {
    if (resources.cleanupPromise) return resources.cleanupPromise;
    const cleanup = async () => {
      const child = resources.child;
      const connection = resources.connection;
      let exited = isChildExited(child);

      if (connection && !exited) {
        try {
          await Promise.race([
            (async () => {
              try {
                await connection.command?.('Browser.close', {}, { timeout: 5000 });
              } catch (_) {}
            })(),
            new Promise((resolve) => {
              const timer = setTimeout(resolve, 1800);
              timer.unref?.();
            }),
          ]);
        } catch (_) {}
      }

      if (child) {
        exited = exited || await this.waitForChildExit(child, 2500);
        if (!exited && !isChildExited(child) && child.pid) {
          await killProcessTree(child.pid, managedBrowserKillOptions(
            resources.browser,
            resources.root,
            resources.launchBinary,
          )).catch(() => {});
          exited = await this.waitForChildExit(child, 2500);
        }
      }

      try { connection?.close?.(); } catch (_) {}
      if (resources.markerProcess && !resources.markerProcess.killed) {
        try { resources.markerProcess.kill(); } catch (_) {}
      }
      if (child && !exited) {
        // Preserve routing and the lock while the process may still use them.
        return { exited: false, lockReleased: false, cleanupBlocked: true, forwarderRetained: true };
      }
      if (resources.root) {
        const helperDrain = await this.drainProfileHelpers(resources.root);
        if (!helperDrain.known || helperDrain.pids.length) {
          // Unknown scans and surviving helpers are unsafe alike: keep the lock, Singleton files and forwarder until a later attempt proves the profile unused.
          return {
            exited: false,
            lockReleased: false,
            cleanupBlocked: true,
            helperPids: helperDrain.pids,
            scanUnknown: !helperDrain.known,
            forwarderRetained: true,
          };
        }
        await removeSingletonFiles(resources.root, { attempts: 6, delayMs: 40 });
      }
      // Child and helpers are gone; preserve nothing further, so the tunnel may close now.
      await resources.proxyForwarder?.close().catch(() => {});
      stopIpcStubForWindow(resources.kernelWindowName);
      if (resources.profileLock && resources.root) {
        const released = await releaseProfileLock(resources.root, resources.profileLock).catch(() => false);
        const lockStillPresent = fs.existsSync(lockPath(resources.root));
        if (!released && lockStillPresent) {
          return { exited: false, lockReleased: false, cleanupBlocked: true };
        }
        return { exited, lockReleased: !lockStillPresent };
      }
      return { exited, lockReleased: true };
    };
    const cleanupPromise = cleanup();
    resources.cleanupPromise = cleanupPromise;
    // A blocked or failed attempt must stay retryable; a successful cleanup stays cached for idempotency.
    cleanupPromise.then(
      (result) => {
        if (resources.cleanupPromise === cleanupPromise && result?.cleanupBlocked) {
          resources.cleanupPromise = null;
        }
      },
      () => {
        if (resources.cleanupPromise === cleanupPromise) resources.cleanupPromise = null;
      },
    );
    return cleanupPromise;
  }

  handleBrowserGone(profileId, item, reason = 'browser-gone', options = {}) {
    if (profileId) this.resetFingerprintVerificationFailures(profileId);
    if (!item) return Promise.resolve({ id: profileId, running: false });
    const pending = this.stopping.get(profileId);
    if (pending?.lifecycleSettled && this.stopping.get(profileId) === pending) this.stopping.delete(profileId);
    const activePending = this.stopping.get(profileId);
    if (activePending && (!activePending.lifecycleItem || activePending.lifecycleItem === item)) return activePending;
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) return item.cleanupPromise;

    const current = this.running.get(profileId);
    const latestGeneration = Math.max(
      Number(this.lifecycleGenerations?.get(profileId)) || 0,
      Number(this.starting.get(profileId)?.lifecycleGeneration) || 0,
      Number(current?.lifecycleGeneration) || 0,
      Number(activePending?.lifecycleGeneration) || 0,
    );
    const staleGeneration = Number(item.lifecycleGeneration) > 0
      && latestGeneration > Number(item.lifecycleGeneration);
    if (staleGeneration || (current && current !== item) || (activePending && activePending.lifecycleItem && activePending.lifecycleItem !== item)) {
      // A late exit/error from an older generation must never replace the stop
      // barrier or status of the current browser generation.
      return this.cleanupRunningItem(profileId, item, {
        reason,
        expected: true,
        error: null,
        kill: options.kill !== false,
        waitForExit: options.waitForExit !== false,
        exitTimeout: options.exitTimeout,
        // A replacement generation may already be preparing the same profile.
        // Do not rewrite its Preferences from an old process callback.
        markCleanExit: false,
        emitStatus: false,
        emitProfileClosed: false,
        ignoreForeignLock: Boolean(
          current
          && current !== item
          && current.profileLock
          && current.root
          && item.root
          && path.resolve(String(current.root || '')) === path.resolve(String(item.root || '')),
        ),
      });
    }

    const cleanupPromise = this.cleanupRunningItem(profileId, item, {
      reason,
      expected: options.expected !== undefined ? options.expected : item.stopping === true,
      error: options.error,
      kill: options.kill !== false,
      waitForExit: options.waitForExit !== false,
      exitTimeout: options.exitTimeout,
      markCleanExit: options.markCleanExit,
      emitProfileClosed: options.emitProfileClosed !== false,
    });
    cleanupPromise.lifecycleItem = item;
    cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
    this.stopping.set(profileId, cleanupPromise);
    cleanupPromise.finally(() => {
      if (this.stopping.get(profileId) === cleanupPromise) this.stopping.delete(profileId);
    }).catch(() => {});
    return cleanupPromise;
  }

  async waitForPort(root, timeout = 30000, child = null) {
    const file = path.join(root, 'DevToolsActivePort');
    const started = Date.now();
    // Do not delete DevToolsActivePort here — cleared before spawn; post-spawn delete races Chromium.
    const assertChildAlive = () => {
      if (child?._startupDiagnostic?.spawnError) {
        throw new Error(`Browser process could not start: ${child._startupDiagnostic.spawnError}`);
      }
      if (child && isChildExited(child)) {
        throw new Error(formatBrowserStartupError(
          `Browser exited before CDP was ready (code ${child.exitCode}${child.signalCode ? ', signal ' + child.signalCode : ''})`,
          child,
          child._startupDiagnostic,
        ));
      }
    };
    const tryReadPort = async () => {
      try {
        const content = await fsp.readFile(file, 'utf8');
        const port = Number(content.split(/\r?\n/)[0]);
        if (Number.isInteger(port) && port > 0) {
          try {
            await cdp.json(`http://127.0.0.1:${port}/json/version`);
            return port;
          } catch (_) {
            // File is written slightly before the DevTools endpoint answers. Measured on a
            // real launch that gap is ~600ms of Chromium coming up, not idle polling — a
            // tighter retry loop here was tried and bought nothing, so keep it simple.
          }
        }
      } catch (_) {}
      return 0;
    };
    // Event-driven fast path: watch the profile dir so we react ~1 tick after Chromium
    // writes DevToolsActivePort, instead of waiting out a fixed 200ms poll. Polling stays
    // as the fallback — fs.watch is unreliable on some network/virtual filesystems and
    // platforms, so a watcher failure just degrades to the (slightly tighter) poll.
    let watcher = null;
    let wake = null;
    try { watcher = fs.watch(root, () => { const w = wake; if (w) w(); }); } catch (_) { watcher = null; }
    try {
      assertChildAlive();
      let port = await tryReadPort();
      if (port) return port;
      while (Date.now() - started < timeout) {
        assertChildAlive();
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; wake = null; clearTimeout(timer); resolve(); };
          wake = finish;
          // Backstop timeout: short when watching (event does the real work), tighter than
          // the old 200ms when we have no watcher to lean on.
          const timer = setTimeout(finish, watcher ? 250 : 120);
          if (timer.unref) timer.unref();
        });
        port = await tryReadPort();
        if (port) return port;
      }
    } finally {
      wake = null;
      try { watcher?.close(); } catch (_) {}
    }
    let hint = '';
    try {
      if (child && child.exitCode !== null) hint = ` childExit=${child.exitCode}`;
      else if (child && child.pid) hint = ` childPid=${child.pid} still running`;
    } catch (_) {}
    throw new Error(formatBrowserStartupError(
      'Browser started but CDP port was not ready' + hint,
      child,
      child?._startupDiagnostic,
    ));
  }

  emitStartProgress(profileId, phase, percent, message = '') {
    this.emit({
      type: 'profile-start-progress',
      id: profileId,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
      message: message || '',
      starting: true,
      running: false,
    });
  }

  restoreStoredProxyCredentials(incoming, source = null) {
    if (!incoming || incoming.networkMode === 'direct' || incoming.proxyId) return incoming;
    if (String(source?.proxyAuthAction ?? source?.proxy_auth_action ?? '').trim().toLowerCase() === 'clear') {
      return incoming;
    }
    const previous = this.profiles.get(incoming.id);
    if (!previous) return incoming;
    const nextProxy = String(incoming.proxy || '');
    const prevProxy = String(previous.proxy || '');
    const nextHasAuth = proxyHasCredentials(nextProxy);
    const prevHasAuth = proxyHasCredentials(prevProxy);
    if (!prevHasAuth || nextHasAuth) return incoming;
    if (sameProxyEndpoint(prevProxy, nextProxy)) {
      return this.sanitizeProfile({ ...incoming, networkMode: 'proxy', proxy: prevProxy });
    }
    return incoming;
  }

  nextLifecycleGeneration(id) {
    if (!this.lifecycleGenerations) this.lifecycleGenerations = new Map();
    const next = (Number(this.lifecycleGenerations.get(id)) || 0) + 1;
    this.lifecycleGenerations.set(id, next);
    return next;
  }

  requestLifecycleStop(id, generation) {
    if (!this.lifecycleStopRequests) this.lifecycleStopRequests = new Map();
    this.lifecycleStopRequests.set(id, generation == null ? true : generation);
  }

  clearLifecycleStopRequest(id, generation) {
    if (!this.lifecycleStopRequests) return;
    if (generation === undefined) return;
    const requested = this.lifecycleStopRequests.get(id);
    if (requested === generation || (generation === null && requested === true)) {
      this.lifecycleStopRequests.delete(id);
    }
  }

  isLifecycleStopRequested(id, generation) {
    const requested = this.lifecycleStopRequests?.get(id);
    return requested === true || requested === generation;
  }

  assertStartGenerationActive(id, generation) {
    if (this.stopAllInProgress || this.isLifecycleStopRequested(id, generation)) {
      const error = new Error(`Browser start was cancelled for profile ${id}`);
      error.code = 'BROWSER_START_CANCELLED';
      throw error;
    }
  }

  retainBlockedStartup(profile, resources, cause, generation, cleanupResult = {}) {
    const current = this.running.get(profile.id);
    if (current) return current;
    const error = new Error(`Browser startup cleanup is incomplete for profile ${profile.id}`);
    error.code = cleanupResult.helperPids?.length
      ? 'BROWSER_HELPERS_EXIT_UNCONFIRMED'
      : 'BROWSER_EXIT_UNCONFIRMED';
    error.cause = cause;
    error.pids = cleanupResult.helperPids || [];
    const item = {
      child: resources.child || null,
      cdpConnection: resources.connection || null,
      proxyForwarder: resources.proxyForwarder || null,
      markerProcess: resources.markerProcess || null,
      profileLock: resources.profileLock || null,
      pid: resources.child?.pid || null,
      browser: resources.browser || null,
      root: resources.root || null,
      profile,
      port: null,
      launchBinary: resources.launchBinary || null,
      kernelWindowName: resources.kernelWindowName || null,
      childExitState: {
        exited: isChildExited(resources.child),
        code: resources.child?.exitCode ?? null,
        signal: resources.child?.signalCode || null,
        error: null,
      },
      lifecycleGeneration: generation,
      cleanupState: 'blocked',
      cleanupAttempts: 1,
      cleanedUp: false,
      cleanupFailed: true,
      cleanupError: error,
      stopping: true,
      cleanupPromise: null,
      statusEmitted: false,
      profileClosedEmitted: false,
      extensions: [],
      loadedExtensions: [],
    };
    this.running.set(profile.id, item);
    return item;
  }

  async start(raw) {
    const candidate = this.restoreStoredProxyCredentials(
      this.resolveStoredProxyProfile(this.sanitizeProfile(raw)),
      raw,
    );
    const id = candidate.id;
    let waitedForDelete = false;
    while (this._deletingProfileIds?.has(id)) {
      waitedForDelete = true;
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    if (waitedForDelete) {
      const stillExists = this.profiles.has(id) || this._hasProfileInStoreSync(id);
      if (!stillExists) {
        const delErr = new Error(`Profile ${id} was deleted`);
        delErr.code = 'PROFILE_DELETED';
        throw delErr;
      }
    }
    const pendingStart = this.starting.get(id);
    if (pendingStart) return pendingStart;
    if (this.stopAllInProgress) {
      const error = new Error('Browser engine is stopping all environments');
      error.code = 'ENGINE_STOPPING';
      throw error;
    }

    const generation = this.nextLifecycleGeneration(id);
    const task = (async () => {
      const pendingStop = this.stopping.get(id);
      if (pendingStop) await pendingStop.catch(() => {});
      this.assertStartGenerationActive(id, generation);

      let afterStop = this.running.get(id);
      if (afterStop && (afterStop.cleanupFailed || afterStop.cleanedUp || afterStop.stopping)) {
        if (!afterStop.cleanupFailed) {
          await this.stopRunningItem(id, afterStop).catch(() => {});
          afterStop = this.running.get(id);
        }
      }
      if (afterStop && (afterStop.cleanupFailed || afterStop.cleanedUp || afterStop.stopping)) {
        let numericPid = Number(afterStop.pid);
        let childDead = afterStop.child
          ? isChildExited(afterStop.child)
          : (numericPid > 0 ? !isPidAlive(numericPid) : true);
        let helpers = scanProcessesUsingProfile(afterStop.root || '').pids;
        if (!childDead || helpers.length) {
          if (!childDead && numericPid > 0) {
            await killProcessTree(numericPid, managedBrowserKillOptions(afterStop, afterStop.root)).catch(() => {});
          }
          for (const helperPid of helpers) {
            if (helperPid && helperPid !== process.pid) {
              await killProcessTree(helperPid, { force: true }).catch(() => {});
            }
          }
          childDead = afterStop.child
            ? isChildExited(afterStop.child)
            : (numericPid > 0 ? !isPidAlive(numericPid) : true);
          helpers = scanProcessesUsingProfile(afterStop.root || '').pids;
          if (!childDead || helpers.length) {
            if (numericPid > 0 && isPidAlive(numericPid)) {
              try { process.kill(numericPid, 'SIGKILL'); } catch (_) {}
            }
            for (const helperPid of helpers) {
              try { if (helperPid !== process.pid) process.kill(helperPid, 'SIGKILL'); } catch (_) {}
            }
          }
        }
        childDead = afterStop.child
          ? isChildExited(afterStop.child)
          : (numericPid > 0 ? !isPidAlive(numericPid) : true);
        helpers = scanProcessesUsingProfile(afterStop.root || '').pids;
        if (!childDead) {
          throw afterStop.cleanupError || Object.assign(
            new Error(`Browser environment ${id} is still stopping; child exit has not been confirmed`),
            { code: 'BROWSER_EXIT_UNCONFIRMED' },
          );
        }
        // A dead browser is not enough: Chromium helpers can still hold the profile and proxy tunnel, so require a known, empty drain.
        const helperDrain = afterStop.root
          ? await this.drainProfileHelpers(afterStop.root)
          : { known: true, pids: [] };
        const liveHelpers = (helperDrain.pids || []).filter(isPidAlive);
        if (!helperDrain.known || liveHelpers.length) {
          const failure = Object.assign(
            new Error(`Browser environment ${id} still has unconfirmed helpers; refusing to start a replacement`),
            {
              code: 'BROWSER_HELPERS_EXIT_UNCONFIRMED',
              pids: liveHelpers,
              scanKnown: Boolean(helperDrain.known),
            },
          );
          afterStop.cleanupFailed = true;
          afterStop.cleanupState = 'blocked';
          afterStop.cleanupError = failure;
          throw failure;
        }
        if (afterStop.root) {
          await removeSingletonFiles(afterStop.root, { attempts: 8, delayMs: 40 });
        }
        try { afterStop.cdpConnection?.close?.(); } catch (_) {}
        if (afterStop.proxyForwarder) {
          try { await afterStop.proxyForwarder.close?.(); } catch (_) {}
        }
        if (afterStop.profileLock && afterStop.root) {
          await releaseProfileLock(afterStop.root, afterStop.profileLock).catch(() => {});
        }
        this.running.delete(id);
        afterStop = null;
      }
      if (afterStop) return this.publicRunning(id);
      this.assertStartGenerationActive(id, generation);
      return this._start(candidate, generation);
    })();
    task.lifecycleGeneration = generation;
    this.starting.set(id, task);
    try {
      return await task;
    } finally {
      if (this.starting.get(id) === task) this.starting.delete(id);
    }
  }

  async _start(raw, lifecycleGeneration = null) {
    // let: language/timezone resolution reassigns profile via applyResolvedLocale
    // start() already applied redaction recovery exactly once. Repeating it here
    // would undo an explicit proxyAuthAction=clear before launch.
    let profile = this.resolveStoredProxyProfile(this.sanitizeProfile(raw));
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    if (this.running.has(profile.id)) {
      this.profiles.set(profile.id, profile);
      if (!profile.advanced.multiOpen) return this.publicRunning(profile.id);
      return this.publicRunning(profile.id);
    }
    this.assertProxyConcurrencyAvailable(profile);
    const existedInStoreAtStart = this._hasProfileInStoreSync(profile.id);
    const releasePreStartLock = await this._acquireProfileStateLock();
    try {
      const startRecovery = await this._recoverDeleteStagingLeftoversImpl().catch((err) => {
        console.warn(`[BrowserEngine] Failed to recover delete staging leftovers before start: ${err?.message || err}`);
        return null;
      });
      if (startRecovery?.failedRestoreIds?.has(profile.id) || startRecovery?.unresolvedProfileIds?.has(profile.id)) {
        throw new Error(`Profile ${profile.id} has unrecovered staging data and cannot safely start`);
      }
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      if (this._deletingProfileIds?.has(profile.id)) {
        const delErr = new Error(`Profile ${profile.id} is being deleted`);
        delErr.code = 'PROFILE_DELETING';
        throw delErr;
      }
      if (existedInStoreAtStart && !this._hasProfileInStoreSync(profile.id)) {
        const delErr = new Error(`Profile ${profile.id} was deleted`);
        delErr.code = 'PROFILE_DELETED';
        throw delErr;
      }
      this.profiles.set(profile.id, profile);
    } finally {
      releasePreStartLock();
    }
    // Surface cross-platform risks (Windows MAX_PATH on a deep data root, missing env,
    // Linux sandbox, …) once — turns silent per-platform breakage into an actionable event.
    if (!this._platformPreflightDone) {
      this._platformPreflightDone = true;
      try {
        const preflight = this.platformPreflightReport();
        if (preflight.warnings.length) this.emit({ type: 'platform-preflight', ok: preflight.ok, warnings: preflight.warnings });
      } catch (_) {}
    }
    let currentStage = 'prepare';
    this.emitStartProgress(profile.id, 'prepare', 6, '正在准备环境…');
    // Hoisted so the outer catch can release these if start throws after they are
    // acquired. The profile lock is keyed on the live Electron pid, so a leaked lock
    // does NOT self-heal while the app runs — it blocks this environment (with a
    // misleading "Profile already running") until a full app restart.
    let root = null;
    let profileLock = null;
    let proxyForwarder = null;
    let kernelWindowName = null;
    let liveItem = null;
    // Also referenced from the catch blocks below, which cannot see try-block
    // consts. Keeping them (browser especially) inside the try made every start
    // failure surface as "ReferenceError: browser is not defined" instead of the
    // real error. Declare them here so the catches report the actual failure.
    let browser = null;
    let item = null;
    let restoreSession = false;
    let startUrl = null;
    let injectionFailed = false;
    const startupResources = {
      root: null,
      profileLock: null,
      proxyForwarder: null,
      kernelWindowName: null,
      browser: null,
      launchBinary: null,
      child: null,
      connection: null,
    };
    try {
      profile = await this.prepareProfileProxyForStart(profile);
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    if (this._deletingProfileIds?.has(profile.id)) {
      throw Object.assign(new Error(`Profile ${profile.id} is being deleted`), { code: 'PROFILE_DELETING' });
    }
    this.profiles.set(profile.id, profile);
    currentStage = 'proxy'; this.emitStartProgress(profile.id, 'proxy', 18, '正在检测代理与出口…');
    await this.ensureExitNetworkForLocale(profile).catch(() => {});
    profile = this.applyResolvedLocale(profile);
    const releasePersistLock = await this._acquireProfileStateLock();
    let crossPersistLock = null;
    try {
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      if (this._deletingProfileIds?.has(profile.id)) {
        throw Object.assign(new Error(`Profile ${profile.id} is being deleted`), { code: 'PROFILE_DELETING' });
      }
      if (this.profileDataRootPath) {
        crossPersistLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      }
      if (this.usingSqlite && this.sqliteStore) {
        if (!this.sqliteStore.isOpen) {
          throw new Error('SQLite store is not open');
        }
        if (existedInStoreAtStart && !this._hasProfileInStoreSync(profile.id)) {
          throw Object.assign(new Error(`Profile ${profile.id} was deleted`), { code: 'PROFILE_DELETED' });
        }
        this.profiles.set(profile.id, profile);
        // Persist only this single profile so stale in-memory entries from other profiles
        // deleted by concurrent processes are never resurrected.
        if (typeof this.sqliteStore.saveProfiles === 'function') {
          this.sqliteStore.saveProfiles([profile]);
        } else {
          await this.persist();
        }
      } else {
        await this._reloadJsonStateInLock();
        if (existedInStoreAtStart && !this.profiles.has(profile.id)) {
          throw Object.assign(new Error(`Profile ${profile.id} was deleted`), { code: 'PROFILE_DELETED' });
        }
        this.profiles.set(profile.id, profile);
        await this.persist();
        this._updateJsonRawHashSync();
      }
    } finally {
      await this._releaseCrossProcessDeleteLock(crossPersistLock).catch(() => {});
      releasePersistLock();
    }
    const extensions = this.assignedExtensions(profile.id);
    currentStage = 'kernel'; this.emitStartProgress(profile.id, 'kernel', 30, '正在准备浏览器内核…');
    if (!this.kernelStatus().installed && this.preferIndependentKernel) {
      // Resolve integrated seed only — never download a remote kernel at start time.
      await this.ensureKernelBootstrap();
    }
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    browser = this.chooseBrowser(profile);
    const releaseRootLock = await this._acquireProfileStateLock();
    let crossRootLock = null;
    try {
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      if (this._deletingProfileIds?.has(profile.id)) {
        throw Object.assign(new Error(`Profile ${profile.id} is being deleted`), { code: 'PROFILE_DELETING' });
      }
      if (existedInStoreAtStart && !this._hasProfileInStoreSync(profile.id)) {
        throw Object.assign(new Error(`Profile ${profile.id} was deleted`), { code: 'PROFILE_DELETED' });
      }
      const dataRootCheck = validateDataRootIsolationSecure(this.profileDataRootPath);
      if (!dataRootCheck.ok) throw new Error('Isolation error: ' + dataRootCheck.message);
      crossRootLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      const rootRecovery = await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true }).catch((err) => {
        console.warn(`[BrowserEngine] Failed to recover delete staging leftovers before creating root: ${err?.message || err}`);
        return null;
      });
      if (rootRecovery?.failedRestoreIds?.has(profile.id) || rootRecovery?.unresolvedProfileIds?.has(profile.id)) {
        throw new Error(`Profile ${profile.id} has unrecovered staging data and cannot safely start`);
      }
      if (existedInStoreAtStart && !this._hasProfileInStoreSync(profile.id)) {
        throw Object.assign(new Error(`Profile ${profile.id} was deleted`), { code: 'PROFILE_DELETED' });
      }
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      root = this.profileRoot(profile.id);
      startupResources.root = root;
      const rootCheck = await validateProfileRootSecure(this.profileDataRootPath, root, profile.id, { create: true });
      if (!rootCheck.ok) throw new Error('Isolation error: ' + rootCheck.message);
      profileLock = await acquireProfileLock(root, {
        profileId: profile.id,
        browser: browser.path,
        lifecycleGeneration,
      });
      startupResources.profileLock = profileLock;
    } finally {
      await this._releaseCrossProcessDeleteLock(crossRootLock).catch(() => {});
      releaseRootLock();
    }
    startupResources.lifecycleGeneration = lifecycleGeneration;
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    restoreSession = profile.advanced.tabMode === 'restore' || profile.advanced.restoreSession;
    // Parallelized (independent IO overlaps; Preferences writers stay serialized). See method.
    await this.prepareProfileFilesForStart(root, profile, restoreSession);
    await removeSingletonFiles(root, { attempts: 6, delayMs: 40 });
    const pageNetwork = this.networkInfo.get(profile.id) || {};
    const customStartUrls = this.resolveStartupUrls(profile);
    const infoStartUrl = profile.advanced.showInfoPage !== false
      ? await this.buildStartPageUrl(
        { ...profile, exitIp: pageNetwork.ip || profile.exitIp || '', title: profile.title || profile.name },
        root,
        browser.name,
        extensions.length
      )
      : null;
    startUrl = customStartUrls[0] || infoStartUrl;
    const proxyConfig = this.proxyConfig(profile.proxy);
    // Site-stability keeps static marks; refresh-on-start only when stability is off.
    const allowSeedRefresh = profile.privacy.refreshFingerprintOnStart && profile.privacy.stabilityMode === 'off';
    const fingerprint = buildFingerprint({
      ...profile,
      fingerprintLaunchSeed: allowSeedRefresh ? crypto.randomBytes(16).toString('hex') : '',
      kernelVersion: browser.version,
      exitTimezone: profile.exitTimezone || pageNetwork.timezone || '',
      exitLatitude: profile.exitLatitude ?? pageNetwork.latitude,
      exitLongitude: profile.exitLongitude ?? pageNetwork.longitude,
      engine: this,
    }, { engine: this });
    if (proxyConfig) {
      const meta = profile.proxyMeta || {};
      const major = Number(meta.tlsChromeMajor)
        || Number(fingerprint?.uaProfile?.chromeMajor)
        || Number(String(profile.userAgent || fingerprint?.userAgent || '').match(/Chrome\/(\d+)/)?.[1])
        || 0;
      proxyConfig.tlsProfile = {
        id: meta.tlsProfile || 'auto',
        chromeMajor: major || undefined,
      };
    }
    if (needsProxyBridge(proxyConfig)) {
      proxyForwarder = await startAuthenticatedProxy(proxyConfig, (value) => this.emit({ type: 'proxy-error', id: profile.id, code: value.code, message: value.message }));
      startupResources.proxyForwarder = proxyForwarder;
    }
    this.emitStartProgress(profile.id, 'configure', 48, '正在配置启动参数…');
    let args = [
      `--user-data-dir=${root}`,
      `--disk-cache-dir=${path.join(root, 'OpenBrowserCache')}`,
      `--crash-dumps-dir=${path.join(root, 'OpenBrowserCrashReports')}`,
      '--profile-directory=Default',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
      '--disable-session-crashed-bubble',
      '--disable-background-mode',
      '--enable-unsafe-extension-debugging',
      '--extensions-on-chrome-urls',
      '--enable-features=AutomaticFullscreenContentSetting,WindowPlacement,WindowManagement',
      '--disable-gesture-requirement-for-presentation',
      '--disable-fullscreen-low-power-mode',
      // Random loopback port only; never bind 0.0.0.0. Restrict CDP WebSocket origins
      // (was * — any local page that learns the port could attach and steal session).
      '--remote-debugging-port=0',
      '--remote-allow-origins=http://127.0.0.1,http://localhost',
    ];
    // Fingerprint chrome flags (UA / webrtc / webgl / lang / window-size)
    let hostScaleFactor = null;
    try {
      hostScaleFactor = this.getHostScaleFactor ? this.getHostScaleFactor() : null;
    } catch (_) {
      hostScaleFactor = null;
    }
    args = mergeFlags(args, chromeArgsForFingerprint(fingerprint, profile, { hostScaleFactor }), {
      listFlags: LIST_VALUE_FLAGS,
    });
    const langList = (Array.isArray(fingerprint?.languages) && fingerprint.languages.length)
      ? fingerprint.languages
      : (Array.isArray(profile?.languages) && profile.languages.length)
        ? profile.languages
        : profile?.language
          ? [profile.language]
          : [];
    if (langList.length && !args.some((a) => a.startsWith('--accept-lang='))) {
      args.push(`--accept-lang=${langList.join(',')}`);
    }
    // openbrowser-148: write profile/init.json so Framework native FP matches buildFingerprint
    let runtimeFingerprint = fingerprint;
    kernelWindowName = null;
    if (isOpenBrowser148(browser)) {
      try {
        const written = await writeOpenBrowserKernelInit(root, {
          fingerprint,
          profile,
          browserPath: browser.path,
          resourceRoots: [
            path.join(__dirname, 'kernels'),
            __dirname,
            path.join(this.app.getPath('userData'), 'kernels'),
          ],
        });
        kernelWindowName = written.windowName;
        startupResources.kernelWindowName = kernelWindowName;
        runtimeFingerprint = fingerprintForNativeKernelInject(fingerprint);
        this.emit({
          type: 'kernel-init-synced',
          id: profile.id,
          windowName: written.windowName,
          path: written.path,
        });
      } catch (error) {
        this.emit({
          type: 'sync-error',
          action: 'kernel-init-sync',
          id: profile.id,
          message: '内核 init 指纹同步失败：' + error.message,
        });
      }
    }
    if (!profile.advanced.allowSignin) args.push('--disable-sync');
    if (profile.privacy.webgpu === 'blocked') args.push('--disable-features=WebGPU');
    if (profile.advanced.blockImages) args.push('--blink-settings=imagesEnabled=false');
    if (profile.advanced.blockVideo || profile.advanced.blockSound) args.push('--autoplay-policy=user-gesture-required');
    else args.push('--autoplay-policy=no-user-gesture-required');
    if (profile.advanced.jsHeapMax) args.push('--js-flags=--max-old-space-size=8192');
    if (restoreSession) args.push('--restore-last-session');
    const disabledFeatures = [];
    // Authenticated proxies are exposed to Chrome through the local bridge. Everything else takes
    // the canonical endpoint from the parser, never from a pattern match on the raw string:
    // `socks5h://`, a `#remark` suffix or a trailing slash used to miss every branch and emit no
    // `--proxy-server` at all, which let Chromium resolve through the host's system proxy — a
    // real-IP leak behind a UI that still reported the configured proxy.
    let proxy = proxyForwarder ? proxyForwarder.url : chromeProxyEndpoint(profile.proxy);
    // systemProxy: off = 强制本机直连(不走系统代理)；use/global + Direct = 不传 --proxy-server（跟随系统路由）
    const sysMode = profile.proxyMeta?.systemProxy || 'global';
    if (profile.networkMode === 'proxy' && (!proxy || proxy === 'direct://')) {
      throw Object.assign(new Error('代理模式缺少有效路由，已停止启动'), { code: 'proxy-required' });
    }
    if (!proxy && sysMode === 'off') {
      proxy = 'direct://';
    }
    if (proxyConfig && !proxy && sysMode !== 'off') {
      // Fail closed rather than fall back to the host route. A profile that is configured with a
      // proxy must never quietly leave through the machine's own network.
      throw new Error('代理已配置但无法生成可用的浏览器代理端点，已按安全策略阻断启动以避免真实 IP 泄漏。');
    }
    if (proxy) {
      args.push(`--proxy-server=${proxy}`);
      // HTTP/SOCKS proxies are IPv4; disable IPv6 so Chrome cannot skip the proxy.
      if (!args.includes('--disable-ipv6')) args.push('--disable-ipv6');
      args = args.filter((arg) => !arg.startsWith('--force-webrtc-ip-handling-policy='));
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
      // 本机启动页必须直连，不走代理；可叠加用户直连白名单
      let bypass = '<-loopback>;127.0.0.1;localhost';
      if (profile.networkMode !== 'proxy' && profile.proxyMeta?.directBypass && profile.proxyMeta.bypassList) {
        const extra = String(profile.proxyMeta.bypassList).split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
        if (extra.length) bypass += ';' + extra.join(';');
      }
      const existingBypass = args.findIndex((a) => a.startsWith('--proxy-bypass-list='));
      if (existingBypass >= 0) args[existingBypass] = '--proxy-bypass-list=' + bypass;
      else args.push(`--proxy-bypass-list=${bypass}`);
    }
    // Startup URLs: do NOT put the OpenBrowser start page (or first custom URL) on the
    // CLI. The process would paint and run collectFingerprint before CDP inject.
    // Spawn on about:blank, inject via CDP, then keepDefaultTab navigates to startUrl.
    if (!restoreSession) {
      if (startUrl) args.push('about:blank');
      else if (customStartUrls.length) args.push('about:blank');
      for (const extra of customStartUrls.slice(1)) args.push(extra);
    }
    // Cross-platform process overhead reducers (safe for multi-profile fleets).
    // Applied for all envs — not only proxied ones — so Win/mac idle CPU stays low.
    const perfFlags = backgroundNetworkFlagsForProfile(profile);
    for (const flag of perfFlags) {
      if (!args.some((a) => a.split('=')[0] === flag.split('=')[0])) args.push(flag);
    }
    disabledFeatures.push(
      'OptimizationHints',
      'MediaRouter',
      'Translate',
      'AutofillServerCommunication',
      'NetworkPrediction',
      'InterestFeedContentSuggestions',
      'CalculateNativeWinOcclusion',
    );
    if (proxyConfig) {
      // Extra hardening when traffic already goes through a bridge.
      if (!args.includes('--disable-quic')) args.push('--disable-quic');
    }
    // Prefer process reuse when many profiles are open (lower RAM; still one renderer isolation base).
    if (!args.some((a) => a.startsWith('--renderer-process-limit='))) {
      args.push('--renderer-process-limit=4');
    }
    if (disabledFeatures.length) {
      // Appending without de-duplicating would repeat names already present
      // from either the base list or the fingerprint merge above.
      args = appendFlagValue(args, 'disable-features', disabledFeatures.join(','));
    }
    // Per-env marker extension: software logo + environment number (1, 2, …)
    const envNumber = normalizeEnvNumber(profile.number || profile.name || profile.id || '1');
    let markerExtensionPath = null;
    try {
      markerExtensionPath = await prepareMarkerExtension({
        profileId: profile.id,
        envNumber,
        userDataPath: this.app.getPath('userData'),
        templateDir: path.join(__dirname, 'bundled-extension'),
      });
    } catch (error) {
      this.emit({ type: 'sync-error', action: 'env-marker-icon', id: profile.id, message: error.message });
    }

    // --load-extension for assigned unpacked apps + env marker (Win/macOS)
    const loadPaths = extensions.map((entry) => entry.path).filter((p) => p && fs.existsSync(p));
    if (markerExtensionPath && fs.existsSync(markerExtensionPath) && !loadPaths.includes(markerExtensionPath)) {
      loadPaths.push(markerExtensionPath);
    }
    const finalArgs = loadPaths.length ? mergeLoadExtensionArgs(args, loadPaths) : args;
    // Never put --accept-terms-and-conditions on the long-lived browser spawn.
    // Wayfern treats that flag as a one-shot accept-and-exit command; pre-accept via
    // ensureKernelReadyForLaunch() below, then launch without it so CDP can come up.
    for (let i = finalArgs.length - 1; i >= 0; i -= 1) {
      if (String(finalArgs[i]) === '--accept-terms-and-conditions') finalArgs.splice(i, 1);
    }

    // macOS + openbrowser-148 only: Dock wrapper so process shows logo-native+number.
    // Non-148 Chromium has no OpenBrowser.bin layout; do not force a shell (would fail hard).
    let launchBinary = browser.path;
    startupResources.browser = browser;
    startupResources.launchBinary = launchBinary;
    try {
      if (process.platform === 'darwin' && isOpenBrowser148(browser)) {
        const dockBin = await prepareMacDockWrapper({
          profileId: profile.id,
          envNumber,
          userDataPath: this.app.getPath('userData'),
          realBinary: browser.path,
        });
        if (dockBin && fs.existsSync(dockBin)) {
          launchBinary = dockBin;
          startupResources.launchBinary = launchBinary;
        }
      }
    } catch (error) {
      this.emit({ type: 'sync-error', action: 'env-dock-icon', id: profile.id, message: error.message });
    }

    let child;
    let childExitState;
    let connection;
    let port;
    try {
      currentStage = 'spawn'; this.emitStartProgress(profile.id, 'spawn', 62, '正在启动浏览器进程…');
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      await ensureKernelReadyForLaunch(browser);
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
      const headless = /^(1|true|new)$/i.test(String(process.env.OPENBROWSER_HEADLESS || '').trim());
      if (headless && !finalArgs.some((arg) => /^--headless(?:=|$)/i.test(String(arg)))) {
        finalArgs.push('--headless=new');
        if (!finalArgs.some((arg) => String(arg).split('=')[0] === '--disable-gpu')) finalArgs.push('--disable-gpu');
      }
      const isRealTimezone = profile.privacy?.timezoneMode === 'real';
      const userExplicitTz = extractTimezoneFromArgs(finalArgs);
      const hasExplicitTzFlag = Boolean(userExplicitTz || finalArgs.some((arg) => /^--time-zone-for-testing(?:=|$)/i.test(String(arg))));

      let effectiveTimezone = '';
      if (hasExplicitTzFlag) {
        // User explicitly specified --time-zone-for-testing; honor explicit flag priority and avoid duplicates.
        if (isValidIanaTimezone(userExplicitTz)) {
          effectiveTimezone = userExplicitTz;
        }
      } else if (!isRealTimezone) {
        const resolvedTz = resolveProfileTimezone(profile, pageNetwork);
        const candidateTz = String(
          resolvedTz
          || profile.exitTimezone
          || pageNetwork?.timezone
          || (profile.privacy?.timezoneMode === 'custom' ? profile.privacy.timezone : '')
          || profile.privacy?.timezone
          || fingerprint?.timezone
          || ''
        ).trim();

        if (isValidIanaTimezone(candidateTz)) {
          effectiveTimezone = candidateTz;
          finalArgs.push(`--time-zone-for-testing=${effectiveTimezone}`);
        }
      }

      // Synchronize process-level timezone for POSIX kernels and C++ ICU subsystems.
      // On Windows, ICU reads the system registry rather than TZ, so passing
      // --time-zone-for-testing on the command line ensures the Chromium C++ core boots in
      // the persona timezone.
      const spawnEnv = { ...process.env };
      if (effectiveTimezone && !isRealTimezone && process.platform !== 'win32') {
        spawnEnv.TZ = effectiveTimezone;
      }
      child = spawn(launchBinary, finalArgs, {
        detached: process.platform !== 'win32',
        windowsHide: headless,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: spawnEnv,
      });
      startupResources.child = child;
      // Register these listeners immediately after spawn. CDP setup can take
      // several seconds, and an early browser exit must not be lost before the
      // running item is assembled below.
      childExitState = { exited: false, code: null, signal: null, error: null };
      child.once('exit', (code, signal) => {
        childExitState.exited = true;
        childExitState.code = code;
        childExitState.signal = signal;
      });
      child.once('error', (error) => {
        childExitState.error = error;
      });
      profileLock = await updateProfileLock(root, profileLock, {
        browserPid: child.pid,
        browserProfileRoot: path.resolve(root),
        browserExecutable: launchBinary,
        browserStartedAt: new Date().toISOString(),
      });
      if (!profileLock) {
        const error = new Error('Profile lock ownership changed while starting browser');
        error.code = 'PROFILE_LOCK_LOST';
        throw error;
      }
      startupResources.profileLock = profileLock;
      const startupDiagnostic = { launchBinary, profileRoot: root, stdout: '', stderr: '' };
      child._startupDiagnostic = startupDiagnostic;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { startupDiagnostic.stdout = appendDiagnosticOutput(startupDiagnostic.stdout, chunk); });
      child.stderr?.on('data', (chunk) => { startupDiagnostic.stderr = appendDiagnosticOutput(startupDiagnostic.stderr, chunk); });
      child.on('error', (error) => { startupDiagnostic.spawnError = error.message; });
      this.emitStartProgress(profile.id, 'cdp', 76, '正在等待调试端口…');
      port = await this.waitForPort(root, 30000, child);
      connection = await portConnection(port);
      startupResources.connection = connection;
      this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    } catch (error) {
      const diagnostic = child?._startupDiagnostic || { launchBinary, profileRoot: root };
      await writeBrowserStartupDiagnostic(this.app.getPath('userData'), {
        type: 'browser-startup-failure',
        profileId: profile.id,
        browser: browser.name,
        source: browser.source || null,
        error: formatBrowserStartupError(error, child, diagnostic),
        executable: launchBinary,
        profileRoot: root,
        exitCode: child?.exitCode ?? null,
        signal: child?.signalCode || null,
        stdout: diagnostic.stdout || '',
        stderr: diagnostic.stderr || '',
        spawnError: diagnostic.spawnError || null,
      });
      await this.cleanupStartupResources(startupResources);
      throw new Error(formatBrowserStartupError(error, child, diagnostic));
    }
    if (profile.cookies && profile.advanced.saveCookies) { try { await this.importProfileCookies(connection, profile.cookies); } catch (error) { this.emit({ type: 'sync-error', action: 'import-cookies', id: profile.id, message: 'Cookie 导入失败：' + error.message }); } }
    let reconciled;
    try {
      const managedPaths = [...this.extensions.values()].map((item) => item.path).filter(Boolean);
      reconciled = await reconcileOnConnection(connection, extensions, managedPaths);
      if (reconciled?.skipped) {
        // Expected on openbrowser-148: not an error. Extensions still load via --load-extension.
        this.emit({
          type: 'status',
          action: 'extensions-reconcile-skipped',
          id: profile.id,
          running: true,
          message: '扩展已通过 --load-extension 加载（当前内核不支持 Extensions CDP 热装）',
          reason: reconciled.reason || 'Extensions CDP unavailable',
        });
      }
    } catch (error) {
      // OpenBrowser 148 kernels may lack Extensions.* CDP — do not kill the browser.
      const msg = String(error && error.message || error || '');
      if (/not available|unknown method|was not found|not found|unsupported/i.test(msg)) {
        reconciled = { installed: extensions, extensions: [], skipped: true, reason: msg };
        this.emit({
          type: 'status',
          action: 'extensions-reconcile-skipped',
          id: profile.id,
          running: true,
          message: '扩展已通过 --load-extension 加载（当前内核不支持 Extensions CDP 热装）',
          reason: msg,
        });
      } else {
        await this.cleanupStartupResources(startupResources);
        throw error;
      }
    }
    const markerProcess = this.startNativeProfileMarker(child.pid, envNumber);
    item = {
      child, cdpConnection: connection, proxyForwarder, markerProcess, profileLock,
      pid: child.pid, browser, root, profile, port,
      launchBinary,
      startedAt: new Date().toISOString(),
      extensions: extensions.map((entry) => entry.id),
      loadedExtensions: reconciled.extensions,
      fingerprint,
      kernelWindowName: kernelWindowName || null,
      nativeKernelFingerprint: isOpenBrowser148(browser),
      childExitState: childExitState || { exited: isChildExited(child), code: child.exitCode, signal: child.signalCode, error: null },
      lifecycleGeneration,
      cleanupState: 'active',
      cleanupAttempts: 0,
      cleanedUp: false,
      stopping: false,
      cleanupPromise: null,
      statusEmitted: false,
      profileClosedEmitted: false,
    };
    this.running.set(profile.id, item);
    liveItem = item;
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);

    const handleChildExit = (code, signal) => {
      const expected = item.stopping === true || code === 0;
      const error = expected
        ? null
        : `浏览器异常退出${signal ? ` (${signal})` : ` (code ${code})`}`;
      this.handleBrowserGone(profile.id, item, 'browser-exit', {
        expected,
        error,
        kill: true,
        waitForExit: true,
      }).catch((cleanupError) => {
        this.emit({ type: 'sync-error', action: 'browser-exit-cleanup', id: profile.id, message: cleanupError.message });
      });
    };
    const handleChildError = (error) => {
      this.handleBrowserGone(profile.id, item, 'browser-error', {
        expected: false,
        error: error?.message || String(error),
        kill: true,
        waitForExit: true,
      }).catch(() => {});
    };
    child.once('exit', (code, signal) => {
      item.childExitState = { ...(item.childExitState || {}), exited: true, code, signal };
      handleChildExit(code, signal);
    });
    child.once('error', (error) => {
      item.childExitState = { ...(item.childExitState || {}), error };
      handleChildError(error);
    });
    // The process may have exited during CDP/bootstrap setup, before the item
    // listeners above were installed. Replay that state exactly once.
    if (item.childExitState?.exited) {
      queueMicrotask(() => handleChildExit(item.childExitState.code, item.childExitState.signal));
    } else if (item.childExitState?.error) {
      queueMicrotask(() => handleChildError(item.childExitState.error));
    }
    item.startupExtensionGuard = this.suppressStartupExtensionPages(connection, reconciled.installed).catch((error) => this.emit({ type: 'sync-error', action: 'startup-extension-pages', id: profile.id, message: error.message }));
    try {
      item.startUrl = startUrl;
      item.fpAppliedTargets = new Set();
      // Fingerprint inject BEFORE keepDefaultTab/start-page navigation so the welcome
      // page's collectFingerprint() sees spoofed navigator/WebGL (not the host GPU).
      // openbrowser-148: pixel noise may be native; JS still spoofs WebGL meta strings.
      const injectFp = item.nativeKernelFingerprint
        ? fingerprintForNativeKernelInject(fingerprint)
        : (runtimeFingerprint || fingerprint);
      await fpLog('start.inject-plan', {
        profileId: profile.id,
        port: item.port,
        launchBinary: item.launchBinary || launchBinary || browser.path,
        startUrl: startUrl || null,
        nativeKernel: Boolean(item.nativeKernelFingerprint),
        fullFp: summarizeFp(fingerprint),
        injectFp: summarizeFp(injectFp),
        logFile: fingerprintLogPath(),
      });
      currentStage = 'inject'; this.emitStartProgress(profile.id, 'inject', 88, '正在注入指纹与运行时…');
      let injectSucceeded = false;
      let injectError = null;

      // Fail-closed pre-inject with bounded retries (2 retries, total 3 attempts)
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          item.fingerprint = await this.applyRuntimeSettings(item.port, profile, injectFp, {
            appliedTargetIds: item.fpAppliedTargets,
            appliedFingerprintHash: item.fpAppliedHash,
            trackOn: item,
            phase: 'pre-startpage',
          }) || fingerprint;
          injectSucceeded = true;
          injectError = null;
          break;
        } catch (err) {
          injectError = err;
          await fpLog('start.pre-inject-fail-attempt', {
            profileId: profile.id,
            attempt,
            error: String(err?.message || err),
          });
          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
        }
      }

      if (!injectSucceeded) {
        item.fingerprint = fingerprint;
        await fpLog('start.pre-inject-fail', {
          profileId: profile.id,
          error: String(injectError?.message || injectError),
        });
      }

      // Keep reported modes as profile intent (not the stripped inject payload)
      if (item.nativeKernelFingerprint && fingerprint) {
        item.fingerprint = {
          ...(item.fingerprint || fingerprint),
          canvas: fingerprint.canvas,
          webgl: fingerprint.webgl,
          audio: fingerprint.audio,
          clientRects: fingerprint.clientRects,
          userAgent: fingerprint.userAgent,
          platform: fingerprint.platform,
          hardwareConcurrency: fingerprint.hardwareConcurrency,
          deviceMemory: fingerprint.deviceMemory,
        };
      }

      // Worker fingerprint injection with bounded retries
      let workerSucceeded = false;
      let workerError = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await this.startWorkerFingerprintInjection(item, injectFp);
          workerSucceeded = true;
          workerError = null;
          break;
        } catch (err) {
          workerError = err;
          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      }

      if (!workerSucceeded) {
        item.workerFingerprintError = workerError?.message || String(workerError);
        await fpLog('worker.inject-fail', { profileId: profile.id, error: String(workerError?.message || workerError) });
        this.emit({ type: 'worker-fingerprint-injection-failed', id: profile.id, message: workerError?.message || String(workerError) });
      }

      injectionFailed = !injectSucceeded || !workerSucceeded;

      if (injectionFailed) {
        const failureDetails = [
          !injectSucceeded ? ('Pre-inject 失败: ' + (injectError?.message || injectError || '未知错误')) : '',
          !workerSucceeded ? ('Worker inject 失败: ' + (workerError?.message || workerError || '未知错误')) : '',
        ].filter(Boolean).join('; ');

        this.emit({
          type: 'fingerprint-injection-failed',
          id: profile.id,
          message: failureDetails,
          blocked: true,
        });

        // Fail-Closed: DO NOT navigate to target site or startUrl.
        // Navigate to a safe local error page to prevent real fingerprint exposure.
        const safeErrorHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>指纹注入失败 - 启动已阻断</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:40px;background:#18181b;color:#f4f4f5;}h1{color:#ef4444;font-size:22px;margin-top:0;}.card{background:#27272a;border:1px solid #3f3f46;border-radius:8px;padding:24px;max-width:620px;margin:40px auto;box-shadow:0 4px 6px -1px rgba(0,0,0,.3);}.desc{color:#a1a1aa;font-size:14px;line-height:1.6;}.err{background:#09090b;padding:12px;border-radius:6px;font-family:monospace;font-size:13px;color:#f87171;word-break:break-all;white-space:pre-wrap;margin:16px 0;}.hint{font-size:13px;color:#71717a;}</style></head><body><div class="card"><h1>⚠️ 指纹防护注入未就绪</h1><p class="desc">为避免原生环境及真实指纹泄露至目标站点，系统已触发 Fail-Closed 安全屏障，中止访问目标地址。</p><div class="err">` + String(failureDetails).replace(/[<>&"]/g, (c) => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c])) + `</div><p class="hint">请关闭该浏览器窗口，检查内核状态或代理配置后重试。</p></div></body></html>`;
        const safeErrorUrl = `data:text/html;charset=utf-8,${encodeURIComponent(safeErrorHtml)}`;
        await fpLog('start.navigate-barrier-errorpage', { profileId: profile.id, failureDetails });
        try {
          await this.keepDefaultTab(item.port, safeErrorUrl);
        } catch (navError) {
          await fpLog('start.navigate-barrier-fail', { profileId: profile.id, error: String(navError.message || navError) });
        }
      } else {
        // Fail-Closed: Verify actual delivered fingerprint via CDP probe before target navigation
        currentStage = 'verify'; this.emitStartProgress(profile.id, 'verify', 92, '正在校验指纹交付…');
        let deliveryResult = { ok: true, blocked: false, mismatches: [], warnings: [] };
        try {
          deliveryResult = await this.verifyStartupFingerprintDelivery(item, profile, item.fingerprint || fingerprint);
        } catch (verifyError) {
          await fpLog('start.delivery-verify-exception', {
            profileId: profile.id,
            error: String(verifyError?.message || verifyError),
          });
        }

        if (!deliveryResult.ok && deliveryResult.blocked) {
          const mismatchMessages = (deliveryResult.mismatches || []).map((m) => typeof m === 'object' ? (m.message || JSON.stringify(m)) : String(m));
          const failureDetails = mismatchMessages.join('\n');
          item.fingerprintVerificationError = deliveryResult.message || failureDetails;
          item.verificationBlocked = true;

          this.emit({
            type: 'fingerprint-verification-failed',
            id: profile.id,
            blocked: true,
            mismatches: deliveryResult.mismatches,
            message: deliveryResult.message || ('指纹交付校验失败: ' + mismatchMessages.join('; ')),
          });

          // Fail-Closed: DO NOT navigate to target site or startUrl.
          // Navigate to a safe local error page to prevent real fingerprint exposure.
          const safeErrorHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>指纹校验失败 - 启动已阻断</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:40px;background:#18181b;color:#f4f4f5;}h1{color:#ef4444;font-size:22px;margin-top:0;}.card{background:#27272a;border:1px solid #3f3f46;border-radius:8px;padding:24px;max-width:620px;margin:40px auto;box-shadow:0 4px 6px -1px rgba(0,0,0,.3);}.desc{color:#a1a1aa;font-size:14px;line-height:1.6;}.err{background:#09090b;padding:12px;border-radius:6px;font-family:monospace;font-size:13px;color:#f87171;word-break:break-all;white-space:pre-wrap;margin:16px 0;}.hint{font-size:13px;color:#71717a;}</style></head><body><div class="card"><h1>⚠️ 指纹未按配置交付</h1><p class="desc">为避免原生环境及真实指纹泄露至目标站点，系统检测到实际交付指纹与配置存在直接矛盾，已触发 Fail-Closed 安全屏障，阻止访问目标站点。</p><div class="err">` + String(failureDetails).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])) + `</div><p class="hint">指纹未按配置交付，已阻止访问目标站点。请检查内核兼容性或环境指纹配置后重试。</p></div></body></html>`;
          const safeErrorUrl = `data:text/html;charset=utf-8,${encodeURIComponent(safeErrorHtml)}`;
          await fpLog('start.navigate-verification-barrier-errorpage', { profileId: profile.id, failureDetails });
          try {
            await this.keepDefaultTab(item.port, safeErrorUrl);
          } catch (navError) {
            await fpLog('start.navigate-verification-barrier-fail', { profileId: profile.id, error: String(navError.message || navError) });
          }
        } else if (!restoreSession && startUrl) {
          await fpLog('start.navigate-startpage', { profileId: profile.id, startUrl });
          try {
            await this.keepDefaultTab(item.port, startUrl);
          } catch (navError) {
            await fpLog('start.navigate-fail', { profileId: profile.id, error: String(navError.message || navError) });
          }
          try {
            await this.ensureStartPageFingerprint(item, profile, injectFp, startUrl);
          } catch (reInjectError) {
            await fpLog('start.reinject-fail', { profileId: profile.id, error: String(reInjectError.message || reInjectError) });
            this.emit({
              type: 'fingerprint-injection-failed',
              id: profile.id,
              message: 'start-page re-inject: ' + reInjectError.message,
            });
          }
        }
      }
      // Brand window title as 环境 N (not generic Chrome)
      await this.applyEnvWindowTitle(item.port, profile).catch(() => {});
      await fpLog('start.done', {
        profileId: profile.id,
        port: item.port,
        reported: summarizeFp(item.fingerprint),
      });
    } catch (error) {
      if (item) item.cdpError = error.message;
      await fpLog('start.fail', { profileId: profile.id, error: String(error.message || error) });
      // Last chance: still try to open start page so UI is not stuck on about:blank.
      if (item && !restoreSession && startUrl && item.port && !item.verificationBlocked && !injectionFailed) {
        try {
          await this.keepDefaultTab(item.port, startUrl);
          await fpLog('start.navigate-after-fail', { profileId: profile.id, startUrl });
        } catch (_) {}
      }
    }
    this.assertStartGenerationActive(profile.id, lifecycleGeneration);
    if (this.running.get(profile.id) !== item || item.cleanedUp || item.stopping) {
      throw new Error(item.cdpError || '浏览器在启动过程中异常退出');
    }
    // Detect user closing browser with X (process may stay alive; CDP/pages are source of truth)
    this.startRunningWatch(item);
    if (item.verificationBlocked) {
      currentStage = 'blocked'; this.emitStartProgress(profile.id, 'blocked', 100, '指纹校验失败，已阻止访问目标站点');
    } else {
      currentStage = 'ready'; this.emitStartProgress(profile.id, 'ready', 100, '启动完成');
    }
    this.emit({ type: 'status', id: profile.id, running: true, blocked: Boolean(item.verificationBlocked), ...this.publicRunning(profile.id) });
    return this.publicRunning(profile.id);
    } catch (error) {
      // Release anything acquired before the env became live. The inner spawn/extension
      // catches already release on their own failure paths (making this a safe no-op via
      // token/close idempotency); this covers the earlier steps — proxy bridge, tab reset,
      // start-page/fingerprint build — whose throws would otherwise strand the lock.
      let cleanupResult = null;
      if (liveItem) {
        // The item is published before runtime injection and start-page setup so
        // exit events can clean it up. If either step fails, run the same guarded
        // cleanup path instead of leaving a live map entry and profile lock behind.
        cleanupResult = await this.handleBrowserGone(profile.id, liveItem, 'start-failed', {
          expected: false,
          error: error?.message || String(error),
          kill: true,
          waitForExit: true,
          emitProfileClosed: false,
        }).catch(() => null);
      } else if (!this.running.has(profile.id)) {
        cleanupResult = await this.cleanupStartupResources(startupResources).catch(() => null);
        if (cleanupResult?.cleanupBlocked) {
          this.retainBlockedStartup(profile, startupResources, error, lifecycleGeneration, cleanupResult);
        }
      }
      const kernelVer = browser?.version || (isOpenBrowser148(browser) ? '148' : 'system');
      if (error && typeof error === 'object') {
        error.profileId = profile.id;
        error.stage = currentStage;
        error.phase = currentStage;
        error.kernelVersion = kernelVer;
        error.operation = 'start';
      }
      this.emit({
        type: 'profile-start-progress',
        id: profile.id,
        phase: 'error',
        stage: currentStage,
        kernelVersion: kernelVer,
        operation: 'start',
        percent: 0,
        message: error?.message || String(error || '启动失败'),
        starting: false,
        running: false,
        error: true,
      });
      throw error;
    }
  }

  publicRunning(id) {
    const starting = this.starting.has(id);
    const pendingStop = this.stopping.has(id);
    const item = this.running.get(id);
    if (!item) return { id, running: false, starting, stopping: pendingStop };
    if (item.cleanedUp || item.stopping) {
      return {
        id,
        running: false,
        stopping: true,
        pid: item.pid,
        port: item.port,
        browser: item.browser?.name,
        executable: item.browser?.path,
        profileDirectory: item.root,
      };
    }
    return {
      id, running: true, starting: false, stopping: false, pid: item.pid, port: item.port,
      browser: item.browser.name, executable: item.browser.path,
      profileDirectory: item.root,
      extensionCount: item.extensions.length,
      loadedExtensions: item.loadedExtensions || [],
      cdpError: item.cdpError || null,
      verificationBlocked: Boolean(item.verificationBlocked),
      fingerprintVerificationError: item.fingerprintVerificationError || null,
      fingerprint: item.fingerprint ? {
        platform: item.fingerprint.platform,
        hardwareConcurrency: item.fingerprint.hardwareConcurrency,
        deviceMemory: item.fingerprint.deviceMemory,
        canvas: item.fingerprint.canvas?.mode,
        webgl: item.fingerprint.webgl?.mode,
        webrtc: item.fingerprint.webrtc,
      } : null,
    };
  }

  stopRunningItem(safe, item) {
    if (!item) return Promise.resolve({ id: safe, running: false, alreadyStopped: true });
    const pending = this.stopping.get(safe);
    if (pending?.lifecycleSettled && this.stopping.get(safe) === pending) this.stopping.delete(safe);
    const activePending = this.stopping.get(safe);
    if (activePending && (!activePending.lifecycleItem || activePending.lifecycleItem === item)) return activePending;
    if (activePending) {
      return activePending.catch(() => {}).then(() => {
        if (this.running.get(safe) !== item) return { id: safe, running: false, alreadyStopped: true };
        return this.stopRunningItem(safe, item);
      });
    }
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) {
      const cleanupPromise = item.cleanupPromise;
      cleanupPromise.lifecycleItem = item;
      cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
      this.stopping.set(safe, cleanupPromise);
      cleanupPromise.finally(() => {
        if (this.stopping.get(safe) === cleanupPromise) this.stopping.delete(safe);
      }).catch(() => {});
      return cleanupPromise;
    }

    const task = this._stop(safe, item);
    task.lifecycleItem = item;
    task.lifecycleGeneration = item.lifecycleGeneration;
    task.lifecycleSettled = false;
    task.then(
      () => { task.lifecycleSettled = true; },
      () => { task.lifecycleSettled = true; },
    );
    this.stopping.set(safe, task);
    task.finally(() => {
      if (this.stopping.get(safe) === task) this.stopping.delete(safe);
    }).catch(() => {});
    return task;
  }

  async stop(id) {
    const safe = assertProfileId(id);
    this.resetFingerprintVerificationFailures(safe);
    const pendingStop = this.stopping.get(safe);
    if (pendingStop?.lifecycleSettled && this.stopping.get(safe) === pendingStop) this.stopping.delete(safe);
    if (this.stopping.has(safe)) {
      const existingStop = this.stopping.get(safe);
      const pendingStart = this.starting.get(safe);
      const requestedGeneration = pendingStart?.lifecycleGeneration;
      if (pendingStart) {
        this.requestLifecycleStop(safe, requestedGeneration);
      }
      let stopResult;
      try {
        stopResult = await existingStop;
      } catch (err) {
        if (pendingStart) {
          await pendingStart.catch(() => {});
          this.clearLifecycleStopRequest(safe, requestedGeneration);
        }
        throw err;
      }
      if (pendingStart) {
        try {
          await pendingStart.catch(() => {});
        } finally {
          this.clearLifecycleStopRequest(safe, requestedGeneration);
        }
      }
      const nextStopping = this.stopping.get(safe);
      if (nextStopping && nextStopping !== existingStop) return this.stop(safe);
      const nextRunning = this.running.get(safe);
      if (nextRunning) return this.stopRunningItem(safe, nextRunning);
      return stopResult;
    }

    const pendingStart = this.starting.get(safe);
    const requestedGeneration = pendingStart?.lifecycleGeneration;
    if (pendingStart) {
      this.requestLifecycleStop(safe, requestedGeneration);
      await pendingStart.catch(() => {});
    }

    const afterStartStop = this.stopping.get(safe);
    if (afterStartStop) {
      try {
        return await afterStartStop;
      } finally {
        this.clearLifecycleStopRequest(safe, requestedGeneration);
      }
    }
    const item = this.running.get(safe);
    if (!item) {
      this.clearLifecycleStopRequest(safe, requestedGeneration);
      return { id: safe, running: false, alreadyStopped: true };
    }

    try {
      return await this.stopRunningItem(safe, item);
    } finally {
      this.clearLifecycleStopRequest(safe, requestedGeneration);
    }
  }

  async _stop(safe, item) {
    item.stopping = true;
    this.clearRunningWatch(item);
    if (item.cookieRobot) {
      try { item.cookieRobot.stop(); } catch (_) {}
      item.cookieRobot = null;
    }
    item.workerFingerprintConnection?.close();
    item.workerFingerprintConnection = null;
    const profile = this.profiles.get(safe) || item.profile || {};
    // Snapshot cookies before close when this env opts into cloud backup (close-time Cookie sync)
    let cookieExport = '';
    const wantCookieSnap = profile.advanced?.cloudBackup && profile.advanced?.syncCookiesOnClose !== false;
    if (wantCookieSnap && item.cdpConnection) {
      cookieExport = await this.exportProfileCookies(item.cdpConnection).catch(() => '');
      if (cookieExport) {
        profile.cookies = cookieExport;
        profile.updatedAt = new Date().toISOString();
        this.profiles.set(safe, profile);
        await this.persist().catch(() => {});
      }
    }
    let graceful = !item.child || isChildExited(item.child);
    if (!graceful && item.child) {
      // Prefer Browser.close so window-X / empty-window auto-stop fully quits Chromium helpers
      try {
        await Promise.race([
          (async () => {
            try {
              await item.cdpConnection?.command?.('Browser.close', {}, { timeout: 5000 });
            } catch (_) {
              const ws = await cdp.browserSocket(item.port).catch(() => null);
              if (ws) await cdp.call(ws, 'Browser.close', {}, 4000).catch(() => {});
            }
          })(),
          new Promise((resolve) => setTimeout(resolve, 1800)),
        ]);
      } catch (_) {}
      graceful = await this.waitForChildExit(item.child, 6500);
    }
    const cleanupResult = await this.cleanupRunningItem(safe, item, {
      reason: 'stop',
      expected: true,
      kill: !graceful,
      waitForExit: true,
      exitTimeout: 6500,
      emitProfileClosed: false,
    });
    await this.enforceDataRetention(item.root, this.profiles.get(safe) || item.profile).catch(() => {});
    if (profile.advanced?.cloudBackup) {
      item.profileClosedEmitted = true;
      this.emit({
        type: 'profile-closed',
        id: safe,
        cloudBackup: true,
        cookieExported: Boolean(cookieExport),
        profile: this.profiles.get(safe) || profile,
        reason: 'stop',
      });
    }
    return { ...cleanupResult, id: safe, running: false, graceful, cookieExported: Boolean(cookieExport) };
  }

  async stopAll() {
    if (this.stopAllPromise) return this.stopAllPromise;
    this.stopAllInProgress = true;
    const task = this._stopAll();
    this.stopAllPromise = task;
    try {
      return await task;
    } finally {
      if (this.stopAllPromise === task) this.stopAllPromise = null;
      this.stopAllInProgress = false;
    }
  }

  async _stopAll() {
    // Drain until the lifecycle maps reach a fixed point. A one-shot snapshot can
    // miss a restart that was queued while another environment was stopping.
    // Each environment also has its own deadline, so a stuck startup or WMI/CDP
    // operation cannot prevent unrelated environments and the start-page server
    // from being closed during application shutdown.
    const failed = [];
    const itemTimeout = Math.max(50, Number(this.stopAllItemTimeoutMs) || STOP_ALL_ITEM_TIMEOUT_MS);
    for (let pass = 0; pass < 8; pass += 1) {
      const ids = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
      if (!ids.length) break;
      const results = await Promise.allSettled(ids.map((id) => lifecycleTimeout(
        this.stop(id),
        itemTimeout,
        `Timed out stopping browser environment ${id}`,
      )));
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        if (result.status === 'rejected') failed.push(`${ids[index]}: ${String(result.reason?.message || result.reason)}`);
      }
      const remaining = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
      if (!remaining.length) break;
    }
    const remaining = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
    if (remaining.length) failed.push(`lifecycle resources remain: ${remaining.join(', ')}`);
    if (this.startPageServer?.server) {
      try {
        await lifecycleTimeout(this.startPageServer.stop(), 4000, 'Timed out stopping start page server');
      } catch (error) {
        failed.push(`start page server: ${error.message || error}`);
      }
    }
    if (failed.length) this.emit({ type: 'sync-error', action: 'stop-all', message: `部分环境停止失败：${[...new Set(failed)].join('; ')}` });
    return { stopped: remaining.length === 0, remaining, errors: [...new Set(failed)] };
  }

  async trashProfiles(ids) {
    if (!Array.isArray(ids) || ids.length > 50000) throw new Error('Invalid profile selection');
    const safeIds = [...new Set(ids.map(assertProfileId))];
    if (!safeIds.length) return { success: true, trashed: 0, stopped: 0, ids: [] };

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }

    let stopped = 0;
    let release = null;
    let crossLock = null;
    try {
      for (let stopPass = 0; stopPass < 3; stopPass += 1) {
        for (const id of safeIds) {
          const exists = Boolean(this.getProfile(id) || this.profiles.get(id));
          if (!exists) continue;
          if (this.running.has(id) || this.starting.has(id) || this.stopping.has(id)) {
            await this.stop(id);
            stopped += 1;
          }
        }
        release = await this._acquireProfileStateLock();
        const stillActive = safeIds.find((id) => (
          (this.getProfile(id) || this.profiles.get(id))
          && (this.running.has(id) || this.starting.has(id) || this.stopping.has(id))
        ));
        if (!stillActive) break;
        release();
        release = null;
        if (stopPass === 2) {
          throw new Error(`Profile ${stillActive} is still active and cannot be trashed`);
        }
      }

      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this._hasDeleteStagingDirsSync()) {
        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      }
      if (!this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }

      const trashed = [];
      const previousById = new Map();
      const nowIso = new Date().toISOString();
      for (const id of safeIds) {
        const profile = this._getAuthoritativeProfileInLock(id);
        if (!profile) continue;
        previousById.set(id, {
          hadProfile: this.profiles.has(id),
          prevProfile: this.profiles.get(id),
        });
        this.profiles.set(id, { ...profile, trashed: true, trashedAt: nowIso });
        trashed.push(id);
      }
      try {
        if (this.usingSqlite && this.sqliteStore && trashed.length) {
          this.sqliteStore.trashProfiles(trashed, nowIso);
        } else if (trashed.length) {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        for (const [id, snap] of previousById.entries()) {
          if (snap.hadProfile) this.profiles.set(id, snap.prevProfile);
          else this.profiles.delete(id);
        }
        throw error;
      }
      this.emit({ type: 'profiles', action: 'trash', ids: trashed });
      return { success: true, trashed: trashed.length, stopped, ids: trashed };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      if (release) release();
    }
  }

  async restoreProfiles(ids) {
    if (!Array.isArray(ids) || ids.length > 50000) throw new Error('Invalid profile selection');
    const safeIds = [...new Set(ids.map(assertProfileId))];
    if (!safeIds.length) return { success: true, restored: 0, ids: [] };

    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this._hasDeleteStagingDirsSync()) {
        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });
      }
      if (!this.usingSqlite) {
        await this._reloadJsonStateInLock();
      }

      const restored = [];
      const previousById = new Map();
      for (const id of safeIds) {
        const profile = this._getAuthoritativeProfileInLock(id);
        if (!profile) continue;
        previousById.set(id, {
          hadProfile: this.profiles.has(id),
          prevProfile: this.profiles.get(id),
        });
        this.profiles.set(id, { ...profile, trashed: false, trashedAt: null });
        restored.push(id);
      }
      try {
        if (this.usingSqlite && this.sqliteStore && restored.length) {
          this.sqliteStore.restoreProfiles(restored);
        } else if (restored.length) {
          await this.persist();
          this._updateJsonRawHashSync();
        }
      } catch (error) {
        for (const [id, snap] of previousById.entries()) {
          if (snap.hadProfile) this.profiles.set(id, snap.prevProfile);
          else this.profiles.delete(id);
        }
        throw error;
      }
      this.emit({ type: 'profiles', action: 'restore', ids: restored });
      return { success: true, restored: restored.length, ids: restored };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
  }

  async purgeProfiles(ids, deleteData = true, options = {}) {
    return this.deleteProfiles(ids, deleteData, options);
  }

  async emptyTrash(deleteData = true) {
    while ((this._activeProfileDeleteCount || 0) > 0) {
      await (this._deleteProfilesQueue || Promise.resolve());
    }
    let combined = [];
    const release = await this._acquireProfileStateLock();
    let crossLock = null;
    try {
      crossLock = await this._acquireCrossProcessDeleteLock(this.profileDataRootPath, { createDir: true });
      if (this.usingSqlite && this.sqliteStore) {
        if (!this.sqliteStore.isOpen) {
          throw new Error('SQLite store is not open');
        }
        const rows = this.sqliteStore._statements?.getTrashedProfileIds?.all?.() || [];
        combined = [...new Set(rows.map((r) => String(r.id)))];
      } else {
        await this._reloadJsonStateInLock();
        combined = [...new Set(
          [...this.profiles.values()]
            .filter((p) => Boolean(p.trashed))
            .map((p) => p.id)
        )];
      }
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      release();
    }
    return this.purgeProfiles(combined, deleteData, { onlyIfTrashed: true });
  }

  async recoverDeleteStagingLeftovers(options = {}) {
    const release = await this._acquireProfileStateLock();
    try {
      return await this._recoverDeleteStagingLeftoversImpl(options);
    } finally {
      release();
    }
  }

  async _recoverDeleteStagingLeftoversImpl(options = {}) {
    this._activeDeleteRecoveryCount = (this._activeDeleteRecoveryCount || 0) + 1;
    let crossLock = null;
    try {
      const failedRestoreIds = new Set();
      const unresolvedProfileIds = new Set();
      const rootPath = this.profileDataRootPath;
      if (!rootPath) return { failedRestoreIds, unresolvedProfileIds };
      const rootStat = await fsp.lstat(rootPath).catch((err) => (err?.code === 'ENOENT' ? null : err));
      if (!rootStat || rootStat instanceof Error || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { failedRestoreIds, unresolvedProfileIds };
      }
      const rootCheck = validateDataRootIsolationSecure(rootPath);
      if (!rootCheck.ok) return { failedRestoreIds, unresolvedProfileIds };

      if (!options?.crossProcessLockHeld) {
        crossLock = await this._acquireCrossProcessDeleteLock(rootPath, { createDir: false });
      }

      const activeDirs = BrowserEngine._activeDeleteStagingDirs || (BrowserEngine._activeDeleteStagingDirs = new Set());
      const committedDirs = BrowserEngine._committedDeleteStagingDirs || (BrowserEngine._committedDeleteStagingDirs = new Set());
      const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
      const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      const renameWithRetry = async (src, dst) => {
        let lastError = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            await fsp.rename(src, dst);
            return;
          } catch (error) {
            lastError = error;
            if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
            await sleepMs(120 * (attempt + 1));
          }
        }
        throw lastError;
      };

      const rmWithRetry = async (target) => {
        let lastError = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            await fsp.rm(target, { recursive: true, force: true });
            return;
          } catch (error) {
            lastError = error;
            if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
            await sleepMs(120 * (attempt + 1));
          }
        }
        throw lastError;
      };

      const rmdirWithRetry = async (target) => {
        let lastError = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            await fsp.rmdir(target);
            return;
          } catch (error) {
            lastError = error;
            if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
            await sleepMs(120 * (attempt + 1));
          }
        }
        throw lastError;
      };

      const parseValidDeleteManifest = async (batchDir) => {
        const manifestPath = path.join(batchDir, '.manifest.json');
        const manifestStat = await fsp.lstat(manifestPath).catch(() => null);
        if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
          return null;
        }
        let parsed;
        try {
          parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        } catch (_) {
          return null;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        if (parsed.kind !== 'openbrowser-delete-staging') return null;
        if (parsed.version !== 1) return null;
        if (parsed.state !== 'staging' && parsed.state !== 'committed') return null;
        if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
        const startedAtMs = Date.parse(String(parsed.startedAt || ''));
        if (typeof parsed.startedAt !== 'string' || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
        let committedAtMs = null;
        if (parsed.state === 'committed') {
          committedAtMs = Date.parse(String(parsed.committedAt || ''));
          if (typeof parsed.committedAt !== 'string' || !Number.isFinite(committedAtMs) || committedAtMs <= 0) return null;
        }
        if (!Array.isArray(parsed.ids) || parsed.ids.length === 0 || parsed.ids.length > 50000) return null;
        const allowedIds = new Set();
        for (const itemId of parsed.ids) {
          if (typeof itemId !== 'string' || !isolation.isValidProfileId(itemId) || allowedIds.has(itemId)) {
            return null;
          }
          allowedIds.add(itemId);
        }
        return { manifest: parsed, allowedIds, startedAtMs, committedAtMs };
      };

      let cachedStoreStatus = null;
      const getStoreStatus = async () => {
        if (cachedStoreStatus) return cachedStoreStatus;
        if (this.usingSqlite) {
          if (!this.sqliteStore || !this.sqliteStore.isOpen || typeof this.sqliteStore.getProfile !== 'function') {
            cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
            return cachedStoreStatus;
          }
          try {
            if (this.sqliteStore.db && typeof this.sqliteStore.db.prepare === 'function') {
              this.sqliteStore.db.prepare('SELECT 1').get();
            }
            cachedStoreStatus = { verifiable: true, mode: 'sqlite' };
            return cachedStoreStatus;
          } catch (_) {
            cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
            return cachedStoreStatus;
          }
        }
        if (this.dbFile && fs.existsSync(this.dbFile)) {
          try {
            const dbStat = await fsp.stat(this.dbFile);
            if (dbStat.size > 0) {
              cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
              return cachedStoreStatus;
            }
          } catch (_) {
            cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
            return cachedStoreStatus;
          }
        }
        if (this.stateFile && fs.existsSync(this.stateFile)) {
          try {
            const candidate = await readEngineStateCandidate(this.stateFile);
            const savedProfiles = Array.isArray(candidate?.saved?.profiles) ? candidate.saved.profiles : null;
            if (!savedProfiles) {
              cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
              return cachedStoreStatus;
            }
            const savedMap = new Map();
            for (const p of savedProfiles) {
              if (p && typeof p === 'object' && p.id != null) {
                savedMap.set(String(p.id), p);
              }
            }
            cachedStoreStatus = { verifiable: true, mode: 'json', savedMap };
            return cachedStoreStatus;
          } catch (_) {
            cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
            return cachedStoreStatus;
          }
        }
        cachedStoreStatus = { verifiable: false, mode: 'unverifiable' };
        return cachedStoreStatus;
      };

      const lookupProfileState = (profileId, storeStatus) => {
        if (!storeStatus.verifiable) {
          return { state: 'unverifiable', profile: null, corrupted: false, inMemory: Boolean(this.profiles?.has(profileId)) };
        }
        if (storeStatus.mode === 'sqlite') {
          try {
            let rawRow = null;
            if (this.sqliteStore.db && typeof this.sqliteStore.db.prepare === 'function') {
              rawRow = this.sqliteStore.db
                .prepare('SELECT id, created_at, updated_at FROM profiles WHERE id = ?')
                .get(String(profileId));
            }
            const decoded = this.sqliteStore.getProfile(profileId);
            if (rawRow) {
              return {
                state: 'exists',
                profile: decoded || {
                  id: String(rawRow.id),
                  createdAt: rawRow.created_at || null,
                  updatedAt: rawRow.updated_at || null,
                },
                corrupted: !decoded,
                inMemory: Boolean(this.profiles?.has(profileId)),
              };
            }
            if (decoded) {
              return { state: 'exists', profile: decoded, corrupted: false, inMemory: Boolean(this.profiles?.has(profileId)) };
            }
            return { state: 'absent', profile: null, corrupted: false, inMemory: false };
          } catch (_) {
            return { state: 'unverifiable', profile: null, corrupted: false, inMemory: Boolean(this.profiles?.has(profileId)) };
          }
        }
        if (storeStatus.mode === 'json') {
          const saved = storeStatus.savedMap.get(profileId);
          if (saved) {
            return { state: 'exists', profile: saved, corrupted: false, inMemory: Boolean(this.profiles?.has(profileId)) };
          }
          return { state: 'absent', profile: null, corrupted: false, inMemory: false };
        }
        return { state: 'unverifiable', profile: null, corrupted: false, inMemory: Boolean(this.profiles?.has(profileId)) };
      };

      const entries = await fsp.readdir(rootPath, { withFileTypes: true }).catch(() => []);
      const durableCommittedBatches = await this._readCommittedDeleteBatches();

      for (const entry of entries) {
        if (!entry.name.startsWith('.ob-del-')) continue;
        const batchDir = path.join(rootPath, entry.name);
        const resolvedBatchDir = path.resolve(batchDir);
        if (activeDirs.has(resolvedBatchDir)) continue;
        const batchStat = await fsp.lstat(batchDir).catch(() => null);
        if (!batchStat || batchStat.isSymbolicLink() || !batchStat.isDirectory()) continue;

        const parsedInfo = await parseValidDeleteManifest(batchDir);
        if (!parsedInfo) {
          // Unknown or missing/invalid manifest: NEVER delete or modify user files.
          continue;
        }

        const { manifest, allowedIds, committedAtMs } = parsedInfo;
        // Conservative fail-closed PID check: wall-clock jumps must never bypass a live PID.
        if (manifest.pid !== process.pid && isPidAlive(manifest.pid)) {
          for (const id of allowedIds) unresolvedProfileIds.add(id);
          continue;
        }

        const stagedEntries = await fsp.readdir(batchDir, { withFileTypes: true }).catch(() => null);
        if (!stagedEntries) continue;

        const validTargetEntries = [];
        const tempManifestFiles = [];
        let hasUnknownEntries = false;

        for (const stagedEntry of stagedEntries) {
          if (stagedEntry.name === '.manifest.json') continue;
          if (stagedEntry.name.startsWith('.manifest.json.tmp-')) {
            tempManifestFiles.push(path.join(batchDir, stagedEntry.name));
            continue;
          }
          if (!allowedIds.has(stagedEntry.name)) {
            // Unexpected entry not listed in manifest.ids -> never touch or delete.
            hasUnknownEntries = true;
            continue;
          }
          const stagedPath = path.join(batchDir, stagedEntry.name);
          const stagedStat = await fsp.lstat(stagedPath).catch(() => null);
          if (!stagedStat) continue;
          if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
            hasUnknownEntries = true;
            continue;
          }
          validTargetEntries.push({ id: stagedEntry.name, stagedPath });
        }

        const isDurablyCommitted = Boolean(
          durableCommittedBatches && Object.prototype.hasOwnProperty.call(durableCommittedBatches, entry.name)
        );
        const effectiveState = (committedDirs.has(resolvedBatchDir) || isDurablyCommitted) ? 'committed' : manifest.state;
        const effectiveCommittedAtMs = committedAtMs !== null
          ? committedAtMs
          : (Date.parse(String(durableCommittedBatches?.[entry.name]?.committedAt || '')) || null);
        const storeStatus = await getStoreStatus();
        let allReconciled = true;

        for (const target of validTargetEntries) {
          const profileId = target.id;
          const stagedPath = target.stagedPath;
          const lookup = lookupProfileState(profileId, storeStatus);

          if (effectiveState === 'committed') {
            if (!storeStatus.verifiable || lookup.state === 'unverifiable') {
              // Post-commit state cannot be verified -> fail closed and preserve.
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
              continue;
            }
            if (lookup.state === 'exists') {
              if (lookup.corrupted) {
                // Corrupted DB row cannot confirm post-commit recreation -> fail closed and preserve.
                allReconciled = false;
                failedRestoreIds.add(profileId);
                unresolvedProfileIds.add(profileId);
                continue;
              }
              const liveRoot = path.resolve(this.profileRoot(profileId));
              let liveStat = null;
              let liveLstatError = false;
              try {
                liveStat = await fsp.lstat(liveRoot);
              } catch (lstatErr) {
                if (lstatErr?.code !== 'ENOENT') liveLstatError = true;
              }
              if (liveLstatError) {
                // Non-ENOENT lstat failure (e.g. EACCES/EIO) -> fail closed and preserve.
                allReconciled = false;
                failedRestoreIds.add(profileId);
                unresolvedProfileIds.add(profileId);
                continue;
              }
              const liveValidDir = Boolean(liveStat && !liveStat.isSymbolicLink() && liveStat.isDirectory());
              const recreatedAfterCommit = (() => {
                const ts = Date.parse(String(lookup.profile?.createdAt || lookup.profile?.updatedAt || ''));
                return Number.isFinite(ts) && effectiveCommittedAtMs !== null && ts >= effectiveCommittedAtMs;
              })();
              if (!liveValidDir && !recreatedAfterCommit) {
                // Store still holds pre-commit profile without a valid live directory -> fail closed and preserve.
                allReconciled = false;
                failedRestoreIds.add(profileId);
                unresolvedProfileIds.add(profileId);
                continue;
              }
            }
            try {
              await rmWithRetry(stagedPath);
            } catch (rmErr) {
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
              console.warn(`[BrowserEngine] Failed to clean committed staging entry ${stagedPath}: ${rmErr?.message || rmErr}`);
            }
            continue;
          }

          // effectiveState === 'staging'
          if (lookup.state === 'exists') {
            const restoreTarget = path.resolve(this.profileRoot(profileId));
            const expectedTarget = path.resolve(path.join(rootPath, profileId));
            const normTarget = process.platform === 'win32' ? restoreTarget.toLowerCase() : restoreTarget;
            const normExpected = process.platform === 'win32' ? expectedTarget.toLowerCase() : expectedTarget;
            if (normTarget !== normExpected) {
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
              continue;
            }
            const existingAtTarget = await fsp.lstat(restoreTarget).catch((err) => (err?.code === 'ENOENT' ? null : 'ERROR'));
            if (existingAtTarget !== null) {
              console.warn(`[BrowserEngine] Recovery conflict for ${profileId}: ${restoreTarget} already exists`);
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
              continue;
            }
            try {
              await renameWithRetry(stagedPath, restoreTarget);
            } catch (restoreErr) {
              console.warn(`[BrowserEngine] Failed to restore staged profile ${profileId}: ${restoreErr?.message || restoreErr}`);
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
            }
          } else if (lookup.state === 'absent') {
            try {
              await rmWithRetry(stagedPath);
            } catch (rmErr) {
              console.warn(`[BrowserEngine] Failed to clean orphaned staged profile ${profileId}: ${rmErr?.message || rmErr}`);
              allReconciled = false;
              failedRestoreIds.add(profileId);
              unresolvedProfileIds.add(profileId);
            }
          } else {
            // lookup.state === 'unverifiable' -> fail closed, preserve staged data, and block unsafe empty start.
            allReconciled = false;
            failedRestoreIds.add(profileId);
            unresolvedProfileIds.add(profileId);
          }
        }

        if (allReconciled && !hasUnknownEntries) {
          for (const tmpFile of tempManifestFiles) {
            await fsp.rm(tmpFile, { force: true }).catch(() => {});
          }
          await fsp.rm(path.join(batchDir, '.manifest.json'), { force: true }).catch(() => {});
          try {
            await rmdirWithRetry(batchDir);
            committedDirs.delete(resolvedBatchDir);
            if (isDurablyCommitted) {
              await this._clearCommittedDeleteBatch(entry.name);
            }
          } catch (err) {
            console.warn(`[BrowserEngine] Failed to remove reconciled staging dir ${batchDir}: ${err?.message || err}`);
          }
        }
      }

      return { failedRestoreIds, unresolvedProfileIds };
    } finally {
      await this._releaseCrossProcessDeleteLock(crossLock).catch(() => {});
      this._activeDeleteRecoveryCount = Math.max(0, (this._activeDeleteRecoveryCount || 1) - 1);
    }
  }

  async deleteProfiles(ids, deleteData = true, options = {}) {
    if (!Array.isArray(ids) || ids.length > 50000) throw new Error('Invalid profile selection');
    const safeIds = [...new Set(ids.map(assertProfileId))];
    const onlyIfTrashed = Boolean(options?.onlyIfTrashed);

    const activeDirs = BrowserEngine._activeDeleteStagingDirs || (BrowserEngine._activeDeleteStagingDirs = new Set());
    const committedDirs = BrowserEngine._committedDeleteStagingDirs || (BrowserEngine._committedDeleteStagingDirs = new Set());
    const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const renameWithRetry = async (src, dst) => {
      let lastError = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          await fsp.rename(src, dst);
          return;
        } catch (error) {
          lastError = error;
          if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
          await sleepMs(120 * (attempt + 1));
        }
      }
      throw lastError;
    };

    const rmWithRetry = async (target) => {
      let lastError = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          await fsp.rm(target, { recursive: true, force: true });
          return;
        } catch (error) {
          lastError = error;
          if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
          await sleepMs(120 * (attempt + 1));
        }
      }
      throw lastError;
    };

    const rmdirWithRetry = async (target) => {
      let lastError = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          await fsp.rmdir(target);
          return;
        } catch (error) {
          lastError = error;
          if (!error || !TRANSIENT_FS_CODES.has(error.code)) throw error;
          await sleepMs(120 * (attempt + 1));
        }
      }
      throw lastError;
    };

    const cleanupEmptyStagingDir = async (dirPath) => {
      const left = await fsp.readdir(dirPath).catch(() => null);
      if (!left) return;
      for (const name of left) {
        if (name === '.manifest.json' || name.startsWith('.manifest.json.tmp-')) {
          await fsp.rm(path.join(dirPath, name), { force: true }).catch(() => {});
        }
      }
      await rmdirWithRetry(dirPath);
    };

    const validateDeleteTargetRoot = async (dataRoot, profileRoot, id) => {
      const dataCheck = validateDataRootIsolationSecure(dataRoot);
      if (!dataCheck.ok) return dataCheck;
      const expected = path.resolve(path.join(dataRoot, id));
      const resolved = path.resolve(profileRoot);
      const normExpected = process.platform === 'win32' ? expected.toLowerCase() : expected;
      const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (normResolved !== normExpected) {
        return { ok: false, message: 'profile root must be {dataRoot}/{profileId}' };
      }
      const stat = await fsp.lstat(profileRoot).catch((err) => (err?.code === 'ENOENT' ? null : err));
      if (stat instanceof Error) throw stat;
      if (!stat) return { ok: true, exists: false, root: expected };
      const fullCheck = await validateProfileRootSecure(dataRoot, profileRoot, id);
      if (!fullCheck.ok) return fullCheck;
      return { ok: true, exists: true, root: fullCheck.root };
    };

    const deletingMap = this._deletingProfileIds || (this._deletingProfileIds = new Map());
    this._activeProfileDeleteCount = (this._activeProfileDeleteCount || 0) + 1;
    for (const id of safeIds) {
      deletingMap.set(id, (deletingMap.get(id) || 0) + 1);
    }

    const runDelete = async () => {
      let stopped = 0;

      const isProfileTrashedAuthoritative = (id) => {
        if (this.usingSqlite && this.sqliteStore) {
          if (!this.sqliteStore.isOpen) return false;
          if (this.sqliteStore.db && typeof this.sqliteStore.db.prepare === 'function') {
            try {
              const row = this.sqliteStore.db.prepare('SELECT trashed FROM profiles WHERE id = ?').get(String(id));
              return Boolean(row && Number(row.trashed) === 1);
            } catch (_) {
              return false;
            }
          }
          try {
            const stored = this.sqliteStore.getProfile(id);
            return Boolean(stored?.trashed);
          } catch (_) {
            return false;
          }
        }
        return Boolean(this.profiles.get(id)?.trashed);
      };

      const shouldStopTargetBeforeLock = async (id) => {
        if (this.usingSqlite && this.sqliteStore) {
          if (!this._hasProfileInStoreSync(id)) return false;
          if (onlyIfTrashed && !isProfileTrashedAuthoritative(id)) return false;
          return true;
        }
        if (onlyIfTrashed && this.stateFile && fs.existsSync(this.stateFile)) {
          try {
            const candidate = await readEngineStateCandidate(this.stateFile);
            const saved = Array.isArray(candidate?.saved?.profiles)
              ? candidate.saved.profiles.find((p) => String(p?.id || '') === String(id))
              : null;
            return Boolean(saved?.trashed);
          } catch (_) {
            return false;
          }
        }
        if (!this.profiles.has(id)) return false;
        if (onlyIfTrashed && !this.profiles.get(id)?.trashed) return false;
        return true;
      };

      if (deleteData) {
        const preStopDataRoot = this.profileDataRootPath;
        for (const id of safeIds) {
          if (!this.profiles.has(id) && !this._hasProfileInStoreSync(id)) continue;
          const check = await validateDeleteTargetRoot(preStopDataRoot, path.join(preStopDataRoot, id), id);
          if (!check.ok) throw new Error('Isolation error: ' + check.message);
        }
      }

      let releaseStateLock = null;
      let crossDeleteLock = null;
      try {
        for (let stopPass = 0; stopPass < 3; stopPass += 1) {
          for (const id of safeIds) {
            if (!(await shouldStopTargetBeforeLock(id))) continue;
            if (this.running.has(id) || this.starting.has(id) || this.stopping.has(id)) {
              await this.stop(id);
              stopped += 1;
            }
          }
          releaseStateLock = await this._acquireProfileStateLock();
          const dataRootPreLock = this.profileDataRootPath;
          crossDeleteLock = await this._acquireCrossProcessDeleteLock(dataRootPreLock, { createDir: true });
          if (!this.usingSqlite) {
            await this._reloadJsonStateInLock();
          }
          const activeTarget = safeIds.find((id) => {
            if (this.usingSqlite && this.sqliteStore) {
              if (!this._hasProfileInStoreSync(id)) return false;
              if (onlyIfTrashed && !isProfileTrashedAuthoritative(id)) return false;
            } else {
              if (!this.profiles.has(id)) return false;
              if (onlyIfTrashed && !this.profiles.get(id)?.trashed) return false;
            }
            return this.running.has(id) || this.starting.has(id) || this.stopping.has(id);
          });
          if (!activeTarget) break;
          await this._releaseCrossProcessDeleteLock(crossDeleteLock).catch(() => {});
          crossDeleteLock = null;
          releaseStateLock();
          releaseStateLock = null;
          if (stopPass === 2) {
            throw new Error(`Profile ${activeTarget} is still active and cannot be safely deleted`);
          }
        }

        if (typeof this.flushPersistence === 'function') {
          await this.flushPersistence().catch(() => {});
        }

        const dataRoot = this.profileDataRootPath;
        if (!crossDeleteLock) {
          crossDeleteLock = await this._acquireCrossProcessDeleteLock(dataRoot, { createDir: true });
        }

        await this._recoverDeleteStagingLeftoversImpl({ crossProcessLockHeld: true });

        if (!this.usingSqlite) {
          await this._reloadJsonStateInLock();
        }

        const targets = [];
        for (const id of safeIds) {
          if (this.usingSqlite && this.sqliteStore) {
            if (!this.sqliteStore.isOpen) {
              throw new Error('SQLite store is not open');
            }
            const existsInSqlite = this._hasProfileInStoreSync(id);
            if (!existsInSqlite) {
              // Stale in-memory profile (already deleted in another process, possibly with deleteData=false):
              // evict stale cache only, never delete disk directory!
              this.profiles.delete(id);
              this.assignments.delete(id);
              this.networkInfo.delete(id);
              continue;
            }
            if (onlyIfTrashed && !isProfileTrashedAuthoritative(id)) continue;
            targets.push({ id, profileRoot: deleteData ? path.join(dataRoot, id) : null });
          } else {
            if (!this.profiles.has(id)) continue;
            if (onlyIfTrashed && !this.profiles.get(id)?.trashed) continue;
            targets.push({ id, profileRoot: deleteData ? path.join(dataRoot, id) : null });
          }
        }

        if (deleteData) {
          for (const target of targets) {
            const check = await validateDeleteTargetRoot(dataRoot, target.profileRoot, target.id);
            if (!check.ok) throw new Error('Isolation error: ' + check.message);
          }
        }

        const diskTargets = [];
        if (deleteData) {
          for (const target of targets) {
            const check = await validateDeleteTargetRoot(dataRoot, target.profileRoot, target.id);
            if (!check.ok) throw new Error('Isolation error: ' + check.message);
            if (check.exists) {
              diskTargets.push({ id: target.id, profileRoot: check.root });
            }
          }
        }

        let stagingDir = null;
        let resolvedStagingDir = null;
        let manifestPath = null;
        const startedAt = new Date().toISOString();
        const stagedItems = [];
        const acquiredLocks = [];
        let dbCommitted = false;

        const rollbackStagingDirs = async () => {
          if (!stagingDir) return [];
          const rollbackErrors = [];
          for (let i = stagedItems.length - 1; i >= 0; i -= 1) {
            const item = stagedItems[i];
            try {
              const existingTarget = await fsp.lstat(item.profileRoot).catch((err) => (err?.code === 'ENOENT' ? null : 'ERROR'));
              if (existingTarget !== null) {
                rollbackErrors.push(new Error(`Restore target already exists for ${item.id}`));
                continue;
              }
              await renameWithRetry(item.stagedPath, item.profileRoot);
              const lockEntry = acquiredLocks.find((l) => l.id === item.id);
              if (lockEntry) lockEntry.rolledBack = true;
            } catch (restoreErr) {
              rollbackErrors.push(restoreErr);
            }
          }
          if (rollbackErrors.length === 0) {
            await cleanupEmptyStagingDir(stagingDir).catch(() => {});
          } else {
            console.error(`[BrowserEngine] deleteProfiles rollback left ${rollbackErrors.length} item(s) in ${stagingDir}:`, rollbackErrors[0]?.message || rollbackErrors[0]);
          }
          return rollbackErrors;
        };

        try {
          if (deleteData && diskTargets.length > 0) {
            for (const target of diskTargets) {
              const procScan = await isolation.scanProcessesUsingProfileAsync(target.profileRoot);
              if (!procScan?.known) {
                const err = new Error(`Cannot verify whether profile ${target.id} is in use`);
                err.code = 'PROFILE_PROCESS_SCAN_FAILED';
                throw err;
              }
              const alivePids = (procScan.pids || []).filter(isPidAlive);
              if (alivePids.length > 0) {
                const err = new Error(`Profile ${target.id} is still in use by running browser process (pid ${alivePids[0]})`);
                err.code = 'PROFILE_LOCKED';
                err.pids = alivePids;
                throw err;
              }
              const profileLock = await acquireProfileLock(target.profileRoot, {
                profileId: target.id,
                operation: 'delete',
              });
              acquiredLocks.push({
                id: target.id,
                profileRoot: target.profileRoot,
                stagedPath: null,
                lock: profileLock,
                moved: false,
                rolledBack: false,
                removed: false,
              });
            }

            for (let attempt = 0; attempt < 4; attempt += 1) {
              const batchId = `${process.pid.toString(36)}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
              const candidateDir = path.join(dataRoot, `.ob-del-${batchId}`);
              const resolvedCandidate = path.resolve(candidateDir);
              activeDirs.add(resolvedCandidate);
              try {
                await fsp.mkdir(candidateDir, { mode: 0o700 });
                stagingDir = candidateDir;
                resolvedStagingDir = resolvedCandidate;
                break;
              } catch (mkdirErr) {
                activeDirs.delete(resolvedCandidate);
                if (mkdirErr?.code !== 'EEXIST' || attempt === 3) throw mkdirErr;
              }
            }

            manifestPath = path.join(stagingDir, '.manifest.json');
            try {
              await writeRawAtomically(manifestPath, JSON.stringify({
                kind: 'openbrowser-delete-staging',
                version: 1,
                pid: process.pid,
                startedAt,
                state: 'staging',
                ids: diskTargets.map((item) => item.id),
              }));
            } catch (manifestInitErr) {
              await cleanupEmptyStagingDir(stagingDir).catch(() => {});
              throw manifestInitErr;
            }

            for (const target of diskTargets) {
              const recheck = await validateProfileRootSecure(dataRoot, target.profileRoot, target.id);
              if (!recheck.ok) {
                const isoErr = new Error('Isolation error: ' + recheck.message);
                const rollbackErrors = await rollbackStagingDirs();
                if (rollbackErrors.length > 0) isoErr.rollbackErrors = rollbackErrors;
                throw isoErr;
              }
              const stagedPath = path.join(stagingDir, target.id);
              try {
                await renameWithRetry(target.profileRoot, stagedPath);
                stagedItems.push({ id: target.id, profileRoot: target.profileRoot, stagedPath });
                const lockEntry = acquiredLocks.find((l) => l.id === target.id);
                if (lockEntry) {
                  lockEntry.stagedPath = stagedPath;
                  lockEntry.moved = true;
                }
              } catch (stageErr) {
                const rollbackErrors = await rollbackStagingDirs();
                if (rollbackErrors.length > 0) stageErr.rollbackErrors = rollbackErrors;
                throw stageErr;
              }
            }
          }

          const targetIds = targets.map((t) => t.id);
          if (this.usingSqlite && this.sqliteStore && targetIds.length > 0) {
            try {
              const dbResult = this.sqliteStore.deleteProfiles(targetIds);
              if (dbResult && typeof dbResult.then === 'function') {
                await dbResult;
              }
            } catch (dbErr) {
              const rollbackErrors = await rollbackStagingDirs();
              if (rollbackErrors.length > 0) dbErr.rollbackErrors = rollbackErrors;
              throw dbErr;
            }
            dbCommitted = true;
            for (const id of targetIds) {
              this.profiles.delete(id);
              this.assignments.delete(id);
              this.networkInfo.delete(id);
            }
          } else if (targetIds.length > 0) {
            const removedFromMemory = [];
            for (const id of targetIds) {
              removedFromMemory.push({
                id,
                hadProfile: this.profiles.has(id),
                previousProfile: this.profiles.get(id),
                previousAssignments: this.assignments.get(id),
                previousNetwork: this.networkInfo.get(id),
                hadAssignments: this.assignments.has(id),
                hadNetwork: this.networkInfo.has(id),
              });
              this.profiles.delete(id);
              this.assignments.delete(id);
              this.networkInfo.delete(id);
            }
            try {
              await this.persist();
              this._updateJsonRawHashSync();
            } catch (persistErr) {
              for (const item of removedFromMemory) {
                if (item.hadProfile) this.profiles.set(item.id, item.previousProfile);
                if (item.hadAssignments) this.assignments.set(item.id, item.previousAssignments);
                if (item.hadNetwork) this.networkInfo.set(item.id, item.previousNetwork);
              }
              const rollbackErrors = await rollbackStagingDirs();
              if (rollbackErrors.length > 0) persistErr.rollbackErrors = rollbackErrors;
              throw persistErr;
            }
            dbCommitted = true;
          }

          let cleanupPending = false;
          if (stagingDir) {
            const committedAt = new Date().toISOString();
            const batchName = path.basename(stagingDir);
            let manifestWriteFailed = false;
            if (resolvedStagingDir) committedDirs.add(resolvedStagingDir);
            try {
              await writeRawAtomically(manifestPath, JSON.stringify({
                kind: 'openbrowser-delete-staging',
                version: 1,
                pid: process.pid,
                startedAt,
                committedAt,
                state: 'committed',
                ids: stagedItems.map((item) => item.id),
              }));
            } catch (manifestErr) {
              manifestWriteFailed = true;
              console.warn(`[BrowserEngine] Failed to mark staging manifest committed at ${manifestPath}: ${manifestErr?.message || manifestErr}`);
              await this._markCommittedDeleteBatch(batchName, stagedItems.map((item) => item.id), committedAt);
            }
            for (const item of stagedItems) {
              try {
                await rmWithRetry(item.stagedPath);
                const lockEntry = acquiredLocks.find((l) => l.id === item.id);
                if (lockEntry) lockEntry.removed = true;
              } catch (rmErr) {
                cleanupPending = true;
                console.warn(`[BrowserEngine] Deferred cleanup for deleted profile ${item.id} at ${item.stagedPath}: ${rmErr?.message || rmErr}`);
              }
            }
            if (!cleanupPending) {
              try {
                await cleanupEmptyStagingDir(stagingDir);
                if (resolvedStagingDir) committedDirs.delete(resolvedStagingDir);
                if (manifestWriteFailed) {
                  await this._clearCommittedDeleteBatch(batchName);
                }
              } catch (rmDirErr) {
                cleanupPending = true;
                console.warn(`[BrowserEngine] Deferred cleanup for staging dir ${stagingDir}: ${rmDirErr?.message || rmDirErr}`);
              }
            } else if (!manifestWriteFailed) {
              // Manifest already durably records committed state; clear fallback if any
              await this._clearCommittedDeleteBatch(batchName);
            }
          }

          this.emit({ type: 'profiles', action: 'delete', ids: targetIds });
          this.emit({ type: 'extensions' });
          const result = {
            success: true,
            deleted: targetIds.length,
            stopped,
            dataDeleted: Boolean(deleteData),
            ids: targetIds,
          };
          if (cleanupPending) {
            result.cleanupPending = true;
          }
          return result;
        } finally {
          const releaseStagedProfileLockSafely = async (targetDir, lock) => {
            if (!targetDir || !lock?.token) return false;
            const dirStat = await fsp.lstat(targetDir).catch(() => null);
            if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
            const file = lockPath(targetDir);
            const fileStat = await fsp.lstat(file).catch(() => null);
            if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
            let existing;
            try {
              existing = JSON.parse(await fsp.readFile(file, 'utf8'));
            } catch (_) {
              return false;
            }
            const norm = (v) => (process.platform === 'win32'
              ? path.resolve(String(v || '')).toLowerCase()
              : path.resolve(String(v || '')));
            if (!existing || existing.pid !== lock.pid || existing.token !== lock.token) return false;
            if (existing.profileRoot != null && norm(existing.profileRoot) !== norm(lock.profileRoot)) return false;
            await fsp.rm(file, { force: true }).catch(() => {});
            return !fs.existsSync(file);
          };

          for (const lockEntry of acquiredLocks) {
            if (lockEntry.removed) continue;
            if (lockEntry.moved && !lockEntry.rolledBack) {
              await releaseStagedProfileLockSafely(lockEntry.stagedPath, lockEntry.lock).catch(() => {});
            } else {
              await releaseProfileLock(lockEntry.profileRoot, lockEntry.lock).catch(() => {});
            }
          }
          if (resolvedStagingDir) {
            activeDirs.delete(resolvedStagingDir);
          }
        }
      } finally {
        await this._releaseCrossProcessDeleteLock(crossDeleteLock).catch(() => {});
        if (releaseStateLock) releaseStateLock();
      }
    };

    const prev = this._deleteProfilesQueue || Promise.resolve();
    const queued = prev.then(runDelete, runDelete).finally(() => {
      for (const id of safeIds) {
        const count = deletingMap.get(id) || 0;
        if (count <= 1) deletingMap.delete(id);
        else deletingMap.set(id, count - 1);
      }
      this._activeProfileDeleteCount = Math.max(0, (this._activeProfileDeleteCount || 1) - 1);
    });
    this._deleteProfilesQueue = queued.catch(() => {});
    return queued;
  }

  getProfileCounts() {
    if (this.usingSqlite && this.sqliteStore) {
      return this.sqliteStore.getProfileCounts();
    }
    let total = 0;
    let active = 0;
    let trashed = 0;
    let ungrouped = 0;
    const byGroup = {};
    for (const p of this.profiles.values()) {
      total += 1;
      if (p.trashed) {
        trashed += 1;
      } else {
        active += 1;
        const gid = p.groupId;
        if (!gid || gid === '') {
          ungrouped += 1;
        } else {
          byGroup[gid] = (byGroup[gid] || 0) + 1;
        }
      }
    }
    return { total, active, trashed, ungrouped, byGroup };
  }

  getNextProfileNumber() {
    if (this.usingSqlite && this.sqliteStore) {
      return this.sqliteStore.getNextProfileNumber();
    }
    let max = 0;
    for (const p of this.profiles.values()) {
      const num = Number.isInteger(p.number) ? p.number : Number(p.number);
      if (Number.isFinite(num) && num > max) max = num;
    }
    return max + 1;
  }

  status() { return [...this.profiles.values()].map((profile) => ({ ...profile, ...this.publicRunning(profile.id), network: this.networkInfo.get(profile.id) || null, assignedExtensions: [...(this.assignments.get(profile.id) || [])] })); }

  getProfile(id) {
    const key = String(id);
    if (this.usingSqlite && this.sqliteStore) {
      const stored = this.sqliteStore.getProfile(key);
      if (stored) {
        const sanitized = this.sanitizeProfile(stored);
        if (stored.fingerprint && !sanitized.fingerprint) {
          sanitized.fingerprint = stored.fingerprint;
        }
        if (stored.cookies && !sanitized.cookies) {
          sanitized.cookies = stored.cookies;
        }
        return sanitized;
      }
    }
    const mem = this.profiles.get(key);
    return mem ? this.sanitizeProfile(mem) : null;
  }

  queryProfilesPage(options = {}) {
    if (this.usingSqlite && this.sqliteStore) {
      const result = this.sqliteStore.queryProfilesPage(options);
      const rows = result.rows.map((row) => ({
        ...row,
        ...this.publicRunning(row.id),
        network: this.networkInfo.get(row.id) || null,
        assignedExtensions: [...(this.assignments.get(row.id) || [])],
      }));
      return {
        ...result,
        rows,
        counts: result.counts || this.getProfileCounts(),
      };
    }

    // 非 SQLite 回退（旧 JSON 环境全量降级）
    const all = [...this.profiles.values()];
    const filters = options.filters || {};
    const filtered = all.filter((p) => {
      if (typeof filters.trashed === 'boolean') {
        if (Boolean(p.trashed) !== filters.trashed) return false;
      } else if (typeof filters.trashed === 'number') {
        if (Boolean(p.trashed) !== Boolean(filters.trashed)) return false;
      } else if (filters.activeGroupFilter === 'trash') {
        if (!p.trashed) return false;
      } else if (filters.trashed !== 'all' && !filters.includeTrashed) {
        if (p.trashed) return false;
      }

      const targetGroup = filters.groupId !== undefined ? filters.groupId : filters.activeGroupFilter;
      if (targetGroup === 'ungrouped' || targetGroup === '') {
        if (p.groupId && p.groupId !== '') return false;
      } else if (targetGroup && targetGroup !== 'all' && targetGroup !== 'trash') {
        if (String(p.groupId) !== String(targetGroup)) return false;
      }

      if (filters.id && String(p.id) !== String(filters.id)) {
        return false;
      }

      const term = String(filters.name || filters.query || filters.search || '').trim().toLowerCase();
      if (term) {
        const idStr = String(p.id || '').toLowerCase();
        const nameStr = String(p.name || '').toLowerCase();
        const titleStr = String(p.title || '').toLowerCase();
        const tagStr = String(p.tag || (Array.isArray(p.tags) ? p.tags.join(' ') : '') || '').toLowerCase();
        const proxyStr = String(p.proxy || '').toLowerCase();
        if (!idStr.includes(term) && !nameStr.includes(term) && !titleStr.includes(term) && !tagStr.includes(term) && !proxyStr.includes(term)) {
          return false;
        }
      }
      return true;
    });

    const rawSort = options.sort;
    let sortCol = 'number';
    let sortDir = 'ASC';
    if (typeof rawSort === 'string') {
      const parts = rawSort.trim().split(/\s+/);
      if (parts[0]) sortCol = parts[0].toLowerCase();
      if (parts[1] && /^desc$/i.test(parts[1])) sortDir = 'DESC';
    } else if (rawSort && typeof rawSort === 'object') {
      if (rawSort.field) sortCol = String(rawSort.field).toLowerCase();
      if (rawSort.order && /^desc$/i.test(String(rawSort.order))) sortDir = 'DESC';
    }
    const dirMult = sortDir === 'DESC' ? -1 : 1;
    filtered.sort((a, b) => {
      if (sortCol === 'name') {
        return dirMult * String(a.name || a.id).localeCompare(String(b.name || b.id));
      }
      if (sortCol === 'createdat' || sortCol === 'created_at') {
        return dirMult * String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      }
      if (sortCol === 'updatedat' || sortCol === 'updated_at') {
        return dirMult * String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
      }
      const numA = a.number != null ? Number(a.number) : 0;
      const numB = b.number != null ? Number(b.number) : 0;
      return dirMult * (numA - numB);
    });

    const page = Math.max(1, Number.parseInt(options.page, 10) || 1);
    const pageSize = Math.max(1, Math.min(1000, Number.parseInt(options.pageSize, 10) || 50));
    const total = filtered.length;
    const offset = (page - 1) * pageSize;
    const sliced = filtered.slice(offset, offset + pageSize);
    const rows = sliced.map((profile) => {
      const noteVal = profile.note ?? profile.notes ?? '';
      return {
        id: profile.id,
        number: profile.number != null ? Number(profile.number) : null,
        name: profile.name,
        title: profile.title || '',
        groupId: profile.groupId || null,
        browser: profile.browser || 'Google Chrome',
        proxy: profile.proxy || 'direct',
        proxyId: profile.proxyId || null,
        networkMode: profile.networkMode || 'direct',
        corrupted: false,
        tag: profile.tag || '',
        tags: Array.isArray(profile.tags) ? profile.tags : (profile.tag ? [profile.tag] : []),
        note: noteVal,
        notes: profile.notes ?? noteVal,
        allowFailedProxy: Boolean(profile.allowFailedProxy),
        exitIp: profile.exitIp || null,
        exitCountryCode: profile.exitCountryCode || null,
        exitCheckedAt: profile.exitCheckedAt || null,
        platform: profile.platform ? { type: profile.platform.type, startUrl: profile.platform.startUrl } : undefined,
        os: profile.os,
        running: this.running.has(profile.id),
        trashed: Boolean(profile.trashed),
        trashedAt: profile.trashedAt || null,
        createdAt: profile.createdAt || null,
        updatedAt: profile.updatedAt || null,
        _isSummaryProjection: true,
        ...this.publicRunning(profile.id),
        network: this.networkInfo.get(profile.id) || null,
        assignedExtensions: [...(this.assignments.get(profile.id) || [])],
      };
    });

    return { total, page, pageSize, rows, counts: this.getProfileCounts() };
  }

  async resolveProfileProxyConfig(profile, { allowExtract = true } = {}) {
    const working = this.resolveStoredProxyProfile(this.sanitizeProfile(profile));
    let lastError = null;
    const candidates = [];
    const pushCandidate = (value, source) => {
      const raw = String(value || '').trim();
      if (!raw || /^(direct|offline|none)$/i.test(raw)) return;
      if (candidates.some((item) => item.raw === raw)) return;
      candidates.push({ raw, source });
    };
    pushCandidate(working.proxy, 'primary');
    for (const item of working.proxyMeta?.backupProxies || []) pushCandidate(item, 'backup');
    if (allowExtract) {
      const extractUrl = String(working.proxyMeta?.apiExtractUrl || '').trim();
      if (extractUrl) {
        try {
          const extracted = await extractProxyFromApi(extractUrl);
          const raw = extracted.raw || (
            extracted.protocol + '://'
            + (extracted.username ? (encodeURIComponent(extracted.username) + ':' + encodeURIComponent(extracted.password) + '@') : '')
            + extracted.host + ':' + extracted.port
          );
          pushCandidate(raw, 'api');
        } catch (error) {
          lastError = error;
        }
      }
    }
    if (!candidates.length) {
      if (lastError) throw lastError;
      throw new Error('Direct environments do not have a proxy exit to inspect');
    }
    const errors = [];
    for (const candidate of candidates) {
      try {
        const config = parseProxy(candidate.raw);
        if (!config) continue;
        return { profile: working, config, raw: candidate.raw, source: candidate.source };
      } catch (error) {
        errors.push(String(error.message || error));
      }
    }
    throw new Error(errors[0] || '代理配置无效');
  }

  fingerprintPatchFromNetwork(network = {}, profile = {}) {
    const privacy = { ...(profile.privacy || {}) };
    const language = resolveProfileLanguage({
      ...profile,
      privacy: { ...privacy, languageMode: privacy.languageMode || 'ip' },
    }, network);
    const timezone = resolveProfileTimezone(profile, network);
    const tzMode = String(privacy.timezoneMode || 'ip').trim().toLowerCase();
    const patch = {
      exitIp: network.ip || '',
      exitCountryCode: network.countryCode || '',
      exitTimezone: tzMode === 'real' ? '' : (timezone || network.timezone || ''),
      exitLatitude: network.latitude ?? null,
      exitLongitude: network.longitude ?? null,
      exitCheckedAt: network.checkedAt || new Date().toISOString(),
      language,
      privacy: { ...privacy },
    };
    if ((tzMode === 'ip' || tzMode === 'custom') && timezone) {
      patch.privacy.timezoneMode = privacy.timezoneMode || 'ip';
      patch.privacy.timezone = timezone;
    }
    if ((privacy.languageMode === 'ip' || privacy.langFromIp !== false) && language) {
      patch.privacy.languageMode = privacy.languageMode || 'ip';
      patch.language = language;
    }
    return patch;
  }

  applyNetworkToProfile(profile, network, { persist = false } = {}) {
    const patch = this.fingerprintPatchFromNetwork(network, profile);
    const next = this.sanitizeProfile({
      ...profile,
      ...patch,
      privacy: {
        ...(profile.privacy || {}),
        ...(patch.privacy || {}),
      },
    });
    this.profiles.set(next.id, next);
    this.networkInfo.set(next.id, network);
    if (persist) this.persist().catch(() => {});
    this.emit({ type: 'status', id: next.id, running: this.running.has(next.id), network, profile: next });
    return { profile: next, network, patch };
  }

  async testProxy(raw, options = {}) {
    this._proxyTests ||= new Map();
    const profile = this.sanitizeProfile(raw);
    const key = JSON.stringify([profile.id, profile.proxy, profile.proxyMeta, options]);
    if (this._proxyTests.has(key)) return this._proxyTests.get(key);
    const task = this._testProxy(raw, options);
    this._proxyTests.set(key, task);
    try { return await task; }
    finally { if (this._proxyTests.get(key) === task) this._proxyTests.delete(key); }
  }

  async _testProxy(raw, options = {}) {
    const profile = this.sanitizeProfile(raw);
    const forcedRaw = String(options.proxy || options.forcedProxy || '').trim();
    let resolved;
    if (forcedRaw && !/^(direct|offline|none)$/i.test(forcedRaw)) {
      const config = parseProxy(forcedRaw);
      if (!config) throw new Error('代理配置无效');
      resolved = { profile, config, raw: forcedRaw, source: options.proxySource || 'forced' };
    } else {
      resolved = await this.resolveProfileProxyConfig(profile, { allowExtract: options.allowExtract !== false });
    }
    try {
      const result = await lookupProxyCountry(resolved.config, {
        force: true,
        totalTimeoutMs: options.totalTimeoutMs || DEFAULT_PROBE_TOTAL_TIMEOUT_MS,
        attemptTimeoutMs: options.attemptTimeoutMs || DEFAULT_PROBE_ATTEMPT_TIMEOUT_MS,
        includeRisk: options.includeRisk === true,
        ipChannel: profile.proxyMeta?.ipChannel,
        // Cold cache + a rate-limited probe service: the profile's last known exit is a valid
        // degradation source, otherwise a 429 would look like a dead proxy.
        profile,
        exitIp: profile.exitIp,
        exitCountryCode: profile.exitCountryCode,
        exitTimezone: profile.exitTimezone,
      });
      return {
        ...result,
        protocol: resolved.config.protocol,
        endpoint: resolved.config.host + ':' + resolved.config.port,
        proxySource: resolved.source,
        proxyRaw: resolved.raw,
        errorClass: null,
      };
    } catch (error) {
      const err = new Error(error.message || String(error));
      err.code = error.code;
      err.probeUnavailable = error.probeUnavailable === true;
      err.errorClass = error.errorClass || classifyProxyError(error);
      err.latencyMs = error.latencyMs;
      throw err;
    }
  }

  async checkProxy(raw, options = {}) {
    const profile = this.restoreStoredProxyCredentials(
      this.resolveStoredProxyProfile(this.sanitizeProfile(raw)),
      raw,
    );
    const existedAtEntry = (this.usingSqlite && this.sqliteStore)
      ? this._hasProfileInStoreSync(profile.id)
      : Boolean(this.stateFile && fs.existsSync(this.stateFile) && this.profiles?.has(profile.id));
    const network = await this.testProxy(profile, options);
    const applied = this.applyNetworkToProfile(profile, network, { persist: false });
    // A successful manual check may be followed immediately by app shutdown. Do not
    // acknowledge it until the durable engine state contains the new exit details.
    if (options.persist) {
      if (typeof this._persistSingleProfileSafe === 'function') {
        await this._persistSingleProfileSafe(applied.profile, { onlyIfExisting: existedAtEntry });
      } else {
        await this.persist();
      }
    }
    return {
      ...network,
      appliedFingerprint: applied.patch,
      profile: applied.profile,
    };
  }

  async refreshProfileProxy(raw) {
    const profile = this.restoreStoredProxyCredentials(
      this.resolveStoredProxyProfile(this.sanitizeProfile(raw)),
      raw,
    );
    const refreshUrl = String(profile.proxyMeta?.refreshUrl || '').trim();
    const extractUrl = String(profile.proxyMeta?.apiExtractUrl || '').trim();
    // refreshUrl and apiExtractUrl stay separate: refresh rotates; extract re-reads endpoint.
    if (!refreshUrl && !extractUrl) throw new Error('未配置刷新 URL 或提取 URL');
    const refresh = refreshUrl
      ? await invokeProxyRefresh(refreshUrl)
      : { ok: true, skipped: true, reason: 'no-refresh-url' };
    let nextProfile = profile;
    let extractError = null;
    if (extractUrl) {
      try {
        const extracted = await extractProxyFromApi(extractUrl);
        const rawProxy = extracted.raw || (
          extracted.protocol + '://'
          + (extracted.username ? (encodeURIComponent(extracted.username) + ':' + encodeURIComponent(extracted.password) + '@') : '')
          + extracted.host + ':' + extracted.port
        );
        nextProfile = this.sanitizeProfile({ ...profile, networkMode: 'proxy', proxy: rawProxy });
        this.profiles.set(nextProfile.id, nextProfile);
      } catch (error) {
        extractError = error;
        if (!profile.proxy || /^(direct|offline|none)$/i.test(String(profile.proxy))) {
          throw new Error('动态代理提取失败：' + (error.message || error));
        }
      }
    }
    const network = await this.checkProxy(nextProfile, { allowExtract: false, persist: true });
    return {
      refresh,
      network,
      profile: this.profiles.get(nextProfile.id),
      extractError: extractError ? String(extractError.message || extractError) : null,
    };
  }

  async prepareProfileProxyForStart(profile) {
    let working = this.resolveStoredProxyProfile(this.sanitizeProfile(profile));
    const meta = working.proxyMeta || {};
    if (working.networkMode === 'direct') return working;
    if (!working.proxy || /^(direct|offline|none)$/i.test(String(working.proxy))) {
      const backup = (meta.backupProxies || []).find((value) => value && !/^(direct|offline|none)$/i.test(String(value)));
      if (backup) working = this.sanitizeProfile({ ...working, proxy: backup, networkMode: 'proxy' });
    }
    if ((!working.proxy || /^(direct|offline|none)$/i.test(String(working.proxy))) && !meta.apiExtractUrl) {
      throw Object.assign(new Error('代理模式缺少有效节点，请配置代理或明确选择本地直连'), { code: 'proxy-required' });
    }
    const allowBroken = Boolean(meta.allowFailedProxy || meta.ignoreBrokenProxy || working.allowFailedProxy || working.ignoreBrokenProxy);
    if (this.proxyStore && !allowBroken && typeof this.proxyStore.assertLaunchAvailable === 'function') {
      const proxyItem = (working.proxyId ? this.proxyStore.get?.(working.proxyId) : null)
        || this.proxyStore.list?.().find((item) => item.raw === working.proxy);
      if (proxyItem) {
        this.proxyStore.assertLaunchAvailable(proxyItem, { allowBroken });
      }
    }
    const hasProxy = working.proxy && !/^(direct|offline|none)$/i.test(String(working.proxy));
    const extractUrl = String(meta.apiExtractUrl || '').trim();
    // Align with refreshProfileProxy: refresh first (rotate IP), then extract current endpoint.
    if (meta.refreshOnStart && String(meta.refreshUrl || '').trim()) {
      try {
        await invokeProxyRefresh(meta.refreshUrl);
      } catch (error) {
        this.emit({ type: 'proxy-error', id: working.id, message: '启动前刷新代理失败：' + (error.message || error) });
        throw new Error('启动前刷新代理失败：' + (error.message || error));
      }
    }
    if (extractUrl) {
      try {
        const extracted = await extractProxyFromApi(extractUrl);
        const rawProxy = extracted.raw || (
          extracted.protocol + '://'
          + (extracted.username ? (encodeURIComponent(extracted.username) + ':' + encodeURIComponent(extracted.password) + '@') : '')
          + extracted.host + ':' + extracted.port
        );
        working = this.sanitizeProfile({ ...working, networkMode: 'proxy', proxy: rawProxy });
      } catch (error) {
        if (!hasProxy) throw new Error('动态代理提取失败：' + (error.message || error));
        this.emit({
          type: 'proxy-warn',
          id: working.id,
          code: 'extract-error',
          message: '动态代理提取失败，继续使用静态代理：' + (error.message || error),
          extractError: String(error.message || error),
        });
      }
    }
    const shouldCheck = working.networkMode === 'proxy';
    if (shouldCheck && working.proxy && !/^(direct|offline|none)$/i.test(String(working.proxy))) {
      const candidates = [];
      const push = (value) => {
        const raw = String(value || '').trim();
        if (!raw || /^(direct|offline|none)$/i.test(raw)) return;
        if (!candidates.includes(raw)) candidates.push(raw);
      };
      push(working.proxy);
      for (const item of meta.backupProxies || []) push(item);
      let lastError = null;
      let ok = false;
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        try {
          const network = await this.testProxy(working, {
            allowExtract: false,
            proxy: candidate,
            proxySource: index === 0 ? 'primary' : 'backup',
          });
          working = this.sanitizeProfile({ ...working, networkMode: 'proxy', proxy: network.proxyRaw || candidate });
          this.applyNetworkToProfile(working, network, { persist: false });
          ok = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!ok && lastError) {
        // A rate-limited or unreachable exit-probe service is NOT a dead proxy. Treating a 429 as
        // "proxy not ready" would block startup on a healthy tunnel. But we may only continue when
        // the exit geography is still knowable: without it the timezone/language cannot be aligned
        // to the real exit, and starting anyway would leak the host timezone.
        const probeUnavailable = lastError.code === 'probe-unavailable'
          || lastError.errorClass === 'probe-unavailable'
          || lastError.probeUnavailable === true;
        if (probeUnavailable) {
          const hasExitGeo = Boolean(
            working.exitIp
            || working.exitCountryCode
            || working.exitTimezone
            || working.privacy?.timezone
            || this.networkInfo.get(working.id)?.ip
          );
          if (hasExitGeo && lastError.transportVerified === true) {
            this.emit({
              type: 'proxy-warn',
              id: working.id,
              code: 'probe-unavailable',
              message: '出口探测服务受限（限频或超时），代理链路未见异常，已复用环境既有出口信息继续启动',
            });
            return working;
          }
          const probeMsg = '出口探测服务暂时不可用（限频或超时），且该环境尚无可用出口信息。为避免时区/语言与真实出口不一致而暴露指纹，已停止启动。请稍后重试，或点击「测试」强制刷新出口探测。';
          this.emit({
            type: 'proxy-error',
            id: working.id,
            code: 'probe-unavailable',
            message: probeMsg,
            policy: 'block',
          });
          throw Object.assign(new Error(probeMsg), { code: 'probe-unavailable' });
        }
        const message = '代理连接失败，已停止启动：' + (lastError.message || lastError);
        this.emit({ type: 'proxy-error', id: working.id, code: 'proxy-not-ready', message, policy: 'block' });
        throw Object.assign(new Error(message), { code: 'proxy-not-ready', errorClass: lastError.errorClass });
      }
    }
    return working;
  }

  async readExtension(directory, builtIn = false) {
    const extensionPath = await assertExtensionTreeSafe(directory);
    const manifestPath = path.join(extensionPath, 'manifest.json'); const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (![2, 3].includes(manifest.manifest_version) || typeof manifest.name !== 'string' || typeof manifest.version !== 'string') throw new Error('The selected folder does not contain a valid Chrome extension manifest');
    let messages = {}; const locale = String(manifest.default_locale || 'en').replace(/[^a-zA-Z0-9_-]/g, '');
    for (const candidate of [locale, 'en', 'en_US', 'zh_CN']) { try { messages = JSON.parse(await fsp.readFile(path.join(extensionPath, '_locales', candidate, 'messages.json'), 'utf8')); if (Object.keys(messages).length) break; } catch (_) {} }
    const localized = (text) => { const match = String(text || '').match(/^__MSG_([^_].*?)__$/i); return match && messages[match[1]]?.message ? String(messages[match[1]].message) : String(text || ''); };
    const iconSource = this.extensionIconSource(manifest);
    let iconUrl = null;
    if (iconSource) {
      const iconPath = path.resolve(extensionPath, iconSource.replace(/^[/\\]+/, ''));
      if (isPathInsideOrEqual(iconPath, extensionPath)) {
        try {
          const iconRealPath = await fsp.realpath(iconPath);
          const iconStat = await fsp.lstat(iconPath);
          if (!iconStat.isSymbolicLink() && iconStat.isFile() && isPathInsideOrEqual(iconRealPath, extensionPath)) iconUrl = pathToFileURL(iconRealPath).toString();
        } catch (_) {}
      }
    }
    const id = crypto.createHash('sha256').update(extensionPath.toLowerCase()).digest('hex').slice(0, 20);
    return { id, name: localized(manifest.name), version: manifest.version, description: localized(manifest.description), manifestVersion: manifest.manifest_version, path: extensionPath, iconUrl, builtIn, addedAt: new Date().toISOString() };
  }

  extensionIconSource(manifest) {
    const iconSets = [manifest.icons, manifest.action?.default_icon, manifest.browser_action?.default_icon, manifest.page_action?.default_icon];
    for (const iconSet of iconSets) {
      if (typeof iconSet === 'string') return iconSet;
      if (!iconSet || typeof iconSet !== 'object') continue;
      const candidates = Object.entries(iconSet)
        .filter(([, value]) => typeof value === 'string')
        .sort(([left], [right]) => Number(right) - Number(left));
      if (candidates[0]) return candidates[0][1];
    }
    return null;
  }

  async addExtension(directory) { const value = await this.readExtension(directory, false); this.extensions.set(value.id, value); await this.persist(); this.emit({ type: 'extensions' }); return value; }
  async addStoreExtension(url, fetchPackage) { const value = await addChromeStoreExtension(url, this.app.getPath('userData'), (directory, builtIn) => this.readExtension(directory, builtIn), fetchPackage); this.extensions.set(value.id, value); await this.persist(); this.emit({ type: 'extensions' }); return value; }
  listExtensions() {
    const profileIds = [...this.profiles.keys()];
    return [...this.extensions.values()].map((item) => {
      const assignedProfileIds = profileIds.filter((id) => (this.assignments.get(id) || new Set()).has(item.id));
      return { ...item, assignedProfiles: assignedProfileIds.length, assignedProfileIds, enabledAll: profileIds.length > 0 && assignedProfileIds.length === profileIds.length };
    });
  }
  async assignExtension(extensionId, profileIds, enabled) {
    if (!this.extensions.has(extensionId)) throw new Error('Unknown extension');
    if (!Array.isArray(profileIds) || profileIds.length > 1000) throw new Error('Invalid profile list');
    for (const profileId of profileIds) { const safe = assertProfileId(profileId); const set = this.assignments.get(safe) || new Set(); if (enabled) set.add(extensionId); else set.delete(extensionId); this.assignments.set(safe, set); }
    await this.persist(); this.emit({ type: 'extensions' }); return { success: true, restartRequired: profileIds.filter((id) => this.running.has(id)) };
  }
  async reloadExtension(id) {
    const existing = this.extensions.get(id);
    if (!existing) throw new Error('Unknown extension');
    if (!fs.existsSync(existing.path)) throw new Error('Extension path does not exist');
    const updated = await this.readExtension(existing.path, Boolean(existing.builtIn));
    updated.addedAt = existing.addedAt || updated.addedAt;
    this.extensions.set(id, updated);
    await this.persist();
    this.emit({ type: 'extensions' });
    return updated;
  }
  async reloadAllExtensions() {
    const results = [];
    for (const [id, ext] of this.extensions.entries()) {
      if (fs.existsSync(ext.path)) {
        try {
          const updated = await this.readExtension(ext.path, Boolean(ext.builtIn));
          updated.addedAt = ext.addedAt || updated.addedAt;
          this.extensions.set(id, updated);
          results.push(updated);
        } catch (e) {
          console.warn('[extensions] Failed to reload extension ' + id + ':', e.message);
        }
      }
    }
    await this.persist();
    this.emit({ type: 'extensions' });
    return results;
  }
  async removeExtension(id) {
    const value = this.extensions.get(id);
    if (!value || value.builtIn) throw new Error('Built-in extension cannot be removed');
    this.extensions.delete(id);
    for (const set of this.assignments.values()) set.delete(id);
    if (this.usingSqlite && this.sqliteStore) {
      this.sqliteStore.deleteExtension(id);
    }
    await this.persist();
    return { success: true };
  }
  on(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(value) { for (const listener of this.listeners) listener(value); }
  runningWithCdp(ids) {
    return ids.map((id) => ({ id, item: this.running.get(id) }))
      .filter((entry) => entry.item?.port && !entry.item.cleanedUp && !entry.item.stopping);
  }
  async sessions({ summary = false } = {}) {
    const entries = this.runningWithCdp([...this.running.keys()]);
    const result = new Array(entries.length);
    let cursor = 0;
    const current = ({ id, item }) => this.running.get(id) === item && !item.stopping && !item.cleanedUp;
    const collect = async () => {
      while (cursor < entries.length) {
        const index = cursor++;
        const entry = entries[index];
        if (!current(entry)) continue;
        const { id, item } = entry;
        const row = { id, port: item.port, browser: item.browser?.name, tabs: [] };
        try { row.tabs = await cdp.tabs(item.port); }
        catch (error) { row.error = String(error?.message || error); }
        result[index] = row;
      }
    };
    // Bound outstanding loopback requests; completion order must not change the default master.
    await Promise.all(Array.from({ length: Math.min(8, entries.length) }, collect));
    return result.filter((row, index) => current(entries[index])).map((row) => {
      const profile = this.profiles.get(row.id);
      if (!summary) return { ...row, profile };
      // Only the sync panel needs this projection. Keep the full tab-list API unchanged.
      const { id = row.id, number, name, title, tag, browser, kernelVersion } = profile || {};
      return {
        ...row, profile: { id, number, name, title, tag, browser, kernelVersion },
        tabCount: row.tabs.length,
        tabs: row.tabs.slice(0, 6).map(({ title, url }) => ({ title, url })),
      };
    });
  }
  async startCookieRobot(profileId, config = {}) {
    const safeId = String(profileId || '').trim();
    const item = this.running.get(safeId);
    if (!item || item.stopping || item.cleanedUp) {
      const err = new Error(`Environment ${safeId} is not currently running`);
      err.code = 'PROFILE_NOT_RUNNING';
      throw err;
    }
    if (item.stoppingCookieRobot) {
      await item.stoppingCookieRobot;
    }
    if (item.cookieRobot && item.cookieRobot.isRunning()) {
      const err = new Error(`CookieRobot is already running for environment ${safeId}`);
      err.code = 'ROBOT_ALREADY_RUNNING';
      throw err;
    }

    const safeConfig = { ...(config || {}) };
    delete safeConfig.recordFile;

    const robot = new CookieRobot({
      port: item.port,
      cdpConnection: item.cdpConnection,
      profileId: safeId,
      profile: item.profile,
      root: item.root,
      config: safeConfig,
      emit: (evt) => {
        this.emit(evt);
      },
    });

    item.cookieRobot = robot;

    robot.start().catch((err) => {
      this.emit({
        type: 'robot-failed',
        id: safeId,
        profileId: safeId,
        error: err.message,
      });
    }).finally(() => {
      if (item.cookieRobot === robot) {
        item.cookieRobot = null;
      }
    });

    return {
      started: true,
      profileId: safeId,
      status: robot.getStatus(),
    };
  }
  async stopCookieRobot(profileId) {
    const safeId = String(profileId || '').trim();
    const item = this.running.get(safeId);
    if (item?.stoppingCookieRobot) {
      await item.stoppingCookieRobot;
      return { success: true, stopped: true, profileId: safeId };
    }
    if (!item?.cookieRobot) {
      return { success: false, message: 'CookieRobot is not running for this profile' };
    }
    const stoppingPromise = (async () => {
      try {
        await item.cookieRobot.stop();
      } finally {
        item.cookieRobot = null;
        item.stoppingCookieRobot = null;
      }
    })();
    item.stoppingCookieRobot = stoppingPromise;
    await stoppingPromise;
    return { success: true, stopped: true, profileId: safeId };
  }
  getCookieRobotRecords(profileId) {
    const safeId = String(profileId || '').trim();
    const item = this.running.get(safeId);
    if (item?.cookieRobot) {
      return item.cookieRobot.getRecords();
    }
    const profile = this.getProfile(safeId) || this.profiles.get(safeId);
    const root = item?.root || (profile ? path.join(this.profileDataRootPath, safeId) : null);
    if (root) {
      const recordFile = path.join(root, 'cookie-robot-history.jsonl');
      if (fs.existsSync(recordFile)) {
        try {
          const stat = fs.statSync(recordFile);
          let content = '';
          const maxBytes = 1024 * 1024; // 1MB
          if (stat.size > maxBytes) {
            const fd = fs.openSync(recordFile, 'r');
            const buffer = Buffer.alloc(maxBytes);
            fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
            fs.closeSync(fd);
            content = buffer.toString('utf8');
            const firstNewline = content.indexOf('\n');
            if (firstNewline !== -1) {
              content = content.slice(firstNewline + 1);
            }
          } else {
            content = fs.readFileSync(recordFile, 'utf8');
          }
          const lines = content.trim().split('\n').filter(Boolean);
          const records = lines.slice(-2000).map((l) => {
            try { return JSON.parse(l); } catch (_) { return null; }
          }).filter(Boolean);
          return records;
        } catch (_) {}
      }
    }
    return [];
  }
  getCookieRobotStatus(profileId) {
    const safeId = String(profileId || '').trim();
    const item = this.running.get(safeId);
    if (item?.cookieRobot) return item.cookieRobot.getStatus();
    return { running: false, profileId: safeId };
  }
  /**
   * Per-profile typing lock shared by the Local API and RPA type steps so
   * keystrokes from different callers never interleave on one profile.
   * `fn` runs only after every earlier holder of the same profile id settles.
   */
  async withTypingLock(profileId, fn) {
    if (!this._typingLocks) this._typingLocks = new Map();
    const key = String(profileId);
    const prev = this._typingLocks.get(key) || Promise.resolve();
    let release;
    const lock = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => lock);
    this._typingLocks.set(key, tail);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this._typingLocks.get(key) === tail) this._typingLocks.delete(key);
    }
  }

  async dispatchHumanTyping(profileId, targetDescription, text, options = {}) {
    const id = String(profileId || '').trim();
    if (!id) throw new Error('profileId is required');
    const item = this.running.get(id);
    if (!item || !item.port || item.cleanedUp || item.stopping) {
      throw new Error(`Profile ${id} is not running or CDP session is unavailable`);
    }

    const { dispatchHumanTyping } = require('./automation/human-typing');
    const tabs = await cdp.tabs(item.port);
    if (!tabs || tabs.length === 0) {
      throw new Error(`No active tab found in profile ${id}`);
    }

    let targetTab = null;
    let selector = null;
    let clear = Boolean(options.clear || options.isClear);

    if (typeof targetDescription === 'string') {
      const desc = targetDescription.trim();
      const matchingTab = tabs.find((t) => t.id === desc || t.webSocketDebuggerUrl === desc);
      if (matchingTab) {
        targetTab = matchingTab;
      } else {
        selector = desc;
      }
    } else if (targetDescription && typeof targetDescription === 'object') {
      const targetId = targetDescription.targetId || targetDescription.tabId;
      if (targetId) {
        targetTab = tabs.find((t) => t.id === targetId || t.webSocketDebuggerUrl === targetId);
        if (!targetTab) {
          throw new Error(`Target ${targetId} does not belong to active CDP session for profile ${id}`);
        }
      }
      selector = targetDescription.selector || null;
      if (targetDescription.clear !== undefined) clear = Boolean(targetDescription.clear);
    }

    if (!targetTab) {
      targetTab = await cdp.firstTab(item.port);
      if (!targetTab) targetTab = tabs[0];
    }

    if (!tabs.some((t) => t.id === targetTab.id)) {
      throw new Error(`Target tab ${targetTab.id} does not belong to profile ${id}`);
    }

    let isPassword = Boolean(options.sensitive);
    let domCleared = false;
    if (selector) {
      const focusResult = await cdp.call(targetTab.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: `(() => {
          function querySelectorDeep(sel, root = document) {
            try {
              const el = root.querySelector(sel);
              if (el) return el;
            } catch (e) {
              throw e;
            }
            const treeWalker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null);
            while (treeWalker.nextNode()) {
              const node = treeWalker.currentNode;
              if (node.shadowRoot) {
                const found = querySelectorDeep(sel, node.shadowRoot);
                if (found) return found;
              }
            }
            return null;
          }
          const el = querySelectorDeep(${JSON.stringify(selector)});
          if (!el) return { found: false };
          el.focus();
          if (${clear}) {
            const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : (el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null);
            const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
            if (desc && desc.set) {
              desc.set.call(el, '');
            } else if ('value' in el) {
              el.value = '';
            } else {
              el.textContent = '';
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return {
            found: true,
            tag: String(el.tagName || '').toLowerCase(),
            type: String(el.getAttribute('type') || '').toLowerCase(),
            isPassword: el.type === 'password',
            cleared: ${clear},
          };
        })()`,
        returnByValue: true,
      });
      if (focusResult?.exceptionDetails) {
        const desc = focusResult.exceptionDetails.exception?.description || focusResult.exceptionDetails.text || 'Invalid selector';
        throw new Error(`Invalid selector: ${selector} (${desc})`);
      }
      const elInfo = focusResult?.result?.value;
      if (!elInfo || !elInfo.found) {
        if (!options.optional) {
          throw new Error(`Element not found for selector: ${selector}`);
        }
        return { success: false, skipped: true, reason: 'selector not found' };
      }
      if (elInfo.isPassword) isPassword = true;
      if (elInfo.cleared) domCleared = true;
    }

    const profile = this.profiles?.get(id) || item.profile;
    const speed = options.speed || profile?.simulateInputSpeed || profile?.typingSpeed || 'medium';

    const mergedOptions = {
      ...options,
      speed,
      sensitive: isPassword,
      clear: domCleared ? false : clear,
      signal: options.signal,
    };

    const stats = await dispatchHumanTyping(cdp, targetTab.webSocketDebuggerUrl, text, mergedOptions);
    return {
      success: true,
      profileId: id,
      targetId: targetTab.id,
      ...stats,
    };
  }
}

module.exports = {
  BrowserEngine,
  CookieRobot,
  sanitizeInjectionScript,
  appendDiagnosticOutput,
  formatBrowserStartupError,
  writeBrowserStartupDiagnostic,
  systemBrowserCandidatesForPlatform,
  isValidIanaTimezone,
  extractTimezoneFromArgs,
  RequestHeaderRewriter,
  createRequestHeaderRewriter,
  CHROMIUM_CANONICAL_HEADER_ORDER,
  CHROMIUM_CANONICAL_HEADER_INDEX,
  evaluateFingerprintDelivery,
  normalizePlatformFamily,
  detectUaPlatform,
  extractChromeMajor,
  extractGpuBrand,
  normalizeTimezone,
  extractPrimaryLanguage,
  backgroundNetworkFlagsForProfile,
};
