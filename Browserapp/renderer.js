const UI_KEY = 'openbrowser-ui-state';
const GROUP_COLORS = ['#245cff', '#22d3ee', '#34d399', '#fbbf24', '#f472b6', '#a78bfa', '#fb7185', '#94a3b8', '#f97316', '#2dd4bf'];
const UNGROUPED_ID = '';

function t(key, params) {
  return window.OpenBrowserI18n?.t?.(key, params) ?? key;
}

function tx(s) {
  if (s == null || s === '') return s;
  try {
    if (window.OpenBrowserI18n?.getLocale?.() === 'zh-CN') return String(s);
    return window.OpenBrowserI18n?.translateChineseUiText?.(String(s)) ?? String(s);
  } catch (_) { return String(s); }
}


const loadedViews = new Set();
const viewScrollPositions = new Map();

function invalidateViewCache(views) {
  if (!views) {
    loadedViews.clear();
    return;
  }
  if (Array.isArray(views)) {
    for (const v of views) loadedViews.delete(v);
    return;
  }
  loadedViews.delete(views);
}

const appUpdateState = { status: 'idle', result: null, message: '', progress: null };

function applyVersionTrafficLight(payload) {
  const lightEl = document.getElementById('version-traffic-light');
  const wrap = document.getElementById('app-version-wrap');
  const versionEl = document.getElementById('app-version');
  if (!lightEl || !wrap) return;
  // Product: green = latest, red = update available. Never paint "latest" as yellow.
  let light = payload?.light;
  if (!light) {
    if (payload?.status === 'checking') light = 'checking';
    else if (payload?.upToDate === true) light = 'green';
    else if (payload?.upToDate === false && payload?.remoteVersion) light = 'red';
    else if (payload?.error) light = 'unknown';
    else light = 'checking';
  }
  // Legacy / mistaken amber states → gray unknown (not "update available")
  if (light === 'yellow' || light === 'amber' || light === 'orange') light = 'unknown';
  // If backend already compared versions, force green/red even if light string is wrong
  if (payload?.upToDate === true) light = 'green';
  else if (payload?.upToDate === false && payload?.remoteVersion) light = 'red';
  lightEl.dataset.state = light;
  if (payload?.currentVersion && versionEl) versionEl.textContent = `v${payload.currentVersion}`;
  let title = t('footer.versionChecking') || '正在检查版本…';
  if (light === 'green') {
    title = t('footer.versionLatest', { version: payload.currentVersion || '' })
      || `已是最新版本 v${payload.currentVersion || ''}`;
  } else if (light === 'red') {
    title = t('footer.versionUpdateAvailable', {
      current: payload.currentVersion || '',
      version: payload.remoteVersion || '',
    }) || `有新版本 v${payload.remoteVersion}（当前 v${payload.currentVersion}），点击查看更新`;
  } else if (light === 'unknown') {
    title = payload?.error
      ? (t('footer.versionCheckFailed', { message: payload.error }) || `版本检查失败：${payload.error}`)
      : (t('footer.versionUnknown') || '无法判断是否为最新版本');
  }
  wrap.title = title;
  wrap.setAttribute('aria-label', title);
  wrap.classList.toggle('is-clickable', light === 'red');
  wrap.dataset.light = light;
  if (payload && (payload.upToDate != null || payload.remoteVersion || payload.supported != null)) {
    appUpdateState.result = {
      ...(appUpdateState.result || {}),
      ...payload,
      supported: payload.supported !== false,
      upToDate: payload.upToDate,
      currentVersion: payload.currentVersion,
      remoteVersion: payload.remoteVersion,
    };
    if (appUpdateState.status === 'idle' || appUpdateState.status === 'checking' || appUpdateState.status === 'ready') {
      if (payload.error && light === 'unknown') {
        /* keep settings card free unless user opened it */
      } else {
        appUpdateState.status = 'ready';
        appUpdateState.message = '';
      }
      renderAppUpdateState();
    }
  }
}

function openAppUpdatePanel() {
  try {
    switchView('system');
    const card = document.getElementById('app-update-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (_) {}
}


function renderAppUpdateState() {
  const status = document.getElementById('app-update-status');
  const version = document.getElementById('app-update-version');
  const check = document.getElementById('app-check-update');
  const download = document.getElementById('app-download-update');
  if (!status || !version || !check || !download) return;
  const result = appUpdateState.result;
  version.textContent = result?.remoteVersion ? `v${result.remoteVersion}` : '—';
  check.disabled = appUpdateState.status === 'checking' || appUpdateState.status === 'downloading';
  download.hidden = !(result && !result.upToDate && (result.canDownload !== false) && result.asset?.name && appUpdateState.status !== 'downloading');
  download.disabled = appUpdateState.status === 'checking' || appUpdateState.status === 'downloading';
  if (appUpdateState.message) {
    status.textContent = appUpdateState.message;
    return;
  }
  if (appUpdateState.status === 'checking') status.textContent = t('system.update.checking');
  else if (appUpdateState.status === 'downloading') {
    const progress = appUpdateState.progress;
    if (progress?.percent != null) status.textContent = t('system.update.downloadingPercent', { percent: progress.percent });
    else if (progress?.received && progress?.total) status.textContent = t('system.update.downloadingBytes', { received: formatBytes(progress.received), total: formatBytes(progress.total) });
    else status.textContent = t('system.update.downloading');
  }
  else if (result?.supported && result.upToDate) status.textContent = t('system.update.latest', { version: result.currentVersion });
  else if (result?.supported && !result.upToDate) status.textContent = t('system.update.available', { current: result.currentVersion, version: result.remoteVersion });
  else if (result && !result.supported) status.textContent = t('system.update.unsupported');
  else status.textContent = t('system.update.idle');
}

async function checkAppUpdate() {
  appUpdateState.status = 'checking'; appUpdateState.result = null; appUpdateState.message = ''; appUpdateState.progress = null;
  applyVersionTrafficLight({ light: 'checking', currentVersion: document.getElementById('app-version')?.textContent?.replace(/^v/i, '') });
  renderAppUpdateState();
  try {
    appUpdateState.result = await window.ops.checkAppUpdate();
    appUpdateState.status = 'ready';
    const result = appUpdateState.result || {};
    let light = result.light;
    if (result.upToDate === true) light = 'green';
    else if (result.upToDate === false && result.remoteVersion) light = 'red';
    else if (result.supported === false) light = 'unknown';
    else if (!light) light = result.remoteVersion ? (result.upToDate ? 'green' : 'red') : 'unknown';
    applyVersionTrafficLight({ ...result, light });
  } catch (error) {
    appUpdateState.status = 'error';
    appUpdateState.message = t('system.update.error', { message: error.message });
    applyVersionTrafficLight({ light: 'unknown', error: error.message });
  }
  renderAppUpdateState();
}

async function downloadAppUpdate() {
  appUpdateState.status = 'downloading'; appUpdateState.message = ''; appUpdateState.progress = null; renderAppUpdateState();
  try {
    const result = await window.ops.downloadAppUpdate();
    appUpdateState.status = 'ready';
    appUpdateState.message = result.upToDate
      ? t('system.update.latest', { version: result.version })
      : t('system.update.downloaded', { path: result.path });
  } catch (error) {
    appUpdateState.status = 'error';
    appUpdateState.message = t('system.update.error', { message: error.message });
  }
  renderAppUpdateState();
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

document.getElementById('github-link')?.addEventListener('click', async (event) => {
  event.preventDefault();
  try { await window.ops.openGithub(); } catch (error) { toast(error.message); }
});
document.getElementById('app-version-wrap')?.addEventListener('click', () => {
  const light = document.getElementById('app-version-wrap')?.dataset?.light;
  if (light === 'red') openAppUpdatePanel();
  else checkAppUpdate();
});
document.getElementById('app-check-update')?.addEventListener('click', () => checkAppUpdate());
document.getElementById('app-download-update')?.addEventListener('click', () => downloadAppUpdate());

function afterUiRender(root) {
  // Renderers always pass the view or card they just changed. Keeping i18n scoped
  // avoids walking the entire desktop shell after every table/card update.
  try { window.OpenBrowserI18n?.applyDom?.(root || document); } catch (_) {}
}

function refreshLocaleChrome() {
  const i18n = window.OpenBrowserI18n;
  if (!i18n) return;
  i18n.applyDom(document);
  const select = document.getElementById('ui-locale-select');
  if (select) {
    i18n.fillLocaleSelect(select);
    select.value = i18n.getPreference();
  }
  const badge = document.getElementById('ui-locale-badge');
  if (badge) {
    const pref = i18n.getPreference();
    badge.textContent = pref === 'system' ? 'System' : i18n.getLocale();
  }
  const current = document.getElementById('ui-locale-current');
  if (current) {
    const label = i18n.SUPPORTED.find((item) => item.code === i18n.getLocale())?.label || i18n.getLocale();
    current.textContent = t('system.locale.current', { lang: label });
  }
  // Keep browser language pickers complete (en/zh/ja/vi/fr/de/th/id + …)
  i18n.fillBrowserLanguageSelect?.(document.getElementById('editor-language'));
  i18n.fillBrowserLanguageSelect?.(document.getElementById('profile-create-language'));
  i18n.fillBrowserLanguageSelect?.(document.getElementById('batch-add-language'));
  const modeSelect = document.getElementById('editor-language-mode');
  if (modeSelect) {
    const prev = modeSelect.value || 'ip';
    i18n.fillBrowserLanguageSelect(modeSelect, { includeModes: true });
    if ([...modeSelect.options].some((o) => o.value === prev)) modeSelect.value = prev;
    else modeSelect.value = 'ip';
  }
  if (typeof syncThemedSelects === 'function') syncThemedSelects();
  if (typeof refreshIcons === 'function') refreshIcons();
  renderAppUpdateState();
}

function applyPlatformClass() {
  const raw = navigator.userAgentData?.platform || navigator.platform || '';
  const platform = /mac/i.test(raw) ? 'macos' : /win/i.test(raw) ? 'windows' : 'other';
  document.documentElement.dataset.platform = platform;
  // Shipping-app fused title bar (hiddenInset / titleBarOverlay)
  const integrated = platform === 'macos' || platform === 'windows';
  document.documentElement.dataset.titlebar = integrated ? 'integrated' : 'default';
  document.documentElement.classList.toggle('titlebar-integrated', integrated);
}

function refreshIcons() {
  if (!window.lucide?.createIcons) return;
  try {
    const icons = window.lucide.icons || window.lucide;
    if (!icons || !Object.keys(icons).length) {
      console.warn('Lucide icons map is empty');
      return;
    }
    window.lucide.createIcons({
      icons,
      attrs: {
        'aria-hidden': 'true',
        'stroke-width': '1.75',
        stroke: 'currentColor',
        fill: 'none',
      },
    });
  } catch (error) {
    console.warn('Lucide icons failed to render:', error?.message || error);
  }
}

applyPlatformClass();
refreshIcons();

function createGroupId() {
  return 'grp-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function defaultGroups() {
  return [
    { id: 'grp-default', name: t('groups.default'), color: '#245cff', note: '', sort: 0, createdAt: new Date().toISOString() },
  ];
}

const defaultProfiles = () => [
  { id: 'env-001', number: 1, name: '1', browser: 'Google Chrome', language: 'zh-CN', networkMode: 'direct', proxy: 'Direct', tag: '', groupId: 'grp-default', os: 'Windows', location: 'Local' },
];

function positiveProfileNumber(value) {
  const number = Number.parseInt(value, 10);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function normalizeProfileSettings(profile) {
  const value = profile && typeof profile === 'object' ? profile : {};
  const privacy = value.privacy && typeof value.privacy === 'object' ? value.privacy : {};
  const advanced = value.advanced && typeof value.advanced === 'object' ? value.advanced : {};
  const proxyMeta = value.proxyMeta && typeof value.proxyMeta === 'object' ? value.proxyMeta : {};
  const platform = value.platform && typeof value.platform === 'object' ? value.platform : {};
  const number = positiveProfileNumber(value.number);
  const rawProxy = String(value.proxy || '').trim();
  const legacyDemoProxy = value.networkMode == null && value.id === 'env-004' && rawProxy === '127.0.0.1:7890';
  const networkMode = value.networkMode === 'proxy' ? 'proxy'
    : value.networkMode === 'direct' || legacyDemoProxy || !rawProxy || /^(direct|offline|none)$/i.test(rawProxy) ? 'direct' : 'proxy';
  const profileAssociationKeys = ['proxyId', 'proxy_id', 'proxyLibraryId', 'proxy_library_id'];
  const metaAssociationKeys = ['proxyId', 'proxy_id', 'proxyLibraryId', 'proxy_library_id'];
  const profileAssociation = profileAssociationKeys.find((key) => Object.prototype.hasOwnProperty.call(value, key));
  const metaAssociation = metaAssociationKeys.find((key) => Object.prototype.hasOwnProperty.call(proxyMeta, key));
  const proxyIdValue = networkMode === 'direct'
    ? null
    : (profileAssociation ? value[profileAssociation] : (metaAssociation ? proxyMeta[metaAssociation] : undefined));
  const proxyId = proxyIdValue == null || String(proxyIdValue).trim() === '' ? null : String(proxyIdValue).trim();
  const allowFailedProxy = Boolean(proxyMeta.allowFailedProxy ?? proxyMeta.ignoreBrokenProxy ?? value.allowFailedProxy ?? value.ignoreBrokenProxy);
  const { ignoreBrokenProxy: _ignoredTop, ...cleanValue } = value;
  return {
    ...cleanValue,
    number,
    name: number ? String(number) : String(value.name || ''),
    title: String(value.title || value.displayName || ''),
    browser: 'Google Chrome',
    os: String(value.os || 'Windows'),
    language: String(value.language || 'en-US'),
    networkMode,
    proxy: networkMode === 'direct' ? 'Direct' : rawProxy,
    proxyId,
    allowFailedProxy,
    userAgent: String(value.userAgent || ''),
    chromeMajor: (() => {
      const n = Number(value.chromeMajor);
      return Number.isInteger(n) && n >= 100 && n <= 200 ? n : null;
    })(),
    cookies: String(value.cookies || ''),
    note: String(value.note || ''),
    tag: String(value.tag || ''),
    groupId: value.groupId == null || value.groupId === undefined ? UNGROUPED_ID : String(value.groupId || ''),
    width: Number(value.width) >= 640 ? Number(value.width) : 1280,
    height: Number(value.height) >= 480 ? Number(value.height) : 820,
    platform: {
      type: String(platform.type || 'other'),
      startUrl: String(platform.startUrl || value.startUrl || ''),
      username: String(platform.username || ''),
      password: String(platform.password || ''),
      totpSecret: String(platform.totpSecret || platform.otp || ''),
    },
    proxyMeta: {
      proxyId,
      ipChannel: String(proxyMeta.ipChannel ?? proxyMeta.ip_channel ?? 'ip-api'),
      refreshUrl: String(proxyMeta.refreshUrl ?? proxyMeta.refresh_url ?? ''),
      checkOnStart: Boolean(proxyMeta.checkOnStart),
      refreshOnStart: Boolean(proxyMeta.refreshOnStart),
      systemProxy: String(proxyMeta.systemProxy || 'global'),
      directBypass: Boolean(proxyMeta.directBypass),
      bypassList: String(proxyMeta.bypassList || ''),
      apiExtractUrl: String(proxyMeta.apiExtractUrl || ''),
      backupProxies: Array.isArray(proxyMeta.backupProxies)
        ? proxyMeta.backupProxies.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 8)
        : String(proxyMeta.backupProxies || '').split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8),
      fillFingerprint: proxyMeta.fillFingerprint !== false,
      requireReady: proxyMeta.requireReady !== false,
      notReadyPolicy: 'block',
      allowDirectFallback: false,
      allowFailedProxy,
      tlsProfile: ['auto', 'chrome', 'chrome_legacy', 'node', 'off'].includes(String(proxyMeta.tlsProfile || ''))
        ? String(proxyMeta.tlsProfile)
        : 'auto',
      tlsChromeMajor: (() => {
        const n = Number(proxyMeta.tlsChromeMajor);
        return Number.isFinite(n) && n >= 80 && n <= 200 ? Math.floor(n) : null;
      })(),
    },
    privacy: {
      webrtc: String(privacy.webrtc || 'proxy'),
      timezoneMode: String(privacy.timezoneMode || 'ip'),
      timezone: String(privacy.timezone || ''),
      geoMode: String(privacy.geoMode || 'ip'),
      latitude: privacy.latitude ?? '',
      longitude: privacy.longitude ?? '',
      accuracy: Number(privacy.accuracy) || 100,
      uiLanguage: String(privacy.uiLanguage || 'profile'),
      languageMode: String(privacy.languageMode || (privacy.langFromIp !== false ? 'ip' : (privacy.uiLanguage && privacy.uiLanguage !== 'profile' ? privacy.uiLanguage : 'ip'))),
      langFromIp: privacy.langFromIp !== false,
      timezoneFromIp: privacy.timezoneFromIp !== false,
      geoFromIp: privacy.geoFromIp !== false,
      fontMode: String(privacy.fontMode || 'default'),
      fontSize: Number(privacy.fontSize) || 16,
      // Absent means off: an existing profile must never have its hardware identity
      // re-rolled underneath it. New profiles opt in at creation time instead.
      deviceProfile: String(privacy.deviceProfile || 'default'),
      canvas: String(privacy.canvas || 'noise'),
      webgl: String(privacy.webgl || 'noise'),
      webglMeta: String(privacy.webglMeta || 'noise'),
      webgpu: String(privacy.webgpu || 'webgl'),
      audio: String(privacy.audio || 'noise'),
      media: String(privacy.media || 'noise'),
      mediaDevices: String(privacy.mediaDevices || ''),
      mediaLabels: privacy.mediaLabels && typeof privacy.mediaLabels === 'object' ? {
        audioinput: String(privacy.mediaLabels.audioinput || privacy.mediaLabels.input || '').slice(0, 200),
        videoinput: String(privacy.mediaLabels.videoinput || privacy.mediaLabels.video || '').slice(0, 200),
        audiooutput: String(privacy.mediaLabels.audiooutput || privacy.mediaLabels.output || '').slice(0, 200),
      } : { audioinput: '', videoinput: '', audiooutput: '' },
      battery: String(privacy.battery || 'noise'),
      bluetooth: ['real', 'blocked'].includes(String(privacy.bluetooth || '')) ? String(privacy.bluetooth) : 'real',
      clientRects: String(privacy.clientRects || 'noise'),
      speech: String(privacy.speech || 'noise'),
      deviceNameMode: String(privacy.deviceNameMode || 'noise'),
      deviceName: String(privacy.deviceName || ''),
      dnt: Boolean(privacy.dnt),
      dntMode: String(privacy.dntMode || (privacy.dnt ? 'on' : 'default')),
      portScanProtect: Boolean(privacy.portScanProtect),
      portScanAllow: String(privacy.portScanAllow || ''),
      cfOptimize: privacy.cfOptimize !== false,
      refreshFingerprintOnStart: Boolean(privacy.refreshFingerprintOnStart),
      stabilityMode: ['off', 'auto', 'force'].includes(String(privacy.stabilityMode || ''))
        ? String(privacy.stabilityMode)
        : 'auto',
      stabilityHamming: Math.min(64, Math.max(1, Number(privacy.stabilityHamming) || 12)),
      stabilityMaxWidth: Math.min(4096, Math.max(64, Number(privacy.stabilityMaxWidth) || 600)),
      stabilityMaxHeight: Math.min(4096, Math.max(64, Number(privacy.stabilityMaxHeight) || 600)),
      stabilitySquare: Math.min(64, Math.max(2, Number(privacy.stabilitySquare) || 8)),
      stabilityHosts: Array.isArray(privacy.stabilityHosts)
        ? privacy.stabilityHosts.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 800)
        : String(privacy.stabilityHosts || '').split(/[\r\n,;\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 800),
      stabilitySkipHosts: Array.isArray(privacy.stabilitySkipHosts)
        ? privacy.stabilitySkipHosts.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 200)
        : String(privacy.stabilitySkipHosts || '').split(/[\r\n,;\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 200),
      // Preserve 0 (= 真实). Empty = 自动. Never use `||` which turns 0 into 自动.
      cores: (() => {
        const raw = privacy.cores ?? privacy.fingerprint?.cores;
        if (raw === '' || raw === null || raw === undefined) return '';
        const n = Number(raw);
        return Number.isFinite(n) ? n : '';
      })(),
      memory: (() => {
        const raw = privacy.memory ?? privacy.fingerprint?.memory;
        if (raw === '' || raw === null || raw === undefined) return '';
        const n = Number(raw);
        return Number.isFinite(n) ? n : '';
      })(),
      forceDeviceScaleFactor: (() => {
        const raw = privacy.forceDeviceScaleFactor ?? privacy.fingerprint?.forceDeviceScaleFactor;
        if (raw === '' || raw === null || raw === undefined) return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : raw;
      })(),
      fingerprint: privacy.fingerprint && typeof privacy.fingerprint === 'object' ? {
        ...privacy.fingerprint,
        cores: (() => {
          const raw = privacy.cores ?? privacy.fingerprint?.cores;
          if (raw === '' || raw === null || raw === undefined) return privacy.fingerprint.cores ?? null;
          const n = Number(raw);
          return Number.isFinite(n) ? n : (privacy.fingerprint.cores ?? null);
        })(),
        memory: (() => {
          const raw = privacy.memory ?? privacy.fingerprint?.memory;
          if (raw === '' || raw === null || raw === undefined) return privacy.fingerprint.memory ?? null;
          const n = Number(raw);
          return Number.isFinite(n) ? n : (privacy.fingerprint.memory ?? null);
        })(),
        ...((() => {
          const raw = privacy.forceDeviceScaleFactor ?? privacy.fingerprint?.forceDeviceScaleFactor;
          if (raw === '' || raw === null || raw === undefined) return {};
          const n = Number(raw);
          return { forceDeviceScaleFactor: Number.isFinite(n) ? n : raw };
        })()),
      } : {},
    },
    advanced: {
      saveCookies: advanced.saveCookies !== false,
      savePasswords: Boolean(advanced.savePasswords),
      saveBookmarks: advanced.saveBookmarks !== false,
      saveLocalStorage: advanced.saveLocalStorage !== false,
      saveIndexedDB: advanced.saveIndexedDB !== false,
      saveHistory: advanced.saveHistory !== false,
      allowSignin: Boolean(advanced.allowSignin),
      restoreSession: Boolean(advanced.restoreSession) || advanced.tabMode === 'restore',
      blockVideo: Boolean(advanced.blockVideo),
      blockImages: Boolean(advanced.blockImages),
      clearCacheOnStart: Boolean(advanced.clearCacheOnStart),
      cloudBackup: Boolean(advanced.cloudBackup),
      syncCookiesOnClose: advanced.syncCookiesOnClose !== false,
      syncIndexedDB: Boolean(advanced.syncIndexedDB),
      syncLocalStorage: Boolean(advanced.syncLocalStorage),
      syncPasswords: Boolean(advanced.syncPasswords),
      syncExtensionData: Boolean(advanced.syncExtensionData),
      multiOpen: Boolean(advanced.multiOpen),
      tabMode: String(advanced.tabMode || (advanced.restoreSession ? 'restore' : 'fixed')),
      startUrls: String(advanced.startUrls || ''),
      blockUrls: String(advanced.blockUrls || ''),
      blockSound: Boolean(advanced.blockSound),
      blockPasswordPrompt: Boolean(advanced.blockPasswordPrompt),
      blockRestoreDialog: advanced.blockRestoreDialog !== false,
      blockNotifications: advanced.blockNotifications !== false,
      blockPopups: Boolean(advanced.blockPopups),
      jsHeapMax: Boolean(advanced.jsHeapMax),
      showInfoPage: advanced.showInfoPage !== false,
      showPasswordOnInfo: Boolean(advanced.showPasswordOnInfo),
      loadGlobalBookmarks: Boolean(advanced.loadGlobalBookmarks),
      showBookmarkBar: Boolean(advanced.showBookmarkBar),
      uploadBookmarks: Boolean(advanced.uploadBookmarks),
    },
  };
}

function normalizeOptionalWebUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^about:(blank|newtab)$/i.test(raw)) return raw.toLowerCase();
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try { parsed = new URL(normalized); } catch (_) { throw new Error(tx('打开网页地址无效')); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(tx('打开网页仅支持 HTTP 或 HTTPS 地址'));
  return parsed.href;
}

function cloneProfilePreferences(profile) {
  const value = normalizeProfileSettings(profile);
  const privacy = structuredClone(value.privacy || {});
  // Preferences may be shared, but an anti-detect identity must not be duplicated.
  // The new profile id deterministically creates its own marks/snapshots on first start.
  delete privacy.fingerprint;
  delete privacy.batterySnapshot;
  delete privacy.mediaLabels;
  return {
    os: value.os,
    userAgent: value.userAgent,
    chromeMajor: value.chromeMajor,
    width: value.width,
    height: value.height,
    note: value.note,
    platform: {
      type: value.platform?.type || 'other',
      startUrl: value.platform?.startUrl || '',
      username: '',
      password: '',
      totpSecret: '',
    },
    privacy,
    advanced: structuredClone(value.advanced || {}),
  };
}

function mergeEngineExitState(values) {
  if (!Array.isArray(values) || !values.length) return false;
  const byId = new Map(values.map((item) => [item.id, item]));
  const exitFields = ['exitIp', 'exitCountryCode', 'exitTimezone', 'exitLatitude', 'exitLongitude', 'exitCheckedAt', 'exitLatencyMs', 'exitNetworkType'];
  let changed = false;
  ui.profiles = ui.profiles.map((local) => {
    const remote = byId.get(local.id);
    if (!remote) return local;
    let next = { ...local };
    if (remote.exitIp) {
      for (const field of exitFields) {
        if (remote[field] === undefined || remote[field] === null || remote[field] === '') continue;
        if (next[field] !== remote[field]) { next[field] = remote[field]; changed = true; }
      }
    }
    if (remote.proxy && proxyHasCredentials(remote.proxy) && !proxyHasCredentials(next.proxy)) {
      next.proxy = remote.proxy;
      changed = true;
    }
    if (remote.proxyId && !next.proxyId) {
      next.proxyId = remote.proxyId;
      changed = true;
    }
    const resolvedProxyId = next.proxyId || remote.proxyId;
    if (resolvedProxyId && !proxyHasCredentials(next.proxy)) {
      const libItem = proxyLibraryItem(resolvedProxyId);
      if (libItem) {
        const fullProxy = parseProxyInputForUi(libItem, libItem.protocol || 'socks5')?.raw;
        if (fullProxy && proxyHasCredentials(fullProxy)) {
          next.proxy = fullProxy;
          changed = true;
        }
      }
    }
    return next;
  });
  if (changed) save();
  return changed;
}

function loadUi() {
  try {
    const value = JSON.parse(localStorage.getItem(UI_KEY));
    if (value && Array.isArray(value.profiles)) return value;
  } catch (_) {}
  return { profiles: defaultProfiles(), groups: defaultGroups(), logs: [] };
}

function normalizeGroup(raw, index = 0) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const id = String(value.id || createGroupId()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || createGroupId();
  const savedColor = String(value.color || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(savedColor)
    ? savedColor.toUpperCase()
    : GROUP_COLORS[index % GROUP_COLORS.length];
  return {
    id,
    name: String(value.name || t('groups.unnamed')).trim().slice(0, 40) || t('groups.unnamed'),
    color,
    note: String(value.note || '').slice(0, 200),
    sort: Number.isFinite(Number(value.sort)) ? Number(value.sort) : index,
    createdAt: value.createdAt || new Date().toISOString(),
  };
}

function migrateGroups(rawGroups, profiles) {
  let groups = Array.isArray(rawGroups) ? rawGroups.map((g, i) => normalizeGroup(g, i)) : [];
  if (!groups.length) groups = defaultGroups();
  // Ensure unique ids
  const seen = new Set();
  groups = groups.filter((g) => {
    if (seen.has(g.id)) return false;
    seen.add(g.id);
    return true;
  });
  const validIds = new Set(groups.map((g) => g.id));
  // Legacy: profiles may have group_name without groupId
  for (const profile of profiles) {
    if (profile.groupId && validIds.has(profile.groupId)) continue;
    const legacyName = String(profile.group_name || profile.groupName || '').trim();
    if (legacyName) {
      let found = groups.find((g) => g.name === legacyName);
      if (!found) {
        found = normalizeGroup({ id: createGroupId(), name: legacyName, color: GROUP_COLORS[groups.length % GROUP_COLORS.length] }, groups.length);
        groups.push(found);
        validIds.add(found.id);
      }
      profile.groupId = found.id;
    } else if (profile.groupId && !validIds.has(profile.groupId)) {
      profile.groupId = UNGROUPED_ID;
    } else if (profile.groupId == null) {
      profile.groupId = UNGROUPED_ID;
    }
  }
  groups.sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name, 'zh'));
  return groups;
}

function migrateProfileNumbers(profiles, savedNextNumber) {
  const used = new Set(); let cursor = 1;
  const migrated = profiles.map((profile) => {
    let number = positiveProfileNumber(profile?.number);
    if (!number || used.has(number)) { while (used.has(cursor)) cursor += 1; number = cursor; }
    used.add(number); cursor = Math.max(cursor, number + 1);
    return normalizeProfileSettings({ ...profile, number, name: String(number) });
  });
  const maximum = used.size ? Math.max(...used) : 0;
  return { profiles: migrated, nextProfileNumber: profiles.length ? Math.max(positiveProfileNumber(savedNextNumber), maximum + 1, 1) : 1 };
}

const loadedUi = loadUi();
const migratedUi = migrateProfileNumbers(loadedUi.profiles, loadedUi.nextProfileNumber);
const migratedGroups = migrateGroups(loadedUi.groups, migratedUi.profiles);
let ui = { ...loadedUi, ...migratedUi, groups: migratedGroups };
// Immediate migration: purge secrets from any older localStorage dumps.
try {
  save();
} catch (_) {}

let activeGroupFilter = 'all'; // 'all' | 'ungrouped' | groupId

function listGroups() {
  return [...(ui.groups || [])].sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name, 'zh'));
}

function findGroup(id) {
  if (!id) return null;
  return listGroups().find((g) => g.id === id) || null;
}

function localizeSystemLabel(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  // Prefer full UI phrase map (covers 主控/工作组/代理/默认分组/…)
  if (window.OpenBrowserI18n?.translateChineseUiText) {
    const translated = window.OpenBrowserI18n.translateChineseUiText(n);
    if (translated && translated !== n) return translated;
  }
  if (n === '未分组' || n === 'Ungrouped') return t('groups.ungrouped');
  if (n === '默认分组' || n === 'Default group') return t('groups.default');
  if (n === '全部' || n === 'All') return t('groups.all');
  if (n === '全部分组' || n === 'All groups') return t('groups.allGroups');
  if (n === '主控' || n === 'Master') return t('tag.master');
  if (n === '工作组' || n === 'Workgroup') return t('tag.workgroup');
  if (n === '代理' || n === 'Proxy') return t('tag.proxy');
  return n;
}

function groupNameOf(profile) {
  const g = findGroup(profile?.groupId);
  return g ? localizeSystemLabel(g.name) : t('groups.ungrouped');
}

/** Raw stored group name (for data), not display-localized */
function groupNameRaw(profile) {
  const g = findGroup(profile?.groupId);
  return g ? g.name : '';
}

function groupColorOf(profile) {
  const g = findGroup(profile?.groupId);
  return g ? g.color : '#6b7280';
}

function countProfilesInGroup(groupId) {
  if (serverProfileCounts && typeof serverProfileCounts === 'object') {
    if (groupId === 'ungrouped' || groupId === UNGROUPED_ID) {
      return serverProfileCounts.ungrouped ?? 0;
    }
    return serverProfileCounts.byGroup?.[groupId] ?? 0;
  }
  if (groupId === 'ungrouped' || groupId === UNGROUPED_ID) {
    return ui.profiles.filter((p) => !p.trashed && !p.groupId).length;
  }
  return ui.profiles.filter((p) => !p.trashed && p.groupId === groupId).length;
}

function fillGroupSelect(selectEl, selectedId = '', { includeAll = false, includeUngrouped = true } = {}) {
  if (!selectEl) return;
  selectEl.replaceChildren();
  if (includeAll) {
    const opt = document.createElement('option');
    opt.value = 'all';
    opt.textContent = t('groups.allGroups');
    selectEl.append(opt);
  }
  if (includeUngrouped) {
    const opt = document.createElement('option');
    opt.value = UNGROUPED_ID;
    opt.textContent = t('groups.ungrouped');
    selectEl.append(opt);
  }
  for (const g of listGroups()) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = localizeSystemLabel(g.name);
    selectEl.append(opt);
  }
  if (selectedId === 'all' && includeAll) selectEl.value = 'all';
  else if (selectedId && [...selectEl.options].some((o) => o.value === selectedId)) selectEl.value = selectedId;
  else if (includeUngrouped) selectEl.value = UNGROUPED_ID;
}

function displayProfileNumber(profile) {
  return String(positiveProfileNumber(profile?.number) || profile?.name || profile?.id || '');
}

/** 12-Color Precision Studio Jewel Palette — low-saturation, refined tech minerals engineered for obsidian dark and ceramic light */
const JEWEL_PALETTE = [
  // 0: Deep Slate Blue (深海板岩蓝 - 高雅冷灰蓝)
  { id: 'sapphire', accent: '#6287a2', border: '#3b586e', glow: 'rgba(98,135,162,0.22)', dark1: '#0f1722', dark2: '#090e15', light1: '#f0f5fa', light2: '#e1ecf5', lightBorder: '#9ab8cf', lightText: '#3b586e' },
  // 1: Muted Iris (柔和冷紫灰)
  { id: 'amethyst', accent: '#8e7fa8', border: '#5f5077', glow: 'rgba(142,127,168,0.22)', dark1: '#16131f', dark2: '#0c0a12', light1: '#f7f5fa', light2: '#ece8f4', lightBorder: '#b9adc9', lightText: '#5f5077' },
  // 2: Dusty Rose (烟熏冷玫瑰)
  { id: 'rose', accent: '#a6727c', border: '#784650', glow: 'rgba(166,114,124,0.22)', dark1: '#1a1215', dark2: '#100a0d', light1: '#faf5f6', light2: '#f4e7e9', lightBorder: '#caa6ad', lightText: '#784650' },
  // 3: Warm Ochre (沉稳赭石金)
  { id: 'amber', accent: '#9e8156', border: '#6e5531', glow: 'rgba(158,129,86,0.22)', dark1: '#19150f', dark2: '#0f0c08', light1: '#faf8f4', light2: '#f4eedf', lightBorder: '#c6b493', lightText: '#6e5531' },
  // 4: Sage Pine (冷杉灰绿)
  { id: 'emerald', accent: '#5f8a75', border: '#3a5e4b', glow: 'rgba(95,138,117,0.22)', dark1: '#0e1813', dark2: '#080f0b', light1: '#f2f8f5', light2: '#e2efe8', lightBorder: '#99beac', lightText: '#3a5e4b' },
  // 5: Glacial Cyan (极地冰川青灰)
  { id: 'cyan', accent: '#588894', border: '#345c66', glow: 'rgba(88,136,148,0.22)', dark1: '#0e181c', dark2: '#080e12', light1: '#f1f7f9', light2: '#e0edf1', lightBorder: '#96b9c3', lightText: '#345c66' },
  // 6: Deep Twilight (薄暮灰靛)
  { id: 'indigo', accent: '#727ea1', border: '#475373', glow: 'rgba(114,126,161,0.22)', dark1: '#131622', dark2: '#0a0c14', light1: '#f3f5fa', light2: '#e5e9f4', lightBorder: '#aab2cb', lightText: '#475373' },
  // 7: Sandstone Topaz (暗哑黄玉)
  { id: 'topaz', accent: '#968858', border: '#695c33', glow: 'rgba(150,136,88,0.22)', dark1: '#18160f', dark2: '#0e0c08', light1: '#f9f8f3', light2: '#f2eedd', lightBorder: '#c3b894', lightText: '#695c33' },
  // 8: Muted Teal (冷雾青碧)
  { id: 'teal', accent: '#548782', border: '#325c58', glow: 'rgba(84,135,130,0.22)', dark1: '#0e1817', dark2: '#080e0e', light1: '#f2f8f7', light2: '#e1efed', lightBorder: '#95bcba', lightText: '#325c58' },
  // 9: Muted Terracotta (暗珊瑚陶土)
  { id: 'coral', accent: '#a16c68', border: '#73413d', glow: 'rgba(161,108,104,0.22)', dark1: '#1a1211', dark2: '#100a09', light1: '#faf5f5', light2: '#f5e8e7', lightBorder: '#c7a3a0', lightText: '#73413d' },
  // 10: Heather Lavender (石楠微紫)
  { id: 'violet', accent: '#97729e', border: '#6a4671', glow: 'rgba(151,114,158,0.22)', dark1: '#18121a', dark2: '#0f0a10', light1: '#f9f5fa', light2: '#f1e7f3', lightBorder: '#c1a6c7', lightText: '#6a4671' },
  // 11: Mineral Slate (低饱和矿石冷灰)
  { id: 'slate', accent: '#707e8f', border: '#465363', glow: 'rgba(112,126,143,0.22)', dark1: '#12161c', dark2: '#0a0d11', light1: '#f4f6f9', light2: '#e7ecf2', lightBorder: '#a9b5c4', lightText: '#465363' }
];

const ENV_ICON_PALETTE = JEWEL_PALETTE.map((item) => Object.assign([item.dark1, item.dark2], item));

function envBadgeColors(profileOrNumber) {
  const n = typeof profileOrNumber === 'object' && profileOrNumber !== null
    ? positiveProfileNumber(profileOrNumber.number) || 0
    : (parseInt(profileOrNumber, 10) || 0);
  return ENV_ICON_PALETTE[Math.abs(n) % ENV_ICON_PALETTE.length];
}

/** Shared square mark size — matches 环境管理 env-badge (CSS --ui-mark-size). */
const UI_MARK_SIZE = 34;

function hashHue(text) {
  const s = String(text || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

function markGradientFromColor(color) {
  const raw = String(color || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    const r = parseInt(raw.slice(1, 3), 16);
    const g = parseInt(raw.slice(3, 5), 16);
    const b = parseInt(raw.slice(5, 7), 16);
    const d = (n) => Math.max(0, Math.min(255, Math.round(n * 0.72)));
    return `linear-gradient(145deg, ${raw}, rgb(${d(r)}, ${d(g)}, ${d(b)}))`;
  }
  const hue = hashHue(raw || 'default');
  return `linear-gradient(145deg, hsl(${hue} 72% 52%), hsl(${hue} 68% 38%))`;
}

/** Colored square badge (env / group / proxy / extension) — clean modern mark */
function buildSquareMark(label, { color, title, size = UI_MARK_SIZE, className = '' } = {}) {
  const badge = document.createElement('div');
  badge.className = ('env-badge ui-mark ' + (className || '')).trim();
  badge.style.width = size + 'px';
  badge.style.height = size + 'px';
  badge.style.background = markGradientFromColor(color || label);
  if (title) badge.title = title;
  const num = document.createElement('span');
  num.className = 'env-badge-num';
  const text = String(label ?? '').trim() || '?';
  num.textContent = text;
  if (text.length >= 3) num.classList.add('env-badge-num-sm');
  if (text.length >= 4) num.classList.add('env-badge-num-xs');
  badge.append(num);
  return badge;
}

function escapeXmlAttr(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isCurrentThemeLight() {
  if (typeof document === 'undefined' || !document.documentElement) return false;
  const theme = document.documentElement.dataset.uiTheme || 'pixel-workstation';
  const def = (typeof UI_THEMES !== 'undefined' && UI_THEMES[theme]) ? UI_THEMES[theme] : null;
  if (def?.supportsColorMode) {
    const mode = document.documentElement.dataset.colorMode || (typeof uiColorMode !== 'undefined' ? uiColorMode : 'light');
    return mode === 'light';
  }
  return def ? def.colorScheme === 'light' : false;
}

/** Clean, professional environment badge — pure engineering aesthetics, no toy illustration */
function renderMicroWindowSvg(num, isLight = false, size = UI_MARK_SIZE) {
  const currentTheme = (typeof document !== 'undefined' && document.documentElement?.dataset?.uiTheme) || '';
  const nStr = String(num);
  const len = nStr.length;
  let fontSize = 12.5;
  if (len === 3) fontSize = 11;
  else if (len >= 4) fontSize = 9.5;

  if (currentTheme === 'oceanic-fingerprint') {
    // 水墨青黛指纹浏览器专业微标：暗色为玄石青墨质感，浅色为宣纸冷白配竹青微雕
    const isLightMode = isCurrentThemeLight();
    const badgeBg = isLightMode ? '#e7edea' : '#131e22';
    const badgeBorder = isLightMode ? '#b6c6c1' : '#253a40';
    const stroke1 = isLightMode ? '#7a968f' : '#36545c';
    const stroke2 = isLightMode ? '#587971' : '#48707b';
    const stroke3 = isLightMode ? '#3f6259' : '#5d8b96';
    const textColor = isLightMode ? '#1e332d' : '#dce6e5';

    return `<svg class="env-window-svg ink-cyan-badge" width="${size}" height="${size}" viewBox="0 0 34 34" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="0.5" y="0.5" width="33" height="33" rx="5" fill="${badgeBg}" stroke="${badgeBorder}" stroke-width="1"/>
      <!-- 精雕微缩水墨青指纹回纹 -->
      <path d="M7 17C7 11.477 11.477 7 17 7C22.523 7 27 11.477 27 17" stroke="${stroke1}" stroke-width="1" stroke-linecap="round" opacity="0.5"/>
      <path d="M10 17C10 13.134 13.134 10 17 10C20.866 10 24 13.134 24 17" stroke="${stroke2}" stroke-width="1" stroke-linecap="round" opacity="0.65"/>
      <path d="M13 17C13 14.791 14.791 13 17 13C19.209 13 21 14.791 21 17" stroke="${stroke3}" stroke-width="1" stroke-linecap="round" opacity="0.85"/>
      <!-- 居中清爽高透环境序号 -->
      <text x="17" y="23" text-anchor="middle" dominant-baseline="central" 
            font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif" 
            font-size="${fontSize}" font-weight="600" fill="${textColor}" 
            letter-spacing="-0.02em">${escapeXmlAttr(nStr)}</text>
    </svg>`;
  }

  // 其他主题兼容回落
  const pal = envBadgeColors(num);
  const safeId = String(num).replace(/[^a-zA-Z0-9_-]/g, '_');
  const winBg1 = isLight ? '#f4f6f8' : '#141a20';
  const winBorder = isLight ? '#c8d1d8' : '#222c36';
  const numColor = isLight ? '#2d3748' : '#d2dbe2';

  return `<svg class="env-window-svg" width="${size}" height="${size}" viewBox="0 0 34 34" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="0.5" y="0.5" width="33" height="33" rx="5" fill="${winBg1}" stroke="${winBorder}" stroke-width="1" />
    <line x1="0.5" y1="9" x2="33.5" y2="9" stroke="${winBorder}" stroke-width="0.75"/>
    <circle cx="5" cy="5" r="1.2" fill="#8896a4" opacity="0.6"/>
    <circle cx="8.5" cy="5" r="1.2" fill="#8896a4" opacity="0.6"/>
    <circle cx="12" cy="5" r="1.2" fill="#8896a4" opacity="0.6"/>
    <text x="17" y="21.5" text-anchor="middle" dominant-baseline="central" 
          font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif" 
          font-size="${fontSize}" font-weight="600" fill="${numColor}">${escapeXmlAttr(nStr)}</text>
  </svg>`;
}

/** Colored badge with environment number — precision miniature browser window */
function buildEnvBadge(profile, size = UI_MARK_SIZE) {
  const n = displayProfileNumber(profile);
  const isLight = isCurrentThemeLight();
  const badge = document.createElement('div');
  badge.className = 'env-badge ui-mark env-window-badge';
  badge.style.width = size + 'px';
  badge.style.height = size + 'px';
  badge.title = t('profiles.envName', { n });
  badge.innerHTML = renderMicroWindowSvg(n, isLight, size);
  return badge;
}

function buildEnvIdentity(profile) {
  const n = displayProfileNumber(profile);
  const box = document.createElement('div');
  box.className = 'profile-name env-identity';
  box.append(buildEnvBadge(profile, UI_MARK_SIZE));
  const text = document.createElement('div');
  text.className = 'env-identity-text';
  const titleText = (profile.title && String(profile.title).trim() && String(profile.title) !== String(n))
    ? String(profile.title).trim()
    : t('profiles.envName', { n });
  text.append(element('strong', '', titleText));
  const sub = (profile.tag ? localizeSystemLabel(profile.tag) : '')
    || (profile.platform?.startUrl ? String(profile.platform.startUrl).slice(0, 42) : '')
    || (profile.platform?.type && profile.platform.type !== 'other' ? String(profile.platform.type) : '')
    || '';
  if (sub && sub !== titleText) text.append(element('small', '', sub));
  text.title = [titleText, sub].filter(Boolean).join(' · ');
  box.append(text);
  return box;
}

/** Vector browser engine icons for Chromium and Microsoft Edge */
function buildBrowserEngineIcon(name, size = 26) {
  const isEdge = /edge/i.test(name);
  if (isEdge) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 27600 27600" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="edge-b1" x1="6870" x2="24704" y1="18705" y2="18705" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="var(--engine-edge-b1-0, #0c59a4)"/>
          <stop offset="1" stop-color="var(--engine-edge-b1-1, #114a8b)"/>
        </linearGradient>
        <linearGradient id="edge-b2" x1="16272" x2="5133" y1="10968" y2="23102" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="var(--engine-edge-b2-0, #1b9de2)"/>
          <stop offset=".16" stop-color="var(--engine-edge-b2-1, #1595df)"/>
          <stop offset=".67" stop-color="var(--engine-edge-b2-2, #0680d7)"/>
          <stop offset="1" stop-color="var(--engine-edge-b2-3, #0078d4)"/>
        </linearGradient>
        <radialGradient id="edge-b3" cx="2523" cy="4680" r="20243" gradientTransform="matrix(-.03715 .99931 -2.12836 -.07913 13579 3530)" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="var(--engine-edge-b3-0, #35c1f1)"/>
          <stop offset=".11" stop-color="var(--engine-edge-b3-1, #34c1ed)"/>
          <stop offset=".23" stop-color="var(--engine-edge-b3-2, #2fc2df)"/>
          <stop offset=".31" stop-color="var(--engine-edge-b3-3, #2bc3d2)"/>
          <stop offset=".67" stop-color="var(--engine-edge-b3-4, #36c752)"/>
        </radialGradient>
      </defs>
      <path d="M24105 20053a9345 9345 0 01-1053 472 10202 10202 0 01-3590 646c-4732 0-8855-3255-8855-7432 0-1175 680-2193 1643-2729-4280 180-5380 4640-5380 7253 0 7387 6810 8137 8276 8137 791 0 1984-230 2704-456l130-44a12834 12834 0 006660-5282c220-350-168-757-535-565z" fill="url(#edge-b1)"/>
      <path d="M11571 25141a7913 7913 0 01-2273-2137 8145 8145 0 01-1514-4740 8093 8093 0 013093-6395 8082 8082 0 011373-859c312-148 846-414 1554-404a3236 3236 0 012569 1297 3184 3184 0 01636 1866c0-21 2446-7960-8005-7960-4390 0-8004 4166-8004 7820 0 2319 538 4170 1212 5604a12833 12833 0 007684 6757 12795 12795 0 003908 610c1414 0 2774-233 4045-656a7575 7575 0 01-6278-803z" fill="url(#edge-b2)"/>
      <path d="M16231 15886c-80 105-330 250-330 566 0 260 170 512 472 723 1438 1003 4149 868 4156 868a5954 5954 0 003027-839 6147 6147 0 001133-850 6180 6180 0 001910-4437c26-2242-796-3732-1133-4392-2120-4141-6694-6525-11668-6525-7011 0-12703 5635-12798 12620 47-3654 3679-6605 7996-6605 350 0 2346 34 4200 1007 1634 858 2490 1894 3086 2921 618 1067 728 2415 728 2952s-271 1333-780 1990z" fill="url(#edge-b3)"/>
    </svg>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 256 256" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="cr-green" x1="145" x2="34" y1="253" y2="61" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--engine-cr-green-0, #1e8e3e)"/>
        <stop offset="1" stop-color="var(--engine-cr-green-1, #34a853)"/>
      </linearGradient>
      <linearGradient id="cr-yellow" x1="111" x2="222" y1="254" y2="62" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--engine-cr-yellow-0, #fcc934)"/>
        <stop offset="1" stop-color="var(--engine-cr-yellow-1, #fbbc04)"/>
      </linearGradient>
      <linearGradient id="cr-red" x1="17" x2="239" y1="80" y2="80" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--engine-cr-red-0, #d93025)"/>
        <stop offset="1" stop-color="var(--engine-cr-red-1, #ea4335)"/>
      </linearGradient>
    </defs>
    <circle cx="128" cy="128" r="64" fill="var(--engine-cr-center-bg, #ffffff)"/>
    <path fill="url(#cr-green)" d="M96 183.4A63.7 63.7 0 0 1 72.6 160L17.2 64A128 128 0 0 0 128 256l55.4-96A64 64 0 0 1 96 183.4Z"/>
    <path fill="url(#cr-yellow)" d="M192 128a63.7 63.7 0 0 1-8.6 32L128 256A128 128 0 0 0 238.9 64h-111a64 64 0 0 1 64 64Z"/>
    <circle cx="128" cy="128" r="52" fill="var(--engine-cr-center-dot, #1a73e8)"/>
    <path fill="url(#cr-red)" d="M96 72.6a63.7 63.7 0 0 1 32-8.6h110.8a128 128 0 0 0-221.7 0l55.5 96A64 64 0 0 1 96 72.6Z"/>
  </svg>`;
}

function buildEnvBrowserCell(profile) {
  const wrap = document.createElement('div');
  wrap.className = 'env-browser-cell env-browser-cell-engine env-browser-cell-compact-engine';
  const rawBrowser = String(profile.browser || '').trim();
  const isEdge = /edge/i.test(rawBrowser);

  const iconWrap = document.createElement('div');
  iconWrap.className = 'browser-engine-icon';
  iconWrap.innerHTML = buildBrowserEngineIcon(isEdge ? 'Edge' : 'Chrome', 16);
  wrap.append(iconWrap);

  const label = document.createElement('div');
  label.className = 'env-browser-label';

  const engineName = isEdge ? 'Edge' : 'Chromium';
  // Prefer a version the profile actually reports; otherwise the installed kernel. Never invent one.
  const versionMatch = rawBrowser.match(/\b(?:Chrome|Chromium|Edge)\/(\d+[\.\d]*)/i)
    || String(profile.kernelVersion || '').match(/(\d+(?:\.\d+)*)/)
    || (!isEdge && String((typeof installedKernelVersion === 'string' && installedKernelVersion) || '').match(/(\d+(?:\.\d+)*)/));
  const fullVersion = versionMatch ? versionMatch[1] : '';
  const displayVersion = fullVersion.split('.')[0];

  label.append(element('strong', '', displayVersion ? `${engineName} ${displayVersion}` : engineName));
  wrap.append(label);
  const kernelKind = isEdge ? t('profiles.kernel.edge') : t('profiles.kernel.independent');
  wrap.title = [isEdge ? 'Microsoft Edge' : 'Chromium', fullVersion, kernelKind].filter(Boolean).join(' · ');
  return wrap;
}

function nextProfileNumber() {
  if (!ui.profiles || ui.profiles.length === 0) {
    ui.nextProfileNumber = 1;
    return 1;
  }
  const maximum = ui.profiles.reduce((value, profile) => Math.max(value, positiveProfileNumber(profile.number)), 0);
  return Math.max(positiveProfileNumber(ui.nextProfileNumber), maximum + 1, 1);
}

function createInternalProfileId(number, usedIds = new Set(ui.profiles.map((profile) => profile.id))) {
  const base = 'env-' + String(number).padStart(3, '0'); if (!usedIds.has(base)) return base;
  let suffix = 2; while (usedIds.has(base + '-' + suffix)) suffix += 1; return base + '-' + suffix;
}

let engineProfiles = [];
let extensions = [];
let appCenterTab = 'builtin';
let appCenterData = { builtin: [], recommended: [], local: [], counts: {} };
let sessions = [];
let sessionsInitialized = false;
let preferredMasterId = null;
let syncHealth = { queueDepth: 0, coalesced: 0, dropped: 0, lastLatencyMs: 0, recovering: false };
let selectedProfiles = new Set();
/** @type {Map<string, {phase:string, percent:number, message:string, updatedAt:number}>} */
const startingProfiles = new Map();
const START_PROGRESS_PHASES = {
  prepare: 6,
  proxy: 18,
  kernel: 30,
  configure: 48,
  spawn: 62,
  cdp: 76,
  inject: 88,
  ready: 100,
};
let selectedSessions = new Set();
let currentExtension = null;
let syncState = { active: false, master: null, selected: [] };
const SYNC_SETTINGS_KEY = 'openbrowser-sync-settings-v13';
const DEFAULT_SYNC_SETTINGS = Object.freeze({ keyboard: true, click: true, scroll: true, track: true, delayClick: false, delayInput: false, inputMinMs: 300, inputMaxMs: 300, clickMinMs: 100, clickMaxMs: 300 });
function normalizeSyncSettings(value = {}) {
  const number = (name, fallback) => Math.max(0, Math.min(5000, Number(value[name] ?? fallback) || 0));
  const result = { ...DEFAULT_SYNC_SETTINGS, ...value };
  for (const name of ['keyboard', 'click', 'scroll', 'track', 'delayClick', 'delayInput']) result[name] = value[name] === undefined ? DEFAULT_SYNC_SETTINGS[name] : value[name] !== false;
  result.inputMinMs = number('inputMinMs', 300); result.inputMaxMs = Math.max(result.inputMinMs, number('inputMaxMs', result.inputMinMs));
  result.clickMinMs = number('clickMinMs', 100); result.clickMaxMs = Math.max(result.clickMinMs, number('clickMaxMs', result.clickMinMs));
  return result;
}
let syncSettings = (() => { try { return normalizeSyncSettings(JSON.parse(localStorage.getItem(SYNC_SETTINGS_KEY) || '{}')); } catch (_) { return { ...DEFAULT_SYNC_SETTINGS }; } })();
let pendingDeleteProfiles = [];
let editingProfileId = null;
// Editor-session stamp; async editor work captured under an older value must not touch the live editor.
let editorSessionGeneration = 0;
function editorSessionIsCurrent(generation, profileId) {
  return generation === editorSessionGeneration && (!profileId || editingProfileId === profileId);
}
let editorNetworkResult = null;
let toastTimer = null;
const checkingProxies = new Set();
// Per-proxy results that arrived mid-batch, shown until the library is reloaded.
const proxyLiveResults = new Map();
const checkingProfileExits = new Set();
// Last start failure per profile: { message, stage, at }. Cleared on the next start attempt.
const startFailures = new Map();
let proxyBatchBusy = false;
let installedKernelVersion = '';
const PROFILE_PAGE_SIZES = [10, 20, 50, 100];
const PROFILE_PAGE_SIZE_KEY = 'openbrowser-profile-page-size-v1';
let profilePage = 1;
let profilePageSize = 10;
try {
  const savedProfilePageSize = Number(localStorage.getItem(PROFILE_PAGE_SIZE_KEY));
  if (PROFILE_PAGE_SIZES.includes(savedProfilePageSize)) profilePageSize = savedProfilePageSize;
} catch (_) {}

const SPECIFIED_TEXT_GROUPS_KEY = 'openbrowser-specified-text-groups-v1';
const SPECIFIED_TEXT_GROUP_LIMIT = 20;
let specifiedTextGroupSerial = 0;

function createSpecifiedTextGroup(index = 0) {
  specifiedTextGroupSerial += 1;
  return { id: 'text-group-' + Date.now().toString(36) + '-' + specifiedTextGroupSerial, mode: 'sequence', text: '', cursor: 0, index };
}

function normalizeSpecifiedTextGroups(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, SPECIFIED_TEXT_GROUP_LIMIT).map((group, index) => {
    const source = group && typeof group === 'object' ? group : {};
    const fallback = createSpecifiedTextGroup(index);
    const id = String(source.id || fallback.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || fallback.id;
    return { id, mode: source.mode === 'random' ? 'random' : 'sequence', text: String(source.text || '').slice(0, 500000), cursor: Math.max(0, Number.parseInt(source.cursor, 10) || 0), index };
  });
}

function loadSpecifiedTextGroups() {
  try {
    const groups = normalizeSpecifiedTextGroups(JSON.parse(localStorage.getItem(SPECIFIED_TEXT_GROUPS_KEY) || '[]'));
    if (groups.length) return groups;
  } catch (_) {}
  return [createSpecifiedTextGroup(0)];
}

let specifiedTextGroups = loadSpecifiedTextGroups();

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const element = (tag, className, text) => { const value = document.createElement(tag); if (className) value.className = className; if (text !== undefined) value.textContent = text; return value; };

function toLucidePascalCase(str) {
  return String(str || '')
    .split(/[-_]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
}

const ACTION_ICON_SVGS = {
  play: '<polygon points="6 3 20 12 6 21 6 3"></polygon>',
  square: '<rect width="18" height="18" x="3" y="3" rx="2"></rect>',
  'panels-top-left': '<rect width="18" height="18" x="3" y="3" rx="2"></rect><path d="M3 9h18"></path><path d="M9 21V9"></path>',
  bot: '<path d="M12 8V4H8"></path><rect width="16" height="12" x="4" y="8" rx="2"></rect><path d="M2 14h2"></path><path d="M20 14h2"></path><path d="M15 13v2"></path><path d="M9 13v2"></path>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"></path><path d="m15 5 4 4"></path>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path>',
  'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path>',
  activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.48 12H2"></path>',
  'users-round': '<path d="M18 21a8 8 0 0 0-16 0"></path><circle cx="10" cy="8" r="5"></circle><path d="M22 20c0-.37-.06-.73-.17-1.07a5 5 0 0 0-4.4-3.93"></path><path d="M16 3.13a5 5 0 0 1 0 9.75"></path>',
  'link-2': '<path d="M9 17H7A5 5 0 0 1 7 7h2"></path><path d="M15 7h2a5 5 0 1 1 0 10h-2"></path><line x1="8" x2="16" y1="12" y2="12"></line>',
  'trash-2': '<path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path><line x1="10" x2="10" y1="11" y2="17"></line><line x1="14" x2="14" y1="11" y2="17"></line>',
};

function createLucideIconElement(iconName, customAttrs = {}) {
  try {
    const pascal = toLucidePascalCase(iconName);
    const icons = window.lucide?.icons || window.lucide;
    const def = icons?.[pascal];
    if (def && typeof window.lucide?.createElement === 'function') {
      const svg = window.lucide.createElement(def);
      if (svg) {
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('stroke-width', '1.75');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('class', `lucide lucide-${iconName}`);
        for (const [key, val] of Object.entries(customAttrs)) {
          svg.setAttribute(key, String(val));
        }
        return svg;
      }
    }
  } catch (_) {}
  if (ACTION_ICON_SVGS[iconName]) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', `lucide lucide-${iconName}`);
    for (const [key, val] of Object.entries(customAttrs)) {
      svg.setAttribute(key, String(val));
    }
    svg.innerHTML = ACTION_ICON_SVGS[iconName];
    return svg;
  }
  const glyph = document.createElement('i');
  glyph.dataset.lucide = iconName;
  glyph.setAttribute('aria-hidden', 'true');
  return glyph;
}

function iconActionButton(icon, label, className = 'mini') {
  const button = element('button', `${className} action-icon`);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  const iconEl = createLucideIconElement(icon);
  button.append(iconEl);
  if (iconEl.tagName === 'I' && typeof refreshIcons === 'function') {
    requestAnimationFrame(() => refreshIcons());
  }
  return button;
}
function redactProxyForStorage(proxy) {
  const raw = String(proxy || '').trim();
  if (!raw || /^(direct|offline|none)$/i.test(raw)) return raw || 'Direct';
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
  } catch (_) {}
  const parts = raw.split(':');
  // host:port:user:pass → host:port only
  if (parts.length >= 4) return `${parts[0]}:${parts[1]}`;
  return raw;
}

function redactProfileForStorage(profile) {
  const value = normalizeProfileSettings(profile);
  return {
    ...value,
    cookies: '',
    proxy: value.proxy,
    platform: {
      ...(value.platform || {}),
      password: '',
      totpSecret: '',
    },
  };
}

let lastQuotaWarningAt = 0;
function notifyStorageQuotaExceeded(error) {
  const now = Date.now();
  if (now - lastQuotaWarningAt > 5000) {
    lastQuotaWarningAt = now;
    if (typeof toast === 'function') {
      try {
        toast(tx('本地存储空间不足，已降级精简持久化字段，部分UI状态可能未保存'), { tone: 'error' });
      } catch (_) {}
    }
  }
  console.warn('[OpenBrowser Storage] localStorage save failed, quota exceeded:', error?.message || error);
}

function trimProfileForUiStorage(profile) {
  const value = redactProfileForStorage(profile);
  return {
    id: value.id,
    number: value.number,
    name: value.name,
    groupId: value.groupId,
    tags: value.tags,
    trashed: value.trashed,
    trashedAt: value.trashedAt,
    notes: value.notes,
    networkMode: value.networkMode,
    proxy: value.proxy,
    proxyId: value.proxyId,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

const save = () => {
  if (!Array.isArray(ui.groups)) ui.groups = defaultGroups();
  const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
  const safe = {
    ...ui,
    profiles: hasRealBackend ? [] : (ui.profiles || []).map((item) => redactProfileForStorage(item)),
  };
  try {
    // Never persist cookies / platform secrets / proxy passwords in renderer localStorage.
    // Secrets stay in main-process engine state (openbrowser-data.db).
    localStorage.setItem(UI_KEY, JSON.stringify(safe));
  } catch (err) {
    notifyStorageQuotaExceeded(err);
    // 降级策略：修剪非核心状态（丢弃全部日志、精简 profile 仅保留 UI 展示字段）
    try {
      const trimmed = {
        ...ui,
        logs: [],
        profiles: hasRealBackend ? [] : (ui.profiles || []).map((item) => trimProfileForUiStorage(item)),
      };
      localStorage.setItem(UI_KEY, JSON.stringify(trimmed));
    } catch (fallbackErr) {
      console.warn('[OpenBrowser Storage] Trimmed localStorage fallback also failed:', fallbackErr?.message || fallbackErr);
    }
  }
};
function textDelayRange() { return syncSettings.delayInput ? [syncSettings.inputMinMs / 1000, syncSettings.inputMaxMs / 1000] : [0, 0]; }
function fillSyncSettingsForm() {
  const checks = { '#settings-sync-keyboard': 'keyboard', '#settings-sync-click': 'click', '#settings-sync-scroll': 'scroll', '#settings-sync-track': 'track', '#settings-delay-click': 'delayClick', '#settings-delay-input': 'delayInput' };
  for (const [selector, name] of Object.entries(checks)) { const input = $(selector); if (input) input.checked = Boolean(syncSettings[name]); }
  const values = { '#settings-input-min': 'inputMinMs', '#settings-input-max': 'inputMaxMs', '#settings-click-min': 'clickMinMs', '#settings-click-max': 'clickMaxMs' };
  for (const [selector, name] of Object.entries(values)) { const input = $(selector); if (input) input.value = syncSettings[name]; }
  if ($('#delay-input')) $('#delay-input').checked = syncSettings.delayInput;
  if ($('#delay-click')) $('#delay-click').checked = syncSettings.delayClick;
}
function syncSettingsFromForm() {
  return normalizeSyncSettings({ keyboard: $('#settings-sync-keyboard').checked, click: $('#settings-sync-click').checked, scroll: $('#settings-sync-scroll').checked, track: $('#settings-sync-track').checked, delayClick: $('#settings-delay-click').checked, delayInput: $('#settings-delay-input').checked, inputMinMs: $('#settings-input-min').value, inputMaxMs: $('#settings-input-max').value, clickMinMs: $('#settings-click-min').value, clickMaxMs: $('#settings-click-max').value });
}
async function applySyncSettings(value, announce = false) {
  syncSettings = normalizeSyncSettings(value); localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(syncSettings)); fillSyncSettingsForm();
  await window.ops.setSyncSettings(syncSettings);
  if (announce) toast('\u540c\u6b65\u8bbe\u7f6e\u5df2\u4fdd\u5b58\uff0c\u9f20\u6807\u548c\u952e\u76d8\u5f00\u5173\u5df2\u7acb\u5373\u751f\u6548');
}
const UI_THEME_KEY = 'openbrowser-ui-skin-v1';
const UI_COLOR_MODE_KEY = 'openbrowser-ui-color-mode-v1';
const UI_THEMES = Object.freeze({
  'oceanic-fingerprint': { nameKey: 'theme.oceanic.name', colorScheme: 'dark', supportsColorMode: true },
  'merge-gateway': { nameKey: 'theme.mergeGateway.name', colorScheme: 'light' },
  'retro-desktop': { nameKey: 'theme.retro.name', colorScheme: 'light' },
  'pixel-workstation': { nameKey: 'theme.pixel.name', colorScheme: 'dark' },
  'nes-light': { nameKey: 'theme.nes.name', colorScheme: 'light' },
  'element-admin': { nameKey: 'theme.native.name', colorScheme: 'light', supportsColorMode: true },
});

function themeDisplayName(theme) {
  const def = UI_THEMES[theme];
  return def?.nameKey ? t(def.nameKey) : theme;
}

let openSelectMenu = null;
let themedSelectId = 0;

function closeSelectMenu({ restoreFocus = false } = {}) {
  if (!openSelectMenu) return;
  const { button, menu, settleTimer } = openSelectMenu;
  if (settleTimer) clearTimeout(settleTimer);
  menu.remove();
  button.classList.remove('open');
  button.setAttribute('aria-expanded', 'false');
  openSelectMenu = null;
  if (restoreFocus) button.focus();
}

function selectLabel(select) {
  const option = select.selectedOptions?.[0] || select.options[select.selectedIndex];
  return option?.textContent?.trim() || t('common.select');
}

function moveSelectMenuFocus(menu, key, fallbackIndex = null) {
  const enabled = [...menu.querySelectorAll('.themed-select-option:not(:disabled)')];
  if (!enabled.length) return;
  const focused = enabled.indexOf(document.activeElement);
  const fallback = Number.isInteger(fallbackIndex)
    ? enabled.findIndex((item) => Number(item.dataset.optionIndex) === fallbackIndex)
    : -1;
  const current = focused >= 0 ? focused : Math.max(0, fallback);
  let next = current;
  if (key === 'ArrowDown') next = (current + 1) % enabled.length;
  else if (key === 'ArrowUp') next = (current - 1 + enabled.length) % enabled.length;
  else if (key === 'Home') next = 0;
  else if (key === 'End') next = enabled.length - 1;
  enabled[next]?.focus({ preventScroll: true });
  enabled[next]?.scrollIntoView({ block: 'nearest' });
}

function syncThemedSelect(select) {
  const wrap = select.closest('.themed-select');
  if (!wrap) return;
  const button = wrap.querySelector('.themed-select-button');
  if (!button) return;
  button.querySelector('.themed-select-value').textContent = selectLabel(select);
  button.disabled = select.disabled;
  button.setAttribute('aria-label', select.getAttribute('aria-label') || select.labels?.[0]?.textContent?.trim() || selectLabel(select));
  if (openSelectMenu?.select === select) {
    const focusedIndex = Number(openSelectMenu.menu.querySelector(':focus')?.dataset.optionIndex);
    openThemedSelect(select, button, Number.isInteger(focusedIndex) ? focusedIndex : null);
  }
}

function positionSelectMenu(menu, button) {
  const rect = button.getBoundingClientRect();
  const gap = 4;
  const viewportPadding = 8;
  const menuWidth = Math.min(
    Math.max(rect.width, 160),
    window.innerWidth - viewportPadding * 2
  );
  const menuLeft = Math.min(
    Math.max(rect.left, viewportPadding),
    window.innerWidth - menuWidth - viewportPadding
  );
  const availableBelow = window.innerHeight - rect.bottom - gap - viewportPadding;
  const availableAbove = rect.top - gap - viewportPadding;
  // Prefer below; flip only when below is clearly too tight and above is better
  const openAbove = availableBelow < 160 && availableAbove > availableBelow;
  const space = Math.max(0, openAbove ? availableAbove : availableBelow);
  // Long option lists need real height — allow up to ~half viewport
  const maxHeight = Math.max(120, Math.min(Math.floor(window.innerHeight * 0.5), Math.max(space, 160), 420));
  menu.style.position = 'fixed';
  menu.style.zIndex = '2147483000';
  menu.style.width = `${menuWidth}px`;
  menu.style.maxHeight = `${maxHeight}px`;
  menu.style.overflowY = 'auto';
  menu.style.overflowX = 'hidden';

  const parent = menu.offsetParent;
  const parentRect = parent && parent !== document.body && parent !== document.documentElement
    ? parent.getBoundingClientRect()
    : null;

  const adjustedLeft = parentRect ? menuLeft - parentRect.left : menuLeft;
  menu.style.left = `${adjustedLeft}px`;

  if (openAbove) {
    const menuHeight = Math.min(menu.scrollHeight || maxHeight, maxHeight);
    const targetTop = Math.max(viewportPadding, rect.top - gap - menuHeight);
    const adjustedTop = parentRect ? targetTop - parentRect.top : targetTop;
    menu.style.top = `${adjustedTop}px`;
    menu.style.bottom = 'auto';
  } else {
    const targetTop = rect.bottom + gap;
    const adjustedTop = parentRect ? targetTop - parentRect.top : targetTop;
    menu.style.top = `${adjustedTop}px`;
    menu.style.bottom = 'auto';
  }
}

function openThemedSelect(select, button, focusIndex = null) {
  closeSelectMenu();
  if (select.disabled) return;
  const menu = element('div', 'themed-select-menu');
  menu.id = button.getAttribute('aria-controls');
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', select.getAttribute('aria-label') || tx('选择选项'));
  menu.tabIndex = -1;
  menu.dataset.themedSelectMenu = '1';
  [...select.options].forEach((option, index) => {
    const item = element('button', 'themed-select-option', option.textContent.trim());
    item.id = `${menu.id}-option-${index}`;
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(option.selected));
    item.disabled = option.disabled;
    item.dataset.optionIndex = String(index);
    if (option.selected) item.classList.add('selected');
    menu.append(item);
  });
  menu.addEventListener('keydown', (event) => {
    const item = event.target.closest('.themed-select-option');
    if (!item) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSelectMenu({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      closeSelectMenu();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      item.click();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    moveSelectMenuFocus(menu, event.key, select.selectedIndex);
  });
  // A modal dialog is in the browser top layer. No body z-index can rise above it,
  // so dialog-owned menus must join that same top-layer subtree.
  const owner = select.closest('dialog[open]') || document.body;
  owner.append(menu);
  button.classList.add('open');
  button.setAttribute('aria-expanded', 'true');
  const settleTimer = setTimeout(() => {
    if (openSelectMenu?.menu === menu) openSelectMenu.settling = false;
  }, 350);
  openSelectMenu = { select, button, menu, settling: true, settleTimer };
  positionSelectMenu(menu, button);
  // scrollIntoView can fire capture scroll and would close the menu — settle first
  requestAnimationFrame(() => {
    try {
      const requested = Number.isInteger(focusIndex)
        ? menu.querySelector(`[data-option-index="${focusIndex}"]:not(:disabled)`)
        : null;
      const active = requested || menu.querySelector('.selected:not(:disabled)') || menu.querySelector('.themed-select-option:not(:disabled)');
      active?.scrollIntoView({ block: 'nearest' });
      active?.focus({ preventScroll: true });
    } catch (_) {}
    positionSelectMenu(menu, button);
  });
}

function enhanceSelect(select) {
  if (!(select instanceof HTMLSelectElement) || select.closest('.themed-select, .themed-multiselect')) return;
  if (select.multiple) return enhanceMultiSelect(select);
  themedSelectId += 1;
  const controlId = select.id || `themed-select-${themedSelectId}`;
  const wrap = element('span', 'themed-select');
  const button = element('button', 'themed-select-button');
  button.type = 'button';
  button.id = `${controlId}-button`;
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', `${controlId}-menu`);
  button.append(element('span', 'themed-select-value'), element('span', 'themed-select-arrow', '▾'));
  select.before(wrap);
  wrap.append(select, button);
  select.classList.add('themed-select-native');
  syncThemedSelect(select);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (openSelectMenu?.select === select) closeSelectMenu();
    else openThemedSelect(select, button);
  });
  button.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape') return closeSelectMenu({ restoreFocus: true });
    if (openSelectMenu?.select === select) {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        moveSelectMenuFocus(openSelectMenu.menu, event.key, select.selectedIndex);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') return openThemedSelect(select, button);
    const enabled = [...select.options]
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => !option.disabled);
    if (!enabled.length) return openThemedSelect(select, button);
    const current = enabled.findIndex(({ index }) => index === select.selectedIndex);
    let target = 0;
    if (event.key === 'End') target = enabled.length - 1;
    else if (event.key === 'ArrowUp') target = current < 0 ? enabled.length - 1 : (current - 1 + enabled.length) % enabled.length;
    else if (event.key === 'ArrowDown') target = current < 0 ? 0 : (current + 1) % enabled.length;
    openThemedSelect(select, button, enabled[target].index);
  });
  select.addEventListener('change', () => syncThemedSelect(select));
  new MutationObserver((mutations) => {
    const needsSync = mutations.some((mutation) =>
      mutation.type === 'childList'
      || mutation.type === 'characterData'
      || mutation.target === select
      || mutation.target instanceof HTMLOptionElement
    );
    if (needsSync) syncThemedSelect(select);
  }).observe(select, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['disabled', 'label', 'selected'],
  });
}

function syncThemedMultiSelect(select, { rebuild = false } = {}) {
  const wrap = select.closest('.themed-multiselect');
  const list = wrap?.querySelector('.themed-multiselect-list');
  if (!list) return;
  const focusedIndex = Number(list.querySelector(':focus')?.dataset.optionIndex);
  if (rebuild || list.children.length !== select.options.length) {
    list.replaceChildren();
    [...select.options].forEach((option, index) => {
      const item = element('button', 'themed-multiselect-option');
      item.type = 'button';
      item.dataset.optionIndex = String(index);
      item.setAttribute('role', 'option');
      item.append(element('span', 'themed-multiselect-check', '✓'), element('span', 'themed-multiselect-label', option.textContent.trim()));
      list.append(item);
    });
  }
  [...list.children].forEach((item, index) => {
    const option = select.options[index];
    if (!option) return;
    item.classList.toggle('selected', option.selected);
    item.disabled = select.disabled || option.disabled;
    item.setAttribute('aria-selected', String(option.selected));
    item.querySelector('.themed-multiselect-label').textContent = option.textContent.trim();
  });
  list.setAttribute('aria-disabled', String(select.disabled));
  const enabledItems = [...list.querySelectorAll('.themed-multiselect-option:not(:disabled)')];
  const focusedItem = Number.isInteger(focusedIndex)
    ? list.querySelector(`[data-option-index="${focusedIndex}"]:not(:disabled)`)
    : null;
  const tabStop = focusedItem || enabledItems.find((item) => item.classList.contains('selected')) || enabledItems[0];
  [...list.children].forEach((item) => { item.tabIndex = item === tabStop ? 0 : -1; });
  if (focusedItem) focusedItem.focus({ preventScroll: true });
}

function enhanceMultiSelect(select) {
  themedSelectId += 1;
  const controlId = select.id || `themed-multiselect-${themedSelectId}`;
  const wrap = element('div', 'themed-multiselect');
  const list = element('div', 'themed-multiselect-list');
  list.id = `${controlId}-list`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-multiselectable', 'true');
  list.setAttribute('aria-label', select.getAttribute('aria-label') || select.labels?.[0]?.textContent?.trim() || tx('选择多个选项'));
  select.before(wrap);
  wrap.append(select, list);
  select.classList.add('themed-select-native');
  let anchorIndex = -1;
  const commit = (index, { range = false, toggle = true } = {}) => {
    const option = select.options[index];
    if (!option || option.disabled || select.disabled) return;
    if (range && anchorIndex >= 0) {
      const [start, end] = [anchorIndex, index].sort((a, b) => a - b);
      [...select.options].forEach((entry, optionIndex) => {
        if (!entry.disabled) entry.selected = optionIndex >= start && optionIndex <= end;
      });
    } else {
      option.selected = toggle ? !option.selected : true;
      anchorIndex = index;
    }
    select.dispatchEvent(new Event('change', { bubbles: true }));
    syncThemedMultiSelect(select);
  };
  list.addEventListener('click', (event) => {
    const item = event.target.closest('.themed-multiselect-option');
    if (!item) return;
    commit(Number(item.dataset.optionIndex), { range: event.shiftKey });
  });
  list.addEventListener('keydown', (event) => {
    const item = event.target.closest('.themed-multiselect-option');
    if (!item) return;
    const enabled = [...list.querySelectorAll('.themed-multiselect-option:not(:disabled)')];
    const current = enabled.indexOf(item);
    let next = current;
    if (event.key === 'ArrowDown') next = Math.min(enabled.length - 1, current + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, current - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = enabled.length - 1;
    else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      commit(Number(item.dataset.optionIndex), { range: event.shiftKey });
      return;
    } else return;
    event.preventDefault();
    enabled.forEach((entry) => { entry.tabIndex = entry === enabled[next] ? 0 : -1; });
    enabled[next]?.focus({ preventScroll: true });
    enabled[next]?.scrollIntoView({ block: 'nearest' });
  });
  select.addEventListener('change', () => syncThemedMultiSelect(select));
  new MutationObserver((mutations) => {
    const rebuild = mutations.some((mutation) => mutation.type === 'childList' || mutation.target instanceof HTMLOptionElement);
    syncThemedMultiSelect(select, { rebuild });
  }).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'label', 'selected'] });
  syncThemedMultiSelect(select, { rebuild: true });
}

function enhanceSelects(root = document) {
  if (root instanceof HTMLSelectElement) enhanceSelect(root);
  root.querySelectorAll?.('select').forEach(enhanceSelect);
}

function syncThemedSelects(root = document) {
  if (root instanceof HTMLSelectElement) syncThemedSelect(root);
  root.querySelectorAll?.('.themed-select > select').forEach(syncThemedSelect);
  root.querySelectorAll?.('.themed-multiselect > select').forEach((select) => syncThemedMultiSelect(select));
}

function systemPrefersDark() {
  try { return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches); } catch (_) { return false; }
}

// Preference is 'light' | 'dark' | 'auto'; 'auto' follows the OS appearance.
// Returns the effective mode 'light' | 'dark'. prefersDark is injectable for testing.
function resolveColorMode(pref, prefersDark) {
  if (pref === 'auto') return (prefersDark === undefined ? systemPrefersDark() : prefersDark) ? 'dark' : 'light';
  return pref === 'dark' ? 'dark' : 'light';
}

function readSavedColorPreference() {
  try {
    const saved = localStorage.getItem(UI_COLOR_MODE_KEY);
    if (saved === 'dark' || saved === 'light' || saved === 'auto') return saved;
  } catch (_) {}
  return 'auto'; // default: follow the operating system
}

let uiColorPreference = readSavedColorPreference();
let uiColorMode = resolveColorMode(uiColorPreference);

// While the preference is 'auto', track the OS appearance and re-apply on change.
try {
  const uiAppearanceQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (uiAppearanceQuery) {
    const onSystemAppearanceChange = () => { if (uiColorPreference === 'auto') applyColorMode('auto', false); };
    if (typeof uiAppearanceQuery.addEventListener === 'function') uiAppearanceQuery.addEventListener('change', onSystemAppearanceChange);
    else if (typeof uiAppearanceQuery.addListener === 'function') uiAppearanceQuery.addListener(onSystemAppearanceChange);
  }
} catch (_) {}

function syncAppearanceControls(theme) {
  const panel = $('#theme-appearance');
  if (!panel) return;
  const definition = UI_THEMES[theme];
  const show = Boolean(definition?.supportsColorMode);
  panel.hidden = !show;
  panel.classList.toggle('is-visible', show);
  panel.querySelectorAll('[data-color-mode]').forEach((button) => {
    // Highlight by the user's preference (light/dark/auto), not the resolved mode.
    const active = button.dataset.colorMode === uiColorPreference;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function applyColorMode(pref, persist = true) {
  uiColorPreference = (pref === 'dark' || pref === 'light' || pref === 'auto') ? pref : 'auto';
  uiColorMode = resolveColorMode(uiColorPreference);
  document.documentElement.dataset.colorMode = uiColorMode;
  if (persist) {
    try { localStorage.setItem(UI_COLOR_MODE_KEY, uiColorPreference); } catch (_) {}
  }
  const theme = document.documentElement.dataset.uiTheme || 'pixel-workstation';
  const definition = UI_THEMES[theme];
  const effectiveScheme = definition?.supportsColorMode ? uiColorMode : (definition?.colorScheme || 'dark');
  document.documentElement.style.colorScheme = effectiveScheme;
  document.documentElement.dataset.colorMode = effectiveScheme;

  const current = $('#theme-current');
  if (current) {
    current.textContent = definition?.supportsColorMode
      ? `${themeDisplayName(theme)} · ${uiColorPreference === 'auto' ? t('theme.auto') : (uiColorMode === 'dark' ? t('theme.dark') : t('theme.light'))}`
      : themeDisplayName(theme);
  }

  syncAppearanceControls(theme);
  try {
    window.ops?.setUiChrome?.({
      themeId: theme,
      colorMode: effectiveScheme
    });
  } catch (_) {}
  requestAnimationFrame(() => {
    refreshIcons();
    if (typeof positionThemePopover === 'function') positionThemePopover();
    if (typeof renderProfiles === 'function') renderProfiles();
    if (typeof renderSessions === 'function') renderSessions();
  });
}

function applyUiTheme(value, persist = true) {
  closeSelectMenu();
  // Pixel Workstation is the default; saved selections for the other skins remain supported.
  if (value === 'anime-dream') value = 'element-admin';
  const theme = Object.hasOwn(UI_THEMES, value) ? value : 'pixel-workstation';
  const definition = UI_THEMES[theme];
  document.documentElement.dataset.uiTheme = theme;
  const effectiveScheme = definition?.supportsColorMode ? uiColorMode : definition.colorScheme;
  document.documentElement.style.colorScheme = effectiveScheme;
  document.documentElement.dataset.colorMode = effectiveScheme;
  if (persist) { try { localStorage.setItem(UI_THEME_KEY, theme); } catch (_) {} }
  const current = $('#theme-current');
  if (current) {
    current.textContent = definition?.supportsColorMode
      ? `${themeDisplayName(theme)} · ${uiColorPreference === 'auto' ? t('theme.auto') : (uiColorMode === 'dark' ? t('theme.dark') : t('theme.light'))}`
      : themeDisplayName(theme);
  }
  $$('[data-ui-theme-option]').forEach((button) => {
    const active = button.dataset.uiThemeOption === theme;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  syncAppearanceControls(theme);
  // Match native window chrome (title bar) to current skin + appearance
  try {
    window.ops?.setUiChrome?.({
      themeId: theme,
      colorMode: effectiveScheme,
    });
  } catch (_) {}
  // Re-apply Lucide after theme CSS (stroke / currentColor) is in effect
  requestAnimationFrame(() => {
    refreshIcons();
    // Appearance row may appear/hide — re-clamp so options stay fully on-screen after scale
    if (typeof positionThemePopover === 'function') positionThemePopover();
    if (typeof renderProfiles === 'function') renderProfiles();
    if (typeof renderSessions === 'function') renderSessions();
  });
}

let savedUiTheme = 'oceanic-fingerprint';
try {
  savedUiTheme = localStorage.getItem(UI_THEME_KEY) || 'oceanic-fingerprint';
  const migrated = localStorage.getItem('openbrowser-ui-skin-oceanic-light-default-v1');
  if (!migrated) {
    savedUiTheme = 'oceanic-fingerprint';
    localStorage.setItem(UI_THEME_KEY, savedUiTheme);
    localStorage.setItem(UI_COLOR_MODE_KEY, 'light');
    localStorage.setItem('openbrowser-ui-skin-oceanic-light-default-v1', '1');
  }
} catch (_) {}
applyUiTheme(savedUiTheme, false);
// UI language: default = system; user can pin en/zh/ja/vi/fr/de/th/id
try {
  refreshLocaleChrome();
  window.OpenBrowserI18n?.onChange?.((resolved) => {
    invalidateViewCache();
    refreshLocaleChrome();
    applyUiTheme(document.documentElement.dataset.uiTheme || 'pixel-workstation', false);
    const activeView = document.querySelector('.view.active')?.id?.replace(/^view-/, '') || 'profiles';
    if (typeof switchView === 'function') switchView(activeView);
    if (typeof renderProfiles === 'function') renderProfiles();
    if (typeof renderGroupsPage === 'function') renderGroupsPage();
    if (typeof renderRpaStore === 'function') renderRpaStore();
    if (typeof renderSessions === 'function') renderSessions();
    if (activeView === 'rpa' && typeof refreshRpaPage === 'function') refreshRpaPage().catch(() => {});
    if (activeView === 'api-mcp' && typeof refreshApiMcpPage === 'function') refreshApiMcpPage();
    if (typeof fillGroupSelect === 'function') {
      try {
        fillGroupSelect($('#batch-assign-group'), UNGROUPED_ID, { includeUngrouped: true });
        fillGroupSelect($('#batch-add-group'), listGroups()[0]?.id || UNGROUPED_ID);
        fillGroupSelect($('#profile-create-group'), listGroups()[0]?.id || UNGROUPED_ID);
      } catch (_) {}
    }
    // Re-read engine badge with new locale
    window.ops?.getInfo?.().then((info) => updateEngineBadge(info)).catch(() => {});
    if (typeof refreshIcons === 'function') refreshIcons();
    if (typeof syncThemedSelects === 'function') syncThemedSelects();
    document.documentElement.dataset.uiLocale = resolved;
  });
  document.getElementById('ui-locale-select')?.addEventListener('change', (event) => {
    window.OpenBrowserI18n?.setPreference?.(event.target.value);
  });
} catch (_) {}
// seed group selects
try {
  fillGroupSelect($('#batch-assign-group'), UNGROUPED_ID, { includeUngrouped: true });
  fillGroupSelect($('#batch-add-group'), listGroups()[0]?.id || UNGROUPED_ID);
  fillGroupSelect($('#profile-create-group'), listGroups()[0]?.id || UNGROUPED_ID);
} catch (_) {}
enhanceSelects();
new MutationObserver((records) => {
  records.forEach((record) => record.addedNodes.forEach((node) => {
    if (node instanceof Element) enhanceSelects(node);
  }));
}).observe(document.body, { childList: true, subtree: true });

// tone: status | success | warning | error | progress. Progress stays up until the next toast.
function toast(message, { tone = 'status', duration } = {}) {
  const value = $('#toast');
  if (!value) return;
  value.textContent = message;
  value.dataset.tone = tone;
  value.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  value.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  value.setAttribute('aria-busy', tone === 'progress' ? 'true' : 'false');
  value.classList.add('show');
  clearTimeout(toastTimer);
  const ms = duration ?? (tone === 'progress' ? 0 : tone === 'error' ? 8000 : tone === 'warning' ? 5000 : 2400);
  if (ms > 0) toastTimer = setTimeout(() => value.classList.remove('show'), ms);
}

// Electron wraps IPC rejections as "Error invoking remote method 'x': Error: msg".
function ipcErrorMessage(error) {
  return String(error?.message || error || '').replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, '').trim();
}

async function confirmAction(options) {
  const confirmUi = window.OpenBrowserApp?.confirmAction || window.confirmAction;
  if (typeof confirmUi !== 'function') {
    toast(tx('确认服务尚未就绪，请稍后重试'), { tone: 'error' });
    return false;
  }
  return confirmUi(options);
}
let logsDirty = true;
function log(module, message) {
  const item = { time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), module, message };
  ui.logs.unshift(item);
  if (ui.logs.length > 200) ui.logs.length = 200;
  save();
  if (!$('#view-logs')?.classList.contains('active')) { logsDirty = true; return; }
  if (logsDirty || ui.logs.length === 1) return renderLogs();
  const target = $('#log-list');
  target.prepend(buildLogRow(item));
  if (target.childElementCount > 200) target.lastElementChild.remove();
}
function isDirectProxy(value) {
  return !value || /^(direct|offline|none)$/i.test(String(value).trim());
}

function maskProxy(value) {
  const raw = String(value || '').trim();
  if (isDirectProxy(raw)) return t('net.localDirect');
  try {
    const parsed = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? new URL(raw) : null;
    if (parsed) return parsed.protocol.replace(':', '').toUpperCase() + ' · ' + parsed.hostname + ':' + parsed.port + (parsed.username ? ' · ' + t('net.auth') : '');
  } catch (_) {}
  const parts = raw.split(':');
  return parts.length >= 4 ? 'SOCKS5 · ' + parts[0] + ':' + parts[1] + ' · ' + t('net.auth') : raw;
}

function networkModeBadge(proxy) {
  const wrap = document.createElement('div');
  wrap.className = 'network-mode-cell network-mode-cell-compact';
  if (isDirectProxy(proxy)) {
    const badge = element('span', 'net-badge net-badge-direct', t('net.direct'));
    badge.title = t('net.localDirect');
    wrap.append(badge);
  } else {
    const badge = element('span', 'net-badge net-badge-proxy', t('net.proxy'));
    badge.title = maskProxy(proxy);
    wrap.append(badge);
  }
  return wrap;
}
function countryFlag(code) { const value = String(code || '').toUpperCase(); return /^[A-Z]{2}$/.test(value) ? String.fromCodePoint(...[...value].map((char) => 127397 + char.charCodeAt(0))) : '🌐'; }
function countryName(code) {
  const locale = window.OpenBrowserI18n?.getLocale?.() === 'zh-CN' ? 'zh-CN' : (window.OpenBrowserI18n?.getLocale?.() || 'en');
  try { return new Intl.DisplayNames([locale], { type: 'region' }).of(String(code || '').toUpperCase()) || code; } catch (_) { return code || ''; }
}
function parseEditorProxy(value) {
  const parsed = parseProxyInputForUi(value, 'socks5');
  if (!parsed) return { mode: 'direct', type: 'socks5', host: '', port: '', username: '', password: '', remark: '', name: '' };
  return { mode: 'custom', ...parsed };
}

function decodeProxyPartForUi(value) {
  const raw = String(value || '');
  try { return decodeURIComponent(raw); } catch (_) {
    return raw.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
      try { return decodeURIComponent(encoded); } catch (_) { return encoded; }
    });
  }
}

function normalizeProxyProtocolForUi(value, fallback = 'socks5') {
  const protocol = String(value || fallback).trim().replace(/:$/, '').toLowerCase();
  if (protocol === 'socks5h' || protocol === 'socks5s') return 'socks5';
  return ['http', 'https', 'socks4', 'socks5'].includes(protocol) ? protocol : fallback;
}

function splitProxyRemarkForUi(value) {
  const raw = String(value || '').trim();
  const at = raw.lastIndexOf('@');
  const index = at >= 0 ? raw.indexOf('#', at) : raw.indexOf('#');
  return index < 0
    ? { source: raw, remark: '' }
    : { source: raw.slice(0, index).trim(), remark: decodeProxyPartForUi(raw.slice(index + 1)).trim() };
}

function proxyHostForUi(value) {
  const host = String(value || '').trim();
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function encodeProxyHostForUi(host) {
  return String(host || '').includes(':') && !String(host).startsWith('[') ? `[${host}]` : String(host || '');
}

function buildProxyUiValue({ protocol, host, port, username = '', password = '', remark = '' }) {
  const normalizedProtocol = normalizeProxyProtocolForUi(protocol);
  const cleanHost = proxyHostForUi(host);
  const numericPort = Number(port);
  if (!cleanHost || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new Error(tx('请填写有效的代理主机和端口'));
  }
  if (!/^[a-zA-Z0-9._:-]+$/.test(cleanHost)) throw new Error(tx('代理主机格式无效'));
  const auth = username || password
    ? `${encodeURIComponent(String(username || ''))}:${encodeURIComponent(String(password || ''))}@`
    : '';
  const suffix = String(remark || '').trim() ? `#${encodeURIComponent(String(remark).trim())}` : '';
  return `${normalizedProtocol}://${auth}${encodeProxyHostForUi(cleanHost)}:${numericPort}${suffix}`;
}

function parseProxyInputForUi(value, selectedType = 'socks5') {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value.raw ?? value.proxy ?? value.proxy_url ?? value.proxyUrl;
    if (raw != null && String(raw).trim()) {
      const parsed = parseProxyInputForUi(raw, value.protocol ?? value.type ?? selectedType);
      const redacted = parsed && [parsed.username, parsed.password].some((part) => /^\*+$/.test(String(part || '')));
      if (parsed && !redacted) {
        if (value.name) parsed.name = String(value.name).trim();
        if (value.remark && !parsed.remark) parsed.remark = String(value.remark).trim();
        return parsed;
      }
    }
    const protocol = normalizeProxyProtocolForUi(value.protocol ?? value.type ?? value.proxy_type ?? selectedType);
    const host = value.host ?? value.proxy_host ?? value.proxyHost ?? value.server;
    const port = value.port ?? value.proxy_port ?? value.proxyPort;
    if (host == null || port == null) return null;
    return {
      raw: buildProxyUiValue({
        protocol,
        host,
        port,
        username: value.username ?? value.user ?? value.proxy_user ?? value.proxy_username ?? '',
        password: value.password ?? value.pass ?? value.proxy_password ?? '',
        remark: value.remark ?? value.note ?? '',
      }),
      protocol,
      host: proxyHostForUi(host),
      port: String(Number(port)),
      username: String(value.username ?? value.user ?? value.proxy_user ?? value.proxy_username ?? ''),
      password: String(value.password ?? value.pass ?? value.proxy_password ?? ''),
      authenticated: Boolean(value.username || value.user || value.password || value.pass),
      remark: String(value.remark ?? value.note ?? '').trim(),
      name: String(value.name || value.remark || `${protocol.toUpperCase()} ${host}:${port}`).trim(),
    };
  }
  const rawValue = String(value || '').trim();
  if (!rawValue || /^(direct|offline|none)$/i.test(rawValue)) return null;
  let { source, remark } = splitProxyRemarkForUi(rawValue);
  if (!source) return null;

  source = source.replace(/^[\"'`(]+|[\"'`)]+$/g, '').trim();
  if (source.endsWith('/')) source = source.slice(0, -1).trim();
  if (!source || /^(direct|offline|none)$/i.test(source)) return null;

  let protocol = normalizeProxyProtocolForUi(selectedType);
  let body = source;
  const scheme = source.match(/^([a-z][a-z0-9+.-]*):\/\/([\s\S]*)$/i);
  if (scheme) {
    protocol = normalizeProxyProtocolForUi(scheme[1]);
    body = scheme[2];
  }

  let host = '';
  let port = '';
  let username = '';
  let password = '';
  const legacyWithScheme = scheme && body.match(/^(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5}):([^:]*):([\s\S]*)$/);
  const legacyWithoutScheme = !scheme && body.match(/^(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5}):([^:]*):([\s\S]*)$/);
  if (legacyWithScheme || legacyWithoutScheme) {
    const match = legacyWithScheme || legacyWithoutScheme;
    host = proxyHostForUi(match[1]); port = match[2]; username = decodeProxyPartForUi(match[3]); password = decodeProxyPartForUi(match[4]);
  } else if (scheme) {
    // Match the endpoint from the right. This accepts vendor-style `\\@` and
    // keeps raw @, /, and backslashes inside credentials intact.
    const authority = body.match(/^([\s\S]*?)(?:(\\@|@))?(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5})$/);
    if (!authority) throw new Error(tx('代理 URI 格式无效'));
    const userinfo = authority[1];
    const hasAuthSeparator = Boolean(authority[2]);
    host = proxyHostForUi(authority[3]); port = authority[4];
    if (hasAuthSeparator) {
      const separator = userinfo.indexOf(':');
      username = decodeProxyPartForUi(separator < 0 ? userinfo : userinfo.slice(0, separator));
      password = decodeProxyPartForUi(separator < 0 ? '' : userinfo.slice(separator + 1));
    } else if (userinfo) {
      throw new Error(tx('代理 URI 凭据格式无效'));
    }
  } else {
    const userAtHost = body.match(/^([\s\S]*?)(?:(\\@|@))(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5})\/?$/);
    const hostAtUser = !userAtHost && body.match(/^(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5})@([\s\S]*)\/?$/);
    const endpoint = !userAtHost && !hostAtUser && body.match(/^(\[[^\]]+\]|[a-zA-Z0-9._-]+):(\d{1,5})$/);
    if (userAtHost) {
      protocol = 'socks5';
      host = proxyHostForUi(userAtHost[3]); port = userAtHost[4];
      const userinfo = userAtHost[1];
      const separator = userinfo.indexOf(':');
      username = decodeProxyPartForUi(separator < 0 ? userinfo : userinfo.slice(0, separator));
      password = decodeProxyPartForUi(separator < 0 ? '' : userinfo.slice(separator + 1));
    } else if (hostAtUser) {
      protocol = 'socks5';
      host = proxyHostForUi(hostAtUser[1]); port = hostAtUser[2];
      const userinfo = hostAtUser[3];
      const separator = userinfo.indexOf(':');
      username = decodeProxyPartForUi(separator < 0 ? userinfo : userinfo.slice(0, separator));
      password = decodeProxyPartForUi(separator < 0 ? '' : userinfo.slice(separator + 1));
    } else if (endpoint) {
      host = proxyHostForUi(endpoint[1]); port = endpoint[2];
    } else {
      let tokens = null;
      if (body.includes(',')) {
        tokens = body.split(',').map((t) => t.trim());
      } else if (body.includes('|')) {
        tokens = body.split('|').map((t) => t.trim());
      } else if (/\s+/.test(body)) {
        tokens = body.split(/\s+/).map((t) => t.trim());
      } else if (/^([a-zA-Z0-9._-]+)-(\d{1,5})(?:-(.*?)(?:-([\s\S]*))?)?$/.test(body)) {
        const hm = body.match(/^([a-zA-Z0-9._-]+)-(\d{1,5})(?:-(.*?)(?:-([\s\S]*))?)?$/);
        if (hm) tokens = [hm[1], hm[2], hm[3] || '', hm[4] || ''].filter((x, idx) => idx < 2 || x);
      }
      if (tokens && tokens.length >= 2) {
        if (/^(socks5|socks4|http|https)$/i.test(tokens[0])) {
          protocol = normalizeProxyProtocolForUi(tokens[0]);
          tokens = tokens.slice(1);
        }
        if (tokens.length >= 2 && /^\d{1,5}$/.test(tokens[1])) {
          host = proxyHostForUi(tokens[0]);
          port = tokens[1];
          username = tokens[2] ? decodeProxyPartForUi(tokens[2]) : '';
          password = tokens[3] ? decodeProxyPartForUi(tokens.slice(3).join(':')) : '';
        }
      }
      if (!host || !port) {
        throw new Error(tx('代理格式应为 IP:端口、IP:端口:用户名:密码或 protocol://用户名:密码@主机:端口'));
      }
    }
  }
  const canonical = buildProxyUiValue({ protocol, host, port, username, password, remark });
  return {
    raw: canonical,
    protocol: normalizeProxyProtocolForUi(protocol),
    host,
    port: String(Number(port)),
    username,
    password,
    authenticated: Boolean(username || password),
    remark,
    name: remark || `${normalizeProxyProtocolForUi(protocol).toUpperCase()} ${host}:${port}`,
  };
}

function applyProxyLibrarySelection(kind, id) {
  const item = typeof id === 'object' && id ? id : proxyLibraryItem(id);
  if (!item) return;
  window.__proxyLibrarySelectionInProgress = true;
  try {
    const editor = kind === 'editor';
    const networkName = editor ? 'editor-network' : 'create-network';
    const proxyValue = editor ? 'custom' : 'proxy';
    const radio = document.querySelector(`input[name="${networkName}"][value="${proxyValue}"]`);
    if (radio) {
      radio.checked = true;
      try { radio.dispatchEvent(new Event('change', { bubbles: true })); } catch (_) {}
    }
    const prefix = editor ? 'editor' : 'create';
    const parsed = parseProxyInputForUi(item.raw || item, item.protocol || 'socks5');
    editorSet(`#${prefix}-proxy-type`, parsed?.protocol || item.protocol || 'socks5');
    editorSet(`#${prefix}-proxy-host`, parsed?.host || item.host || '');
    editorSet(`#${prefix}-proxy-port`, parsed?.port || item.port || '');
    editorSet(`#${prefix}-proxy-user`, parsed?.username || item.username || '');
    editorSet(`#${prefix}-proxy-password`, parsed?.password || item.password || '');
    const rawVal = parsed?.raw || item.raw || buildProxyUiValue(item);
    const rawEl = $(`#${prefix}-proxy-raw`);
    if (rawEl) rawEl.value = rawVal;
    const inputEl = $(`#${prefix}-proxy-input`);
    if (inputEl) inputEl.value = rawVal;
    const select = $(`#${prefix}-proxy-library`);
    if (select) {
      select.value = String(item.id);
      syncThemedSelect(select);
    }
    syncThemedSelects(`#${prefix}-proxy-library, #${prefix}-proxy-type`);
    if (editor) {
      const status = $('#editor-proxy-library-status');
      if (status) status.textContent = `已关联代理库：${proxyLibraryLabel(item)}`;
      window.__editorProxyAuthTouched = false;
    }
  } finally {
    window.__proxyLibrarySelectionInProgress = false;
  }
}

function proxyHasCredentials(value) {
  const parsed = parseEditorProxy(value);
  return Boolean(String(parsed.username || '') || String(parsed.password || ''));
}

function mergeRemoteProxy(localValue, remoteValue) {
  const local = String(localValue || '').trim();
  const remote = String(remoteValue || '').trim();
  // Renderer storage deliberately redacts proxy credentials. Prefer the main
  // process value when it is the only side that still has the credentials.
  if (remote && proxyHasCredentials(remote) && !proxyHasCredentials(local)) return remote;
  if (local) return local;
  return remote;
}

function proxyAuthActionForUpdate(currentValue, nextValue, networkMode = 'proxy') {
  if (networkMode === 'direct') return null;
  const current = parseEditorProxy(currentValue);
  const next = parseEditorProxy(nextValue);
  const sameEndpoint = current.mode === 'custom'
    && next.mode === 'custom'
    && current.type === next.type
    && current.host === next.host
    && String(current.port || '') === String(next.port || '');
  if (sameEndpoint
    && (String(current.username || '') || String(current.password || ''))
    && !String(next.username || '')
    && !String(next.password || '')) {
    if (typeof window !== 'undefined' && !window.__editorProxyAuthTouched) return null;
    return 'clear';
  }
  return null;
}

function editorSet(id, value) { const field = $(id); if (field) { field.value = value ?? ''; if (field instanceof HTMLSelectElement && typeof syncThemedSelect === 'function') syncThemedSelect(field); } }
function editorCheck(id, value) { const field = $(id); if (field) field.checked = Boolean(value); }
function editorSelectedNetwork() { return document.querySelector('input[name="editor-network"]:checked')?.value || 'direct'; }

function serializeEditorProxy(strict = true) {
  if (editorSelectedNetwork() === 'direct') return 'Direct';
  const protocol = normalizeProxyProtocolForUi($('#editor-proxy-type').value); const host = $('#editor-proxy-host').value.trim(); const port = Number($('#editor-proxy-port').value);
  const username = $('#editor-proxy-user').value; const password = $('#editor-proxy-password').value;
  if (!host && !$('#editor-proxy-port').value.trim() && !username && !password) return 'Direct';
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    if (strict) throw new Error(tx('请填写有效的代理主机和端口'));
    return protocol.toUpperCase() + ' · 待完善';
  }
  return buildProxyUiValue({ protocol, host, port, username, password });
}

function editorResolution() {
  const selected = $('#editor-resolution').value;
  if (selected !== 'custom') { const [width, height] = selected.split('x').map(Number); return { width, height }; }
  const width = Number($('#editor-width').value); const height = Number($('#editor-height').value);
  if (!Number.isInteger(width) || width < 640 || width > 7680 || !Number.isInteger(height) || height < 480 || height > 4320) throw new Error(tx('请填写有效的窗口宽度和高度'));
  return { width, height };
}

function editorCookies() {
  const raw = $('#editor-cookies').value.trim(); if (!raw) return '';
  let values; try { values = JSON.parse(raw); } catch (_) { throw new Error(tx('Cookie JSON 格式错误')); }
  if (!Array.isArray(values) || values.some((item) => !item || typeof item !== 'object' || typeof item.name !== 'string' || typeof item.value !== 'string')) throw new Error(tx('Cookie 必须是包含 name 和 value 的 JSON 数组'));
  return JSON.stringify(values);
}

function editorDraft(strict = true) {
  const current = ui.profiles.find((item) => item.id === editingProfileId) || {};
  let resolution = { width: Number($('#editor-width')?.value) || current.width || 1280, height: Number($('#editor-height')?.value) || current.height || 820 };
  if (strict) resolution = editorResolution();
  else if ($('#editor-resolution')?.value && $('#editor-resolution').value !== 'custom') {
    const values = $('#editor-resolution').value.split('x').map(Number);
    resolution = { width: values[0], height: values[1] };
  }
  const tabMode = document.querySelector('input[name="editor-tab-mode"]:checked')?.value || 'fixed';
  const dntMode = $('#editor-dnt-mode')?.value || 'default';
  const privacy = {
    webrtc: $('#editor-webrtc')?.value || 'proxy',
    timezoneMode: $('#editor-timezone-mode')?.value || 'ip',
    timezone: ($('#editor-timezone')?.value || '').trim(),
    geoMode: $('#editor-geo-mode')?.value || 'ip',
    latitude: $('#editor-latitude')?.value,
    longitude: $('#editor-longitude')?.value,
    accuracy: Number($('#editor-accuracy')?.value) || 100,
    languageMode: $('#editor-language-mode')?.value || 'ip',
    uiLanguage: (() => {
      const mode = $('#editor-language-mode')?.value || 'ip';
      if (mode === 'ip' || mode === 'system') return 'profile';
      return mode;
    })(),
    langFromIp: ($('#editor-language-mode')?.value || 'ip') === 'ip',
    timezoneFromIp: true,
    geoFromIp: $('#editor-geo-from-ip')?.checked !== false,
    fontMode: $('#editor-font-mode')?.value || 'default',
    fontSize: Number($('#editor-font-size')?.value) || 16,
    deviceProfile: $('#editor-device-profile')?.value || 'default',
    canvas: $('#editor-canvas')?.value || 'noise',
    webgl: $('#editor-webgl')?.value || 'noise',
    webglMeta: $('#editor-webgl-meta')?.value || 'noise',
    webgpu: $('#editor-webgpu')?.value || 'webgl',
    audio: $('#editor-audio')?.value || 'noise',
    media: $('#editor-media')?.value || 'noise',
    mediaDevices: ($('#editor-media-devices')?.value || '').trim(),
    mediaLabels: {
      audioinput: ($('#editor-media-label-audio')?.value || '').trim().slice(0, 200),
      videoinput: ($('#editor-media-label-video')?.value || '').trim().slice(0, 200),
      audiooutput: ($('#editor-media-label-output')?.value || '').trim().slice(0, 200),
    },
    battery: $('#editor-battery')?.value || 'noise',
    bluetooth: $('#editor-bluetooth')?.value || 'real',
    clientRects: $('#editor-client-rects')?.value || 'noise',
    speech: $('#editor-speech')?.value || 'noise',
    deviceNameMode: $('#editor-device-name-mode')?.value || 'noise',
    deviceName: ($('#editor-device-name')?.value || '').trim(),
    dnt: dntMode === 'on' || ($('#editor-dnt')?.checked === true),
    dntMode,
    portScanProtect: Boolean($('#editor-port-scan')?.checked),
    portScanAllow: ($('#editor-port-scan-allow')?.value || '').trim(),
    cfOptimize: $('#editor-cf-optimize')?.checked !== false,
    refreshFingerprintOnStart: Boolean($('#editor-refresh-fingerprint')?.checked),
    stabilityMode: $('#editor-stability-mode')?.value || 'auto',
    stabilityHamming: Number($('#editor-stability-hamming')?.value) || 12,
    stabilityMaxWidth: Number($('#editor-stability-max-width')?.value) || 600,
    stabilityMaxHeight: Number($('#editor-stability-max-height')?.value) || 600,
    stabilitySquare: Number($('#editor-stability-square')?.value) || 8,
    stabilityHosts: ($('#editor-stability-hosts')?.value || '').split(/[\r\n,;\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 800),
    stabilitySkipHosts: ($('#editor-stability-skip-hosts')?.value || '').split(/[\r\n,;\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 200),
    cores: (() => {
      const v = $('#editor-cores')?.value;
      if (v === '' || v == null) return '';
      const n = Number(v);
      return Number.isFinite(n) ? n : '';
    })(),
    memory: (() => {
      const v = $('#editor-memory')?.value;
      if (v === '' || v == null) return '';
      const n = Number(v);
      return Number.isFinite(n) ? n : '';
    })(),
    forceDeviceScaleFactor: current.privacy?.forceDeviceScaleFactor ?? current.privacy?.fingerprint?.forceDeviceScaleFactor ?? null,
    fingerprint: {
      ...(current.privacy?.fingerprint || {}),
      ...(current.privacy?.forceDeviceScaleFactor != null ? { forceDeviceScaleFactor: current.privacy.forceDeviceScaleFactor } : {}),
      cores: (() => {
        const v = $('#editor-cores')?.value;
        if (v === '' || v == null) return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      })(),
      memory: (() => {
        const v = $('#editor-memory')?.value;
        if (v === '' || v == null) return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      })(),
    },
  };
  const nextOs = $('#editor-os')?.value || current.os || 'Windows';
  if (current.os && String(current.os).toLowerCase() !== String(nextOs).toLowerCase()) {
    for (const key of ['os', 'platform', 'userAgent', 'clientHints', 'architecture', 'platformVersion', 'ua_full_version', 'fullVersion', 'screenWidth', 'screenHeight', 'devicePixelRatio', 'webglVendor', 'webglRenderer']) {
      delete privacy.fingerprint[key];
    }
  }
  if (strict && privacy.timezoneMode === 'custom' && privacy.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: privacy.timezone }).format(); }
    catch (_) { throw new Error(tx('自定义时区无效，请使用 Asia/Shanghai 这类 IANA 时区名称')); }
  }
  if (strict && privacy.geoMode === 'custom') {
    const latitude = Number(privacy.latitude); const longitude = Number(privacy.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw new Error(tx('自定义地理位置经纬度无效'));
    }
    privacy.latitude = latitude; privacy.longitude = longitude;
  }
  const selectedNetwork = editorSelectedNetwork();
  const selectedProxyValue = String($('#editor-proxy-library')?.value || '').trim();
  const selectedProxyId = selectedNetwork === 'direct' ? null : (proxyLibraryItem(selectedProxyValue)?.id || null);
  let proxy = serializeEditorProxy(strict);
  if (selectedNetwork !== 'direct' && isDirectProxy(proxy)) {
    if (strict && !String($('#editor-api-extract-url')?.value || '').trim()) {
      throw new Error(tx('请填写代理地址，或明确选择本地直连'));
    }
    proxy = '';
  }
  const currentProxyParsed = parseEditorProxy(current.proxy);
  const nextProxyParsed = parseEditorProxy(proxy);
  const sameEndpoint = currentProxyParsed.mode === 'custom'
    && nextProxyParsed.mode === 'custom'
    && currentProxyParsed.type === nextProxyParsed.type
    && currentProxyParsed.host === nextProxyParsed.host
    && String(currentProxyParsed.port || '') === String(nextProxyParsed.port || '');
  if (!window.__editorProxyAuthTouched && !nextProxyParsed.username && !nextProxyParsed.password) {
    if (sameEndpoint && (currentProxyParsed.username || currentProxyParsed.password)) {
      proxy = current.proxy;
    } else {
      const eng = engineProfiles.find((item) => item.id === editingProfileId);
      if (eng?.proxy) {
        const engParsed = parseEditorProxy(eng.proxy);
        if (engParsed.mode === 'custom' && engParsed.host === nextProxyParsed.host && String(engParsed.port) === String(nextProxyParsed.port) && (engParsed.username || engParsed.password)) {
          proxy = buildProxyUiValue({
            protocol: nextProxyParsed.type || engParsed.type,
            host: nextProxyParsed.host,
            port: nextProxyParsed.port,
            username: engParsed.username,
            password: engParsed.password,
          });
        }
      }
      if (!proxyHasCredentials(proxy) && selectedProxyId) {
        const libItem = proxyLibraryItem(selectedProxyId);
        if (libItem?.username || libItem?.password) {
          proxy = buildProxyUiValue({
            protocol: nextProxyParsed.type || libItem.protocol || 'socks5',
            host: nextProxyParsed.host || libItem.host,
            port: nextProxyParsed.port || libItem.port,
            username: libItem.username || '',
            password: libItem.password || '',
          });
        }
      }
    }
  }
  if (!proxyHasCredentials(proxy) && selectedProxyId) {
    const libItem = proxyLibraryItem(selectedProxyId);
    if (libItem && (libItem.username || libItem.password)) {
      const curParsed = parseEditorProxy(proxy);
      proxy = buildProxyUiValue({
        protocol: curParsed.type || libItem.protocol || 'socks5',
        host: curParsed.host || libItem.host,
        port: curParsed.port || libItem.port,
        username: libItem.username || '',
        password: libItem.password || '',
      });
    }
  }
  const proxyAuthAction = proxyAuthActionForUpdate(current.proxy, proxy, selectedNetwork);
  const draftBase = normalizeProxyAssociationForUi(current, selectedProxyId);
  return normalizeProfileSettings({
    ...draftBase,
    ...(editorNetworkResult ? {
      exitIp: editorNetworkResult.ip,
      exitCountryCode: editorNetworkResult.countryCode,
      exitTimezone: editorNetworkResult.timezone || '',
      exitLatitude: editorNetworkResult.latitude,
      exitLongitude: editorNetworkResult.longitude,
      exitCheckedAt: editorNetworkResult.checkedAt,
    } : {}),
    id: editingProfileId,
    number: current.number,
    name: displayProfileNumber(current),
    title: ($('#editor-title')?.value || '').trim(),
    browser: 'Google Chrome',
    os: $('#editor-os')?.value || current.os || 'Windows',
    userAgent: ($('#editor-user-agent')?.value || '').trim(),
    chromeMajor: (() => {
      const raw = ($('#editor-ua-chrome-major')?.value || '').trim();
      if (!raw) return null;
      const n = Number(raw);
      return Number.isInteger(n) && n >= 100 && n <= 200 ? n : null;
    })(),
    cookies: strict ? editorCookies() : ($('#editor-cookies')?.value || '').trim(),
    language: window.OpenBrowserLocale.resolveProfileLanguage({
      language: $('#editor-language')?.value || current.language || 'en-US',
      exitCountryCode: current.exitCountryCode,
      privacy: { languageMode: $('#editor-language-mode')?.value || 'ip' },
    }, editorNetworkResult || {}),
    tag: ($('#editor-tag')?.value || '').trim(),
    groupId: $('#editor-group')?.value || UNGROUPED_ID,
    note: ($('#editor-note')?.value || '').trim(),
    networkMode: selectedNetwork === 'direct' ? 'direct' : 'proxy',
    proxy,
    proxyId: selectedProxyId,
    allowFailedProxy: Boolean($('#editor-allow-failed-proxy')?.checked),
    ...(proxyAuthAction ? { proxyAuthAction } : {}),
    width: resolution.width,
    height: resolution.height,
    platform: {
      type: $('#editor-platform-type')?.value || 'other',
      startUrl: ($('#editor-start-url')?.value || '').trim(),
      username: ($('#editor-platform-user')?.value || '').trim(),
      password: $('#editor-platform-pass')?.value || '',
      totpSecret: ($('#editor-platform-2fa')?.value || '').trim(),
    },
    proxyMeta: {
      proxyId: selectedProxyId,
      ipChannel: $('#editor-ip-channel')?.value || 'ip-api',
      refreshUrl: ($('#editor-refresh-url')?.value || '').trim(),
      checkOnStart: Boolean($('#editor-proxy-check-start')?.checked),
      refreshOnStart: Boolean($('#editor-proxy-refresh-start')?.checked),
      systemProxy: $('#editor-system-proxy')?.value || 'global',
      directBypass: Boolean($('#editor-direct-bypass')?.checked),
      bypassList: ($('#editor-bypass-list')?.value || '').trim(),
      apiExtractUrl: ($('#editor-api-extract-url')?.value || '').trim(),
      backupProxies: ($('#editor-backup-proxies')?.value || '').split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8),
      fillFingerprint: $('#editor-proxy-fill-fingerprint')?.checked !== false,
      requireReady: true,
      notReadyPolicy: 'block',
      allowDirectFallback: false,
      allowFailedProxy: Boolean($('#editor-allow-failed-proxy')?.checked),
      tlsProfile: $('#editor-proxy-tls-profile')?.value || 'auto',
      tlsChromeMajor: (() => {
        const raw = ($('#editor-proxy-tls-chrome-major')?.value || '').trim();
        if (!raw) return null;
        const n = Number(raw);
        return Number.isFinite(n) && n >= 80 && n <= 200 ? Math.floor(n) : null;
      })(),
    },
    privacy,
    advanced: {
      saveCookies: $('#editor-save-cookies')?.checked !== false,
      savePasswords: Boolean($('#editor-save-passwords')?.checked),
      saveBookmarks: $('#editor-save-bookmarks')?.checked !== false,
      saveLocalStorage: $('#editor-save-local-storage')?.checked !== false,
      saveIndexedDB: $('#editor-save-indexeddb')?.checked !== false,
      saveHistory: $('#editor-save-history')?.checked !== false,
      allowSignin: Boolean($('#editor-allow-signin')?.checked),
      restoreSession: tabMode === 'restore' || Boolean($('#editor-restore-session')?.checked),
      blockVideo: Boolean($('#editor-block-video')?.checked),
      blockImages: Boolean($('#editor-block-images')?.checked),
      clearCacheOnStart: Boolean($('#editor-clear-cache')?.checked),
      cloudBackup: Boolean($('#editor-cloud-backup')?.checked),
      syncCookiesOnClose: $('#editor-sync-cookies-close')?.checked !== false,
      syncIndexedDB: Boolean($('#editor-sync-idb')?.checked),
      syncLocalStorage: Boolean($('#editor-sync-ls')?.checked),
      syncPasswords: Boolean($('#editor-sync-passwords')?.checked),
      syncExtensionData: Boolean($('#editor-sync-ext')?.checked),
      multiOpen: Boolean($('#editor-multi-open')?.checked),
      tabMode,
      startUrls: ($('#editor-start-urls')?.value || '').trim(),
      blockUrls: ($('#editor-block-urls')?.value || '').trim(),
      blockSound: Boolean($('#editor-block-sound')?.checked),
      blockPasswordPrompt: Boolean($('#editor-block-password-prompt')?.checked),
      blockRestoreDialog: $('#editor-block-restore-dialog')?.checked !== false,
      blockNotifications: $('#editor-block-notifications')?.checked !== false,
      blockPopups: Boolean($('#editor-block-popups')?.checked),
      jsHeapMax: Boolean($('#editor-js-heap-max')?.checked),
      showInfoPage: $('#editor-show-info-page')?.checked !== false,
      showPasswordOnInfo: Boolean($('#editor-show-password-info')?.checked),
      loadGlobalBookmarks: Boolean($('#editor-load-global-bookmarks')?.checked),
      showBookmarkBar: Boolean($('#editor-show-bookmark-bar')?.checked),
      uploadBookmarks: Boolean($('#editor-upload-bookmarks')?.checked),
    },
  });
}

function updateEditorVisibility() {
  const direct = editorSelectedNetwork() === 'direct';
  const proxyFields = $('#editor-proxy-fields');
  if (proxyFields) {
    proxyFields.classList.toggle('disabled', direct);
    proxyFields.hidden = direct;
  }
  $('#editor-timezone').hidden = $('#editor-timezone-mode').value !== 'custom';
  $('.geo-custom').hidden = $('#editor-geo-mode').value !== 'custom';
  const customResolution = $('#editor-resolution').value === 'custom'; $('#editor-width').hidden = !customResolution; $('#editor-height').hidden = !customResolution;
  $('#editor-font-size').hidden = $('#editor-font-mode').value !== 'custom';
}

function renderEditorSummary() {
  if (!editingProfileId) return;
  const draft = editorDraft(false); const privacy = draft.privacy; const summary = $('#editor-summary'); summary.replaceChildren();
  const labels = {
    webrtc: { proxy: tx('仅代理连接'), disabled: tx('禁用非代理 UDP'), real: tx('真实网络') }, timezoneMode: { ip: '基于出口 IP', real: '系统真实', custom: privacy.timezone || '自定义' },
    geoMode: { ip: '基于出口 IP', disabled: '禁止访问', custom: '自定义坐标' }, canvas: { real: '真实', blocked: '禁止读取' }, webgl: { real: '真实', blocked: '禁用' },
    audio: { real: '真实', muted: '静音输出' }, media: { real: '按网站询问', blocked: '禁止访问' }, speech: { real: '真实', blocked: '禁用' }, bluetooth: { real: '真实', blocked: '关闭' }
  };
  const values = [
    [tx('浏览器'), 'Google Chrome'], [tx('分组'), groupNameOf(draft)], ['User-Agent', draft.userAgent || 'Chrome 默认'], [tx('网络'), maskProxy(draft.proxy)], ['WebRTC', labels.webrtc[privacy.webrtc]],
    [tx('时区'), labels.timezoneMode[privacy.timezoneMode]], [tx('地理位置'), labels.geoMode[privacy.geoMode]], [tx('语言'), draft.language], [tx('界面语言'), privacy.uiLanguage === 'profile' ? '跟随语言' : privacy.uiLanguage],
    [tx('分辨率'), draft.width + ' × ' + draft.height], [tx('字体'), privacy.fontMode === 'custom' ? privacy.fontSize + 'px' : '默认'], ['Canvas', labels.canvas[privacy.canvas]],
    ['WebGL', labels.webgl[privacy.webgl]], ['WebGPU', privacy.webgpu === 'blocked' ? '禁用' : (privacy.webgpu === 'webgl' ? '基于 WebGL' : '真实')], ['AudioContext', labels.audio[privacy.audio]], [tx('媒体设备'), labels.media[privacy.media]],
    [tx('电池'), privacy.battery === 'blocked' ? '关闭' : (privacy.battery === 'real' ? '真实' : '随机')],
    [tx('蓝牙'), labels.bluetooth[privacy.bluetooth || 'real']],
    [tx('站点稳定性'), privacy.stabilityMode === 'force' ? '强制' : (privacy.stabilityMode === 'off' ? '关闭' : '自动')],
    [tx('代理未就绪'), draft.proxyMeta?.notReadyPolicy === 'direct' ? '回退直连' : (draft.proxyMeta?.notReadyPolicy === 'continue' ? '继续' : '阻断')],
    [tx('TLS 配置'), draft.proxyMeta?.tlsProfile || 'auto'],
    ['ClientRects', privacy.clientRects === 'real' ? '真实' : '随机'],
    ['SpeechVoices', labels.speech[privacy.speech]],
    // Must read the profile editor value — never the host Electron navigator.
    ['CPU', (() => {
      const raw = privacy.cores ?? privacy.fingerprint?.cores;
      if (raw === '' || raw === null || raw === undefined) return tx('自动');
      const n = Number(raw);
      if (!Number.isFinite(n)) return tx('自动');
      if (n === 0) return tx('真实');
      return `${n} 核`;
    })()],
    ['RAM', (() => {
      const raw = privacy.memory ?? privacy.fingerprint?.memory;
      if (raw === '' || raw === null || raw === undefined) return tx('自动');
      const n = Number(raw);
      if (!Number.isFinite(n)) return tx('自动');
      if (n === 0) return tx('真实');
      return `${n} GB`;
    })()],
    ['Do Not Track', privacy.dnt ? '启用' : '默认'],
    [tx('每次打开刷新指纹'), privacy.refreshFingerprintOnStart ? '开启' : '关闭']
  ];
  for (const [name, value] of values) { const row = document.createElement('div'); row.append(element('dt', '', name), element('dd', '', value || '默认')); summary.append(row); }
  const auditTarget = $('#editor-audit');
  if (auditTarget && window.EnvironmentAudit) {
    const report = window.EnvironmentAudit.build(draft, { systemTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    auditTarget.replaceChildren();
    const head = element('div', 'audit-head');
    head.append(element('strong', '', tx('环境一致性检查')), element('span', report.status, report.warnings ? `${report.warnings} 项需确认` : '配置一致'));
    auditTarget.append(head);
    for (const check of report.checks) {
      const row = element('div', `audit-row ${check.state}`);
      const body = element('div'); body.append(element('strong', '', check.label), element('small', '', check.detail));
      row.append(element('i', '', ''), body); auditTarget.append(row);
    }
  }
}

function setEditorTab(tab, focus = false) {
  const tabs = $$('[data-editor-tab]');
  tabs.forEach((button) => {
    const isActive = button.dataset.editorTab === tab;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    button.setAttribute('tabindex', isActive ? '0' : '-1');
    if (!button.hasAttribute('role')) button.setAttribute('role', 'tab');
    if (isActive && focus) {
      try { button.focus(); } catch (_) {}
    }
  });
  $$('[data-editor-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.editorPanel === tab));
}

function applyProfileToEditor(profile) {
  if (!profile?.id) return;
  editorNetworkResult = profile.exitIp ? { ip: profile.exitIp, countryCode: profile.exitCountryCode, timezone: profile.exitTimezone, latitude: profile.exitLatitude, longitude: profile.exitLongitude, checkedAt: profile.exitCheckedAt } : null;
  editingProfileId = profile.id;
  editorSet('#editor-id', profile.id);
  $('#editor-profile-id').textContent = displayProfileNumber(profile);
  editorSet('#editor-name', displayProfileNumber(profile));
  editorSet('#editor-title', profile.title || '');
  editorSet('#editor-browser', 'Google Chrome');
  editorSet('#editor-os', profile.os);
  editorSet('#editor-user-agent', profile.userAgent);
  editorSet('#editor-ua-chrome-major', profile.chromeMajor == null ? '' : profile.chromeMajor);
  editorSet('#editor-cookies', (() => {
    if (!profile.cookies) return '';
    try { return JSON.stringify(JSON.parse(profile.cookies), null, 2); } catch (_) { return profile.cookies; }
  })());
  editorSet('#editor-language', profile.language);
  editorSet('#editor-tag', profile.tag);
  editorSet('#editor-note', profile.note);
  editorSet('#editor-platform-type', profile.platform?.type || 'other');
  editorSet('#editor-start-url', profile.platform?.startUrl || '');
  // if type is blank, keep URL empty
  if ((profile.platform?.type || '') === 'blank') editorSet('#editor-start-url', '');
  editorSet('#editor-platform-user', profile.platform?.username || '');
  editorSet('#editor-platform-pass', profile.platform?.password || '');
  editorSet('#editor-platform-2fa', profile.platform?.totpSecret || '');
  fillGroupSelect($('#editor-group'), profile.groupId || UNGROUPED_ID, { includeUngrouped: true });
  const linkedProxyId = profileProxyId(profile);
  renderProxyLibrarySelect($('#editor-proxy-library'), linkedProxyId);
  const linkedProxy = proxyLibraryItem(linkedProxyId);
  const proxyLibraryStatus = $('#editor-proxy-library-status');
  if (proxyLibraryStatus) proxyLibraryStatus.textContent = linkedProxy
    ? `已关联代理库：${proxyLibraryLabel(linkedProxy)}`
    : (linkedProxyId ? `代理节点已失效：${linkedProxyId}` : '未关联代理库节点');
  let proxy = parseEditorProxy(profile.proxy);
  if (linkedProxy) {
    if (proxy.mode !== 'custom' || !proxy.host) {
      const libParsed = parseEditorProxy(linkedProxy.raw || buildProxyUiValue(linkedProxy));
      proxy.mode = 'custom';
      proxy.type = libParsed.type || linkedProxy.protocol || 'socks5';
      proxy.host = libParsed.host || linkedProxy.host || '';
      proxy.port = libParsed.port || linkedProxy.port || '';
      proxy.username = libParsed.username || linkedProxy.username || '';
      proxy.password = libParsed.password || linkedProxy.password || '';
    } else if (!proxy.username || !proxy.password) {
      const libParsed = parseEditorProxy(linkedProxy.raw || buildProxyUiValue(linkedProxy));
      if (libParsed && (!proxy.host || (libParsed.host === proxy.host && String(libParsed.port) === String(proxy.port)))) {
        if (!proxy.username && libParsed.username) proxy.username = libParsed.username;
        if (!proxy.password && libParsed.password) proxy.password = libParsed.password;
        if (!proxy.type && libParsed.type) proxy.type = libParsed.type;
      }
    }
  }
  if (proxy.mode === 'custom') {
    if (!proxy.username || !proxy.password) {
      const eng = engineProfiles.find((item) => item.id === profile.id);
      if (eng?.proxy) {
        const engParsed = parseEditorProxy(eng.proxy);
        if (engParsed && engParsed.host === proxy.host && String(engParsed.port) === String(proxy.port)) {
          if (!proxy.username && engParsed.username) proxy.username = engParsed.username;
          if (!proxy.password && engParsed.password) proxy.password = engParsed.password;
        }
      }
    }
  }
  const mode = document.querySelector('input[name="editor-network"][value="' + proxy.mode + '"]');
  if (mode) mode.checked = true;
  editorSet('#editor-proxy-type', ['http', 'https', 'socks5'].includes(proxy.type) ? proxy.type : 'socks5');
  editorSet('#editor-proxy-host', proxy.host);
  editorSet('#editor-proxy-port', proxy.port);
  editorSet('#editor-proxy-user', proxy.username);
  editorSet('#editor-proxy-password', proxy.password);
  const editorRawInput = $('#editor-proxy-raw');
  if (editorRawInput) {
    editorRawInput.value = proxy.mode === 'custom' && proxy.host
      ? buildProxyUiValue({ protocol: proxy.type, host: proxy.host, port: proxy.port, username: proxy.username, password: proxy.password })
      : '';
  }
  window.__editorProxyAuthTouched = false;
  editorSet('#editor-ip-channel', profile.proxyMeta.ipChannel);
  editorSet('#editor-refresh-url', profile.proxyMeta.refreshUrl);
  editorSet('#editor-api-extract-url', profile.proxyMeta.apiExtractUrl || '');
  editorSet('#editor-backup-proxies', Array.isArray(profile.proxyMeta.backupProxies) ? profile.proxyMeta.backupProxies.join('\n') : '');
  editorCheck('#editor-proxy-check-start', profile.proxyMeta.checkOnStart);
  editorCheck('#editor-proxy-refresh-start', profile.proxyMeta.refreshOnStart);
  editorCheck('#editor-proxy-fill-fingerprint', profile.proxyMeta.fillFingerprint !== false);
  editorCheck('#editor-proxy-require-ready', profile.proxyMeta.requireReady !== false);
  editorCheck('#editor-allow-failed-proxy', Boolean(profile.allowFailedProxy ?? profile.proxyMeta?.allowFailedProxy ?? profile.ignoreBrokenProxy ?? profile.proxyMeta?.ignoreBrokenProxy));
  editorSet('#editor-proxy-not-ready-policy', profile.proxyMeta.notReadyPolicy || (profile.proxyMeta.requireReady === false ? 'continue' : 'block'));
  editorSet('#editor-proxy-tls-profile', profile.proxyMeta.tlsProfile || 'auto');
  editorSet('#editor-proxy-tls-chrome-major', profile.proxyMeta.tlsChromeMajor == null ? '' : profile.proxyMeta.tlsChromeMajor);
  editorSet('#editor-system-proxy', profile.proxyMeta.systemProxy || 'global');
  editorCheck('#editor-direct-bypass', profile.proxyMeta.directBypass);
  editorSet('#editor-bypass-list', profile.proxyMeta.bypassList || '');
  if ($('#editor-proxy-result')) {
    $('#editor-proxy-result').className = 'proxy-test-result';
    $('#editor-proxy-result').textContent = profile.exitIp ? tx('上次出口：') + profile.exitIp + ' · ' + countryName(profile.exitCountryCode) : tx('尚未检测');
    $('#editor-proxy-result').setAttribute('aria-busy', 'false');
  }
  const editorProxyButton = $('#editor-test-proxy');
  if (editorProxyButton) editorProxyButton.disabled = false;
  const privacy = profile.privacy;
  editorSet('#editor-webrtc', privacy.webrtc);
  editorSet('#editor-timezone-mode', privacy.timezoneMode);
  editorSet('#editor-timezone', privacy.timezone);
  editorSet('#editor-geo-mode', privacy.geoMode);
  editorSet('#editor-latitude', privacy.latitude);
  editorSet('#editor-longitude', privacy.longitude);
  editorSet('#editor-accuracy', privacy.accuracy);
  {
    const mode = privacy.languageMode
      || (privacy.langFromIp !== false && (!privacy.uiLanguage || privacy.uiLanguage === 'profile') ? 'ip' : null)
      || (privacy.uiLanguage && privacy.uiLanguage !== 'profile' ? privacy.uiLanguage : null)
      || 'ip';
    editorSet('#editor-language-mode', mode);
    editorSet('#editor-ui-language', mode === 'ip' || mode === 'system' ? 'profile' : mode);
    editorCheck('#editor-lang-from-ip', mode === 'ip');
  }
  editorCheck('#editor-geo-from-ip', privacy.geoFromIp !== false);
  const resolutionKey = profile.width + 'x' + profile.height;
  const resolution = ['1280x820', '1366x768', '1440x900', '1920x1080'].includes(resolutionKey) ? resolutionKey : 'custom';
  editorSet('#editor-resolution', resolution);
  editorSet('#editor-width', profile.width);
  editorSet('#editor-height', profile.height);
  editorSet('#editor-font-mode', privacy.fontMode);
  editorSet('#editor-font-size', privacy.fontSize);
  editorSet('#editor-device-profile', privacy.deviceProfile || 'default');
  editorSet('#editor-canvas', privacy.canvas);
  editorSet('#editor-webgl', privacy.webgl);
  editorSet('#editor-webgl-meta', privacy.webglMeta || 'noise');
  editorSet('#editor-webgpu', privacy.webgpu);
  editorSet('#editor-audio', privacy.audio);
  editorSet('#editor-media', privacy.media);
  editorSet('#editor-media-devices', privacy.mediaDevices || '');
  editorSet('#editor-battery', privacy.battery || 'noise');
  editorSet('#editor-bluetooth', privacy.bluetooth || 'real');
  editorSet('#editor-media-label-audio', privacy.mediaLabels?.audioinput || privacy.mediaLabels?.input || '');
  editorSet('#editor-media-label-video', privacy.mediaLabels?.videoinput || privacy.mediaLabels?.video || '');
  editorSet('#editor-media-label-output', privacy.mediaLabels?.audiooutput || privacy.mediaLabels?.output || '');
  editorSet('#editor-client-rects', privacy.clientRects || 'noise');
  editorSet('#editor-speech', privacy.speech);
  // Select values are strings; 0 must stay "0" (真实), never fall through to "" (自动).
  editorSet('#editor-cores', (() => {
    const raw = privacy.cores ?? privacy.fingerprint?.cores;
    if (raw === '' || raw === null || raw === undefined) return '';
    return String(raw);
  })());
  editorSet('#editor-memory', (() => {
    const raw = privacy.memory ?? privacy.fingerprint?.memory;
    if (raw === '' || raw === null || raw === undefined) return '';
    return String(raw);
  })());
  editorSet('#editor-device-name-mode', privacy.deviceNameMode || 'noise');
  editorSet('#editor-device-name', privacy.deviceName || '');
  editorSet('#editor-dnt-mode', privacy.dntMode || (privacy.dnt ? 'on' : 'default'));
  editorCheck('#editor-dnt', privacy.dnt);
  editorCheck('#editor-port-scan', privacy.portScanProtect);
  editorSet('#editor-port-scan-allow', privacy.portScanAllow || '');
  editorCheck('#editor-cf-optimize', privacy.cfOptimize !== false);
  editorCheck('#editor-refresh-fingerprint', privacy.refreshFingerprintOnStart);
  editorSet('#editor-stability-mode', privacy.stabilityMode || 'auto');
  editorSet('#editor-stability-hamming', privacy.stabilityHamming || 12);
  editorSet('#editor-stability-max-width', privacy.stabilityMaxWidth || 600);
  editorSet('#editor-stability-max-height', privacy.stabilityMaxHeight || 600);
  editorSet('#editor-stability-square', privacy.stabilitySquare || 8);
  editorSet('#editor-stability-hosts', Array.isArray(privacy.stabilityHosts) ? privacy.stabilityHosts.join('\n') : (privacy.stabilityHosts || ''));
  editorSet('#editor-stability-skip-hosts', Array.isArray(privacy.stabilitySkipHosts) ? privacy.stabilitySkipHosts.join('\n') : (privacy.stabilitySkipHosts || ''));
  const advanced = profile.advanced;
  for (const [sel, value] of [
    ['#editor-save-cookies', advanced.saveCookies],
    ['#editor-save-passwords', advanced.savePasswords],
    ['#editor-save-bookmarks', advanced.saveBookmarks],
    ['#editor-save-local-storage', advanced.saveLocalStorage],
    ['#editor-save-indexeddb', advanced.saveIndexedDB],
    ['#editor-save-history', advanced.saveHistory],
    ['#editor-allow-signin', advanced.allowSignin],
    ['#editor-restore-session', advanced.restoreSession],
    ['#editor-block-video', advanced.blockVideo],
    ['#editor-block-images', advanced.blockImages],
    ['#editor-clear-cache', advanced.clearCacheOnStart],
    ['#editor-cloud-backup', advanced.cloudBackup],
    ['#editor-sync-cookies-close', advanced.syncCookiesOnClose !== false],
    ['#editor-sync-idb', advanced.syncIndexedDB],
    ['#editor-sync-ls', advanced.syncLocalStorage],
    ['#editor-sync-passwords', advanced.syncPasswords],
    ['#editor-sync-ext', advanced.syncExtensionData],
    ['#editor-multi-open', advanced.multiOpen],
    ['#editor-block-sound', advanced.blockSound],
    ['#editor-block-password-prompt', advanced.blockPasswordPrompt],
    ['#editor-block-restore-dialog', advanced.blockRestoreDialog],
    ['#editor-block-notifications', advanced.blockNotifications],
    ['#editor-block-popups', advanced.blockPopups],
    ['#editor-js-heap-max', advanced.jsHeapMax],
    ['#editor-show-info-page', advanced.showInfoPage],
    ['#editor-show-password-info', advanced.showPasswordOnInfo],
    ['#editor-load-global-bookmarks', advanced.loadGlobalBookmarks],
    ['#editor-show-bookmark-bar', advanced.showBookmarkBar],
    ['#editor-upload-bookmarks', advanced.uploadBookmarks],
  ]) editorCheck(sel, value);
  const tabMode = advanced.tabMode === 'restore' ? 'restore' : 'fixed';
  const tabRadio = document.querySelector('input[name="editor-tab-mode"][value="' + tabMode + '"]');
  if (tabRadio) tabRadio.checked = true;
  editorSet('#editor-start-urls', advanced.startUrls || '');
  editorSet('#editor-block-urls', advanced.blockUrls || '');
  setEditorTab('basic');
  updateEditorVisibility();
  if (typeof syncThemedSelects === 'function') syncThemedSelects($('#view-profile-editor'));
  renderEditorSummary();
  switchView('profile-editor');
}

async function openProfileEditor(id) {
  // Correct even for an A→B→A reopen: the id alone cannot distinguish sessions.
  editorSessionGeneration += 1;
  const generation = editorSessionGeneration;
  // Register the target up front so leaving the view before the async load resolves ends the session.
  editingProfileId = id;
  let profile = ui.profiles.find((item) => item.id === id);
  if (profile) {
    applyProfileToEditor(normalizeProfileSettings(profile));
  }
  if ((!profile || !profile.fingerprint) && !window.__uiAuditCalls && typeof window.ops?.getProfile === 'function') {
    try {
      const full = await window.ops.getProfile(id);
      if (generation !== editorSessionGeneration) return;
      if (full && full.id) {
        const idx = ui.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) ui.profiles[idx] = full;
        else ui.profiles.push(full);
        applyProfileToEditor(normalizeProfileSettings(full));
      }
    } catch (_) {}
  }
}

function formatProxyCheckResult(result = {}) {
  const parts = [
    result.ip || '',
    result.countryCode ? (countryFlag(result.countryCode) + ' ' + countryName(result.countryCode)) : '',
    Number.isFinite(Number(result.latencyMs)) ? (Number(result.latencyMs) + 'ms') : '',
    result.networkType || '',
    result.timezone || '',
  ].filter(Boolean);
  return parts.join(' · ');
}

function applyEditorNetworkResult(result = {}, { fillFingerprint = true } = {}) {
  editorNetworkResult = result;
  if (!fillFingerprint) return;
  if (result.timezone) {
    editorSet('#editor-timezone-mode', 'ip');
    editorSet('#editor-timezone', result.timezone);
  }
  if (result.countryCode) {
    editorSet('#editor-language-mode', 'ip');
  }
  if (Number.isFinite(Number(result.latitude)) && Number.isFinite(Number(result.longitude))) {
    editorSet('#editor-geo-mode', 'ip');
  }
  updateEditorVisibility();
  renderEditorSummary();
}

async function testEditorProxy() {
  const output = $('#editor-proxy-result');
  if (output.getAttribute('aria-busy') === 'true') return;
  const profileId = editingProfileId;
  const generation = editorSessionGeneration;
  output.setAttribute('aria-busy', 'true');
  const button = $('#editor-test-proxy');
  if (button) button.disabled = true;
  try {
    const draft = editorDraft(true);
    if (/^Direct$/i.test(draft.proxy) && !draft.proxyMeta?.apiExtractUrl) throw new Error(tx('本地直连无需代理检测'));
    output.className = 'proxy-test-result';
    output.textContent = tx('正在检测代理出口...');
    const result = await window.ops.testProfileProxy(draft);
    if (!editorSessionIsCurrent(generation, profileId)) return;
    const fill = $('#editor-proxy-fill-fingerprint')?.checked !== false;
    applyEditorNetworkResult(result, { fillFingerprint: fill });
    output.className = 'proxy-test-result success';
    output.textContent = tx('连接成功 · ') + formatProxyCheckResult(result);
  } catch (error) {
    if (!editorSessionIsCurrent(generation, profileId)) return;
    output.className = 'proxy-test-result error';
    const cls = error?.errorClass ? ` [${error.errorClass}]` : '';
    output.textContent = tx('检测失败 · ') + error.message + cls;
  } finally {
    if (editorSessionIsCurrent(generation, profileId)) {
      output.setAttribute('aria-busy', 'false');
      if (button) button.disabled = false;
    }
  }
}

async function applyEditorProxyFingerprint() {
  const output = $('#editor-proxy-result');
  const generation = editorSessionGeneration;
  const profileId = editingProfileId;
  try {
    const draft = editorDraft(true);
    if (/^Direct$/i.test(draft.proxy) && !draft.proxyMeta?.apiExtractUrl) throw new Error(tx('本地直连无需代理检测'));
    output.className = 'proxy-test-result';
    output.textContent = tx('正在用代理对齐指纹...');
    const result = await window.ops.applyProxyFingerprint(draft);
    if (!editorSessionIsCurrent(generation, profileId)) return;
    applyEditorNetworkResult(result, { fillFingerprint: true });
    output.className = 'proxy-test-result success';
    output.textContent = tx('已对齐指纹 · ') + formatProxyCheckResult(result);
    toast(tx('已按出口 IP 填充时区 / 语言 / 定位'));
  } catch (error) {
    if (!editorSessionIsCurrent(generation, profileId)) return;
    output.className = 'proxy-test-result error';
    output.textContent = tx('对齐失败 · ') + error.message;
    toast(tx('对齐失败：') + error.message);
  }
}

async function refreshEditorProxy() {
  const output = $('#editor-proxy-result');
  const generation = editorSessionGeneration;
  const profileId = editingProfileId;
  try {
    const draft = editorDraft(true);
    if (!draft.proxyMeta?.refreshUrl && !draft.proxyMeta?.apiExtractUrl) {
      throw new Error(tx('请先填写刷新 URL 或 API 提取 URL'));
    }
    output.className = 'proxy-test-result';
    output.textContent = tx('正在刷新代理...');
    const result = await window.ops.refreshProfileProxy(draft);
    if (!editorSessionIsCurrent(generation, profileId)) return;
    const network = result.network || result;
    if (result.profile?.proxy) {
      try {
        const raw = String(result.profile.proxy);
        const url = new URL(raw.includes('://') ? raw : ('socks5://' + raw));
        editorSet('#editor-proxy-type', (url.protocol || 'socks5:').replace(':', '') || 'socks5');
        editorSet('#editor-proxy-host', url.hostname || '');
        editorSet('#editor-proxy-port', url.port || '');
        editorSet('#editor-proxy-user', decodeURIComponent(url.username || ''));
        editorSet('#editor-proxy-password', decodeURIComponent(url.password || ''));
      } catch (_) {}
    }
    applyEditorNetworkResult(network, { fillFingerprint: $('#editor-proxy-fill-fingerprint')?.checked !== false });
    updateEditorVisibility();
    renderEditorSummary();
    output.className = 'proxy-test-result success';
    let msg = tx('刷新成功 · ') + formatProxyCheckResult(network);
    if (result.extractError) msg += ' · ' + tx('提取警告：') + result.extractError;
    output.textContent = msg;
    toast(result.extractError ? (tx('代理已刷新（提取有警告）')) : tx('代理已刷新'));
  } catch (error) {
    if (!editorSessionIsCurrent(generation, profileId)) return;
    output.className = 'proxy-test-result error';
    output.textContent = tx('刷新失败 · ') + error.message;
    toast(tx('刷新失败：') + error.message);
  }
}

function useSystemEditorDefaults() {
  editorSet('#editor-user-agent', ''); editorSet('#editor-timezone-mode', 'real'); editorSet('#editor-timezone', Intl.DateTimeFormat().resolvedOptions().timeZone || ''); editorSet('#editor-geo-mode', 'disabled'); editorSet('#editor-ui-language', 'system');
  editorSet('#editor-resolution', 'custom'); editorSet('#editor-width', Math.max(640, screen.availWidth || 1280)); editorSet('#editor-height', Math.max(480, screen.availHeight || 820));
  // WebGPU must stay on the product default here: "real" would pair a host adapter with a WebGL
  // identity the user may later disguise, which is a cross API contradiction a page can read.
  editorSet('#editor-webrtc', 'real'); editorSet('#editor-canvas', 'real'); editorSet('#editor-webgl', 'real'); editorSet('#editor-webgpu', 'webgl'); editorSet('#editor-audio', 'real'); editorSet('#editor-media', 'real'); editorSet('#editor-speech', 'real'); editorSet('#editor-bluetooth', 'real');
  updateEditorVisibility(); renderEditorSummary(); toast(tx('已读取本机安全默认值'));
  refreshUaMetaPreview().catch(() => {});
}

function editorOsToUaKey(osLabel) {
  const s = String(osLabel || '');
  if (/android/i.test(s)) return 'android';
  if (/mac/i.test(s)) return 'macos';
  if (/linux/i.test(s)) return 'linux';
  return 'windows';
}

async function applyBuiltUa(payload) {
  if (!window.ops?.buildUa) throw new Error(tx('UA 生成接口不可用，请重启应用'));
  const ua = await window.ops.buildUa(payload);
  editorSet('#editor-user-agent', ua.userAgent || '');
  // sync OS selector with generated UA platform
  if (ua.os === 'macos') editorSet('#editor-os', 'macOS');
  else if (ua.os === 'linux') editorSet('#editor-os', 'Linux');
  else if (ua.os === 'android') editorSet('#editor-os', 'Android');
  else if (ua.os === 'windows') editorSet('#editor-os', 'Windows');
  if (ua.chromeMajor) editorSet('#editor-ua-chrome-major', String(ua.chromeMajor));
  await showUaMetaPreview(ua);
  renderEditorSummary();
  return ua;
}

async function showUaMetaPreview(ua) {
  const el = document.getElementById('editor-ua-meta');
  if (!el) return;
  if (!ua) { el.hidden = true; el.textContent = ''; return; }
  const meta = ua.metadata || ua.userAgentMetadata || {};
  const brands = (meta.brands || []).map((b) => `${b.brand} ${b.version}`).join(', ');
  el.hidden = false;
  el.textContent = [
    'Client Hints / UserAgentMetadata',
    `platform: ${meta.platform || ''}  platformVersion: ${meta.platformVersion || ''}`,
    `architecture: ${meta.architecture || ''}  bitness: ${meta.bitness || ''}  mobile: ${meta.mobile}`,
    `uaFullVersion: ${meta.uaFullVersion || meta.fullVersion || ''}`,
    `brands: ${brands}`,
  ].join('\n');
}

async function refreshUaMetaPreview() {
  const raw = document.getElementById('editor-user-agent')?.value?.trim() || '';
  if (!raw) {
    const el = document.getElementById('editor-ua-meta');
    if (el) {
      el.hidden = false;
      el.textContent = tx('留空：启动时按环境 ID 自动生成 UA + Client Hints（各环境互不相同）');
    }
    return;
  }
  try {
    const ua = await window.ops.buildUa({
      userAgent: raw,
      os: editorOsToUaKey($('#editor-os')?.value),
      chromeMajor: Number($('#editor-ua-chrome-major')?.value) || undefined,
    });
    await showUaMetaPreview(ua);
  } catch (_) {}
}

document.getElementById('editor-ua-generate')?.addEventListener('click', async () => {
  try {
    await applyBuiltUa({
      os: editorOsToUaKey($('#editor-os')?.value),
      chromeMajor: Number($('#editor-ua-chrome-major')?.value) || undefined,
    });
    toast(tx('已按系统生成 UA + Client Hints'));
  } catch (e) { toast(e.message); }
});
document.getElementById('editor-ua-random')?.addEventListener('click', async () => {
  try {
    await applyBuiltUa({
      random: true,
      chromeMajor: Number($('#editor-ua-chrome-major')?.value) || undefined,
    });
    toast(tx('已随机生成 UA'));
  } catch (e) { toast(e.message); }
});
document.getElementById('editor-ua-clear')?.addEventListener('click', () => {
  editorSet('#editor-user-agent', '');
  refreshUaMetaPreview().catch(() => {});
  renderEditorSummary();
  toast(tx('已改为自动生成'));
});
document.getElementById('editor-user-agent')?.addEventListener('input', () => {
  clearTimeout(window.__uaPreviewTimer);
  window.__uaPreviewTimer = setTimeout(() => refreshUaMetaPreview().catch(() => {}), 300);
});
document.getElementById('editor-os')?.addEventListener('change', () => refreshUaMetaPreview().catch(() => {}));

function profileEngine(id) { return engineProfiles.find((item) => item.id === id) || { running: false, assignedExtensions: [] }; }

function viewMetaFor(view) {
  const map = {
    profiles: ['view.profiles', 'view.profiles.sub'],
    'profile-editor': ['view.profile-editor', 'view.profile-editor.sub'],
    groups: ['view.groups', 'view.groups.sub'],
    proxies: ['view.proxies', 'view.proxies.sub'],
    extensions: ['view.extensions', 'view.extensions.sub'],
    sync: ['view.sync', 'view.sync.sub'],
    rpa: ['view.rpa', 'view.rpa.sub'],
    'api-mcp': ['view.api-mcp', 'view.api-mcp.sub'],
    logs: ['view.logs', 'view.logs.sub'],
    system: ['view.system', 'view.system.sub'],
  };
  const keys = map[view] || map.profiles;
  return [t(keys[0]), t(keys[1])];
}

let proxyLibrary = [];
const selectedProxies = new Set();
let editingProxyRecord = null;

function profileProxyId(profile) {
  const source = profile && typeof profile === 'object' ? profile : {};
  const meta = source.proxyMeta && typeof source.proxyMeta === 'object' ? source.proxyMeta : {};
  for (const key of ['proxyId', 'proxy_id', 'proxyLibraryId', 'proxy_library_id']) {
    if (Object.prototype.hasOwnProperty.call(source, key)) return String(source[key] || '').trim();
  }
  for (const key of ['proxyId', 'proxy_id', 'proxyLibraryId', 'proxy_library_id']) {
    if (Object.prototype.hasOwnProperty.call(meta, key)) return String(meta[key] || '').trim();
  }
  return '';
}

function normalizeProxyAssociationForUi(profile, proxyId) {
  const next = { ...(profile || {}) };
  for (const key of ['proxy_id', 'proxy_library_id', 'proxyLibraryId', 'proxyIdAlias', 'proxyLibraryIdAlias']) delete next[key];
  const meta = { ...(next.proxyMeta || {}) };
  for (const key of ['proxy_id', 'proxy_library_id', 'proxyLibraryId', 'proxyIdAlias', 'proxyLibraryIdAlias']) delete meta[key];
  const id = String(proxyId || '').trim() || null;
  next.proxyId = id;
  meta.proxyId = id;
  next.proxyMeta = meta;
  return next;
}

function proxyLibraryItem(id) {
  const value = String(id || '').trim();
  return value ? proxyLibrary.find((item) => String(item.id) === value) || null : null;
}

function proxyLibraryLabel(item) {
  const host = item?.host && item?.port ? `${item.host}:${item.port}` : (item?.raw || '');
  return `${item?.name || host || '代理'}${host && item?.name ? ` · ${host}` : ''}`;
}

function renderProxyLibrarySelect(select, selectedId = '', { includeManual = true, includeMissing = true } = {}) {
  if (!select) return;
  const value = String(selectedId || '').trim();
  select.replaceChildren();
  if (includeManual) select.append(new Option('手动填写代理（不关联代理库）', ''));
  for (const item of proxyLibrary) {
    select.append(new Option(proxyLibraryLabel(item), String(item.id)));
  }
  if (includeMissing && value && !proxyLibraryItem(value)) {
    const missing = new Option(`代理节点已失效 · ${value}`, value);
    missing.dataset.missing = 'true';
    select.append(missing);
  }
  select.value = value;
  if (select.value !== value) select.value = '';
  syncThemedSelect(select);
}

function renderProxyLibrarySelectors() {
  renderProxyLibrarySelect($('#create-proxy-library'), $('#create-proxy-library')?.value || '');
  renderProxyLibrarySelect($('#editor-proxy-library'), profileProxyId(ui.profiles.find((item) => item.id === editingProfileId)));
  renderProxyLibrarySelect($('#batch-add-proxy-library'), $('#batch-add-proxy-library')?.value || '');
}

function switchView(view) {
  const scroller = document.querySelector('.content > main') || window;
  const currentActive = document.querySelector('.view.active')?.id?.replace(/^view-/, '');
  try {
    if (currentActive && currentActive !== view) {
      viewScrollPositions.set(currentActive, scroller.scrollTop ?? window.scrollY ?? 0);
    }
    // Leaving the editor — or leaving while an editor load is still pending — ends the session.
    if (view !== 'profile-editor' && (currentActive === 'profile-editor' || editingProfileId)) {
      editorSessionGeneration += 1;
      editingProfileId = null;
      editorNetworkResult = null;
    }
  } catch (_) {}

  $$('.nav').forEach((button) => {
    if (button.id === 'rpa-menu-toggle') {
      // parent group: active while any RPA sub-page is open
      button.classList.toggle('active', view === 'rpa');
      return;
    }
    if (button.classList.contains('nav-child') && button.dataset.view === 'rpa') {
      // showRpaPanel owns the current tab inside the RPA module.
      if (view !== 'rpa') button.classList.remove('active');
      return;
    }
    button.classList.toggle('active', button.dataset.view === view);
  });
  $$('.view').forEach((section) => section.classList.toggle('active', section.id === `view-${view}`));
  const meta = viewMetaFor(view);
  $('#page-title').textContent = meta[0]; $('#page-subtitle').textContent = meta[1];
  if (view === 'sync') {
    if (sessionRenderPending) renderSessions();
    if (!loadedViews.has('sync')) {
      if (!__refreshSessionsInFlight) refreshSessions();
    }
  }
  if (view === 'logs' && logsDirty) renderLogs();
  if (view === 'extensions') {
    if (!loadedViews.has('extensions')) {
      refreshExtensions();
    }
  }
  if (view === 'proxies') {
    if (!loadedViews.has('proxies')) {
      refreshProxies();
    }
  }
  if (view === 'groups') {
    if (!loadedViews.has('groups')) {
      renderGroupsPage();
    }
  }
  if (view === 'profiles') {
    if (!loadedViews.has('profiles')) {
      renderProfiles();
    }
  }
  if (view === 'rpa') {
    showRpaPanel(arguments[1]);
    if (!loadedViews.has('rpa')) {
      refreshRpaPage();
      loadedViews.add('rpa');
    }
  } else {
    // leaving RPA does not force-collapse; user may re-open later
    document.getElementById('rpa-menu-toggle')?.classList.remove('open');
  }
  if (view === 'api-mcp') {
    if (!loadedViews.has('api-mcp')) {
      refreshApiMcpPage();
      loadedViews.add('api-mcp');
    }
  }

  if (currentActive !== view) {
    const targetScroll = viewScrollPositions.get(view) ?? 0;
    scroller.scrollTo({ top: targetScroll, behavior: 'instant' });
  }
}

// ========== 分组管理 ==========
function renderGroupsPage() {
  const table = $('#group-table');
  const empty = $('#group-empty');
  const countEl = $('#group-count');
  if (!table) return;
  table.replaceChildren();
  const groups = listGroups();
  if (countEl) countEl.textContent = String(groups.length);
  const fragment = new DocumentFragment();
  // ungrouped row
  {
    const row = document.createElement('tr');
    const n = countProfilesInGroup('ungrouped');
    const colorCell = document.createElement('td');
    colorCell.append(buildSquareMark('—', { color: '#94a3b8', title: t('groups.ungrouped'), size: UI_MARK_SIZE, className: 'group-mark' }));
    row.append(
      colorCell,
      element('td', '', t('groups.ungrouped')),
      element('td', '', String(n)),
      element('td', '', t('groups.default')),
      element('td', '', '—')
    );
    fragment.append(row);
  }
  for (const g of groups) {
    const row = document.createElement('tr');
    const colorCell = document.createElement('td');
    const letter = String(g.name || '?').trim().charAt(0) || '?';
    colorCell.append(buildSquareMark(letter, {
      color: g.color || '#245cff',
      title: g.name,
      size: UI_MARK_SIZE,
      className: 'group-mark',
    }));
    const nameCell = document.createElement('td');
    const nameWrap = element('div', 'profile-name env-identity');
    nameWrap.append(element('strong', '', g.name));
    if (g.note) nameWrap.append(element('small', 'group-note', g.note));
    nameCell.append(nameWrap);
    const n = countProfilesInGroup(g.id);
    const actions = element('div', 'actions');
    const edit = element('button', 'mini edit', t('action.edit')); edit.dataset.groupEdit = g.id;
    const view = element('button', 'mini blue', t('action.use')); view.dataset.groupView = g.id;
    const del = element('button', 'mini', t('action.delete')); del.dataset.groupDelete = g.id;
    actions.append(view, edit, del);
    const actionCell = document.createElement('td'); actionCell.append(actions);
    row.append(colorCell, nameCell, element('td', '', String(n)), element('td', '', (g.createdAt || '').replace('T', ' ').slice(0, 16) || '—'), actionCell);
    fragment.append(row);
  }
  table.append(fragment);
  if (empty) empty.hidden = true;
  afterUiRender(document.getElementById('view-groups') || document);
  loadedViews.add('groups');
}

function openGroupDialog(group = null) {
  $('#group-edit-id').value = group?.id || '';
  $('#group-dialog-title').textContent = group ? tx('编辑分组') : tx('新建分组');
  $('#group-name').value = group?.name || '';
  $('#group-note').value = group?.note || '';
  const color = group?.color || GROUP_COLORS[listGroups().length % GROUP_COLORS.length];
  const normalizedColor = /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#245cff';
  $('#group-color').value = normalizedColor;
  $('#group-color-preview')?.style.setProperty('--group-color', normalizedColor);
  // color chips
  const chips = $('#group-color-chips');
  if (chips) {
    chips.replaceChildren();
    for (const c of GROUP_COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'group-color-pick' + (c.toLowerCase() === normalizedColor.toLowerCase() ? ' active' : '');
      b.style.background = c;
      b.dataset.color = c;
      chips.append(b);
    }
  }
  $('#group-dialog').showModal();
}

function saveGroupFromDialog() {
  const id = $('#group-edit-id').value.trim();
  const name = $('#group-name').value.trim();
  if (!name) throw new Error(tx('请输入分组名称'));
  const color = $('#group-color').value.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error(tx('颜色必须是 #RRGGBB 格式'));
  const note = $('#group-note').value.trim();
  if (id) {
    const idx = ui.groups.findIndex((g) => g.id === id);
    if (idx < 0) throw new Error(tx('分组不存在'));
    if (ui.groups.some((g) => g.id !== id && g.name === name)) throw new Error(tx('已有同名分组'));
    ui.groups[idx] = normalizeGroup({ ...ui.groups[idx], name, color, note }, idx);
  } else {
    if (ui.groups.some((g) => g.name === name)) throw new Error(tx('已有同名分组'));
    ui.groups.push(normalizeGroup({
      id: createGroupId(),
      name,
      color,
      note,
      sort: listGroups().length,
    }, listGroups().length));
  }
  save();
  invalidateViewCache(['groups', 'profiles']);
  renderGroupsPage();
  renderProfiles();
  fillGroupSelect($('#editor-group'), $('#editor-group')?.value || UNGROUPED_ID);
  fillGroupSelect($('#batch-add-group'), $('#batch-add-group')?.value || UNGROUPED_ID);
  fillGroupSelect($('#profile-create-group'), $('#profile-create-group')?.value || UNGROUPED_ID);
  fillGroupSelect($('#batch-assign-group'), '', { includeUngrouped: true });
}

async function deleteGroup(id) {
  const g = findGroup(id);
  if (!g) return;
  const n = countProfilesInGroup(id);
  if (!await confirmAction({
    title: tx('删除分组'),
    message: tx(`删除分组「${g.name}」？\n其中 ${n} 个环境将变为「未分组」。`),
    confirmLabel: tx('删除分组'),
    tone: 'danger',
  })) return;
  const hasRealBackend = typeof window.ops?.batchPatchProfiles === 'function' && typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
  if (hasRealBackend) {
    try {
      const res = await window.ops.queryProfiles({ page: 1, pageSize: 5000, filters: { activeGroupFilter: id } });
      const groupIds = (res?.rows || []).map((r) => r.id);
      if (groupIds.length) {
        await window.ops.batchPatchProfiles({ ids: groupIds, groupId: null });
      }
    } catch (_) {}
  }
  ui.profiles = ui.profiles.map((p) => (p.groupId === id ? { ...p, groupId: UNGROUPED_ID } : p));
  ui.groups = ui.groups.filter((item) => item.id !== id);
  if (activeGroupFilter === id) activeGroupFilter = 'all';
  save();
  invalidateViewCache(['groups', 'profiles']);
  if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
    window.ops.syncProfiles(ui.profiles).catch(() => {});
  }
  renderGroupsPage();
  invalidateAndRefreshProfiles({ resetScroll: true });
  toast(tx('已删除分组'));
  log('Group', '删除分组 ' + g.name);
}

async function assignSelectedToGroup(groupId) {
  const ids = [...selectedProfiles];
  if (!ids.length) throw new Error(tx('请先勾选环境'));
  const gid = groupId === 'ungrouped' ? UNGROUPED_ID : groupId;
  if (gid && !findGroup(gid)) throw new Error(tx('分组不存在'));
  if (typeof window.ops?.batchPatchProfiles === 'function' && !window.__uiAuditCalls) {
    await window.ops.batchPatchProfiles({ ids, groupId: gid || null });
  } else {
    ui.profiles = ui.profiles.map((p) => (ids.includes(p.id) ? { ...p, groupId: gid } : p));
    save();
    if (typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
  }
  invalidateViewCache(['groups', 'profiles']);
  invalidateAndRefreshProfiles();
  toast(tx(`已将 ${ids.length} 个环境移到「${gid ? groupNameOf({ groupId: gid }) : '未分组'}」`));
  log('Group', `批量移动 ${ids.length} 个环境 → ${gid || '未分组'}`);
}


function renderProxies() {
  const table = $('#proxy-table');
  const empty = $('#proxy-empty');
  const countEl = $('#proxy-count');
  if (!table) return;
  const q = ($('#proxy-search')?.value || '').trim().toLowerCase();
  const list = proxyLibrary.filter((item) => !q || [item.name, item.host, item.protocol, item.remark, item.lastIp, String(item.port)].join(' ').toLowerCase().includes(q));
  table.replaceChildren();

  /**
   * Window usage for one proxy-library record. The proxy cap is enforced in the main process off
   * the same association (profile.proxyId, or the raw endpoint for a manually pasted proxy), so
   * the badge and the blocking rule always describe the same set of windows.
   */
  const proxyUsage = (item) => {
    const raw = String(item.raw || '').trim();
    const bound = (ui.profiles || []).filter((profile) => {
      const linked = profileProxyId(profile);
      if (linked) return linked === item.id;
      return profile.networkMode === 'proxy' && raw && String(profile.proxy || '').trim() === raw;
    });
    const running = bound.filter((profile) => profileEngine(profile.id).running);
    return { bound, running, limit: Number(item.maxConcurrency) || 0 };
  };

  const fragment = new DocumentFragment();
  for (const item of list) {
    const row = document.createElement('tr');
    const checkCell = document.createElement('td');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = selectedProxies.has(item.id);
    check.dataset.proxySelect = item.id;
    checkCell.append(check);
    const host = `${item.host}:${item.port}`;
    const auth = item.authenticated ? t('common.confirm') : t('common.cancel');
    const exit = item.lastIp
      ? `${item.lastIp}${item.lastCountryCode ? ' · ' + item.lastCountryCode : ''}${item.lastCheckOk === false ? ' · 失败' : ''}`
      : (item.lastCheckOk === false ? (item.lastErrorClass || '失败') : '—');
    const latency = Number.isFinite(Number(item.lastLatencyMs)) ? `${Number(item.lastLatencyMs)}ms` : '—';
    const netType = item.lastNetworkType || '—';
    const actions = element('div', 'actions');
    const edit = iconActionButton('pencil', t('action.edit'), 'mini edit'); edit.dataset.proxyEdit = item.id;
    const isChecking = checkingProxies.has(item.id);
    const test = iconActionButton('activity', isChecking ? t('status.checking') : t('action.check'), 'mini blue'); test.dataset.proxyTest = item.id;
    if (isChecking) {
      test.disabled = true;
      test.classList.add('is-busy');
      test.setAttribute('aria-busy', 'true');
      row.classList.add('is-checking');
    }
    const apply = iconActionButton('users-round', tx('应用')); apply.dataset.proxyApply = item.id;
    const use = iconActionButton('link-2', t('action.use')); use.dataset.proxyUse = item.id;
    const del = iconActionButton('trash-2', t('action.delete'), 'mini danger'); del.dataset.proxyDelete = item.id;
    actions.append(edit, test, apply, use, del);
    const actionCell = document.createElement('td'); actionCell.append(actions);
    const proto = String(item.protocol || 'proxy').toUpperCase();
    const protoLabel = proto === 'SOCKS5' ? 'S5' : proto === 'HTTPS' ? 'HS' : proto === 'HTTP' ? 'HT' : proto.slice(0, 2);
    const nameCell = document.createElement('td');
    const nameWrap = element('div', 'profile-name env-identity');
    nameWrap.append(
      buildSquareMark(protoLabel, {
        color: proto.includes('SOCKS') ? '#22d3ee' : proto.includes('HTTPS') ? '#34d399' : '#245cff',
        title: proto,
        size: UI_MARK_SIZE,
        className: 'proxy-mark',
      }),
    );
    const nameText = document.createElement('div');
    nameText.className = 'env-identity-text';
    nameText.append(element('strong', '', item.name || host));
    nameText.append(element('small', '', host));
    nameWrap.append(nameText);
    nameCell.append(nameWrap);
    const usage = proxyUsage(item);
    const usageCell = document.createElement('td');
    const usageBadge = element('span', 'net-badge', '');
    const numbers = usage.bound.map((profile) => displayProfileNumber(profile)).join('、');
    // Translated label + raw counters: interpolating inside tx() would leave the Chinese label
    // untranslated, because the catalogs match the literal text rather than a template pattern.
    if (usage.bound.length === 0) {
      usageBadge.className = 'net-badge net-badge-idle';
      usageBadge.textContent = tx('未使用');
    } else if (usage.running.length === 0) {
      usageBadge.className = 'net-badge net-badge-idle';
      usageBadge.textContent = `${tx('闲置')} · ${usage.bound.length}`;
      usageBadge.title = `${tx('已绑定环境')}：${numbers}`;
    } else {
      const full = usage.limit > 0 && usage.running.length >= usage.limit;
      usageBadge.className = full ? 'net-badge net-badge-full' : 'net-badge net-badge-direct';
      usageBadge.textContent = full
        ? `${tx('满载')} · ${usage.running.length}/${usage.limit}`
        : `${tx('运行中')} · ${usage.running.length}`;
      usageBadge.title = `${tx('运行中环境')}：${usage.running.map((profile) => displayProfileNumber(profile)).join('、')}`;
    }
    usageCell.append(usageBadge);

    const limitCell = document.createElement('td');
    const limitText = document.createElement('span');
    limitText.className = usage.limit > 0 ? 'net-badge net-badge-proxy' : 'net-badge net-badge-idle';
    limitText.textContent = usage.limit > 0 ? String(usage.limit) : '—';
    if (usage.limit > 0) limitText.title = tx('该代理最多允许同时运行这么多窗口');
    limitCell.append(limitText);

    const speedCell = document.createElement('td');
    const live = proxyLiveResults.get(item.id);
    const isProbeOk = live ? live.ok : (item.lastProbeOk !== undefined ? item.lastProbeOk : item.lastCheckOk);
    const latencyValue = live ? live.latencyMs : item.lastLatencyMs;
    const errorClass = live ? live.errorClass : item.lastErrorClass;
    if (isChecking) {
      const badge = element('span', 'net-badge net-badge-checking');
      badge.append(element('span', 'net-badge-spinner'), document.createTextNode(t('status.checking')));
      badge.setAttribute('role', 'status');
      speedCell.append(badge);
    } else if (isProbeOk === true) {
      const badge = element('span', 'net-badge net-badge-direct', Number.isFinite(Number(latencyValue)) ? `${Number(latencyValue)}ms` : tx('可用'));
      const country = live ? live.countryCode : item.lastCountryCode;
      if (country) badge.title = country;
      speedCell.append(badge);
    } else if (isProbeOk === false) {
      const badge = element('span', 'net-badge net-badge-full', errorClass ? `${tx('失败')} (${errorClass})` : tx('失败'));
      if (live?.message) badge.title = live.message;
      speedCell.append(badge);
    } else {
      speedCell.append(element('span', 'net-badge net-badge-idle', tx('未测速')));
    }

    row.append(
      checkCell,
      nameCell,
      element('td', '', proto),
      element('td', '', host),
      element('td', '', auth),
      element('td', '', exit),
      element('td', '', latency),
      speedCell,
      element('td', '', netType),
      usageCell,
      limitCell,
      element('td', '', item.remark || '—'),
      actionCell
    );
    fragment.append(row);
  }
  table.append(fragment);
  if (empty) empty.hidden = list.length !== 0;
  if (countEl) countEl.textContent = t('rpa.store.count', { n: proxyLibrary.length }).replace('templates', tx('条')) + (q ? ` · ${t('profiles.search').split('/')[0].trim()} ${list.length}` : '');
  const selectAll = $('#proxy-select-all');
  if (selectAll) {
    const ids = list.map((i) => i.id);
    const n = ids.filter((id) => selectedProxies.has(id)).length;
    selectAll.checked = ids.length > 0 && n === ids.length;
    selectAll.indeterminate = n > 0 && n < ids.length;
  }
  if (typeof refreshIcons === 'function') refreshIcons();
  loadedViews.add('proxies');
}

async function refreshProxies() {
  try {
    proxyLibrary = await window.ops.proxyList({ q: $('#proxy-search')?.value || '' });
    if (!Array.isArray(proxyLibrary)) proxyLibrary = [];
    // Persisted results supersede mid-batch ones; speed-test results only persist when the batch ends.
    if (!proxyBatchBusy) proxyLiveResults.clear();
  } catch (error) {
    proxyLibrary = [];
    toast('加载代理库失败：' + error.message);
  }
  renderProxyLibrarySelectors();
  renderProxies();
  afterUiRender(document.getElementById('view-proxies') || document);
  loadedViews.add('proxies');
}

function openProxyDialog(item = null) {
  editingProxyRecord = item ? { ...item } : null;
  window.__proxyAuthFieldsTouched = false;
  $('#proxy-edit-id').value = item?.id || '';
  $('#proxy-dialog-title').textContent = item ? tx('编辑代理') : tx('新建代理');
  $('#proxy-name').value = item?.name || '';
  delete $('#proxy-name').dataset.autoProxyName;
  const parsed = item ? parseProxyInputForUi(item.raw || item, item.protocol || 'socks5') : null;
  $('#proxy-protocol').value = parsed?.protocol || item?.protocol || 'socks5';
  $('#proxy-ip-channel').value = item?.ipChannel || 'ip-api';
  $('#proxy-host').value = parsed?.host || item?.host || '';
  $('#proxy-port').value = parsed?.port || item?.port || '';
  $('#proxy-user').value = parsed?.username || item?.username || '';
  $('#proxy-password').value = parsed?.password || item?.password || '';
  $('#proxy-raw').value = parsed?.raw || item?.raw || '';
  $('#proxy-remark').value = parsed?.remark || item?.remark || '';
  $('#proxy-max-concurrency').value = item?.maxConcurrency ? String(item.maxConcurrency) : '';
  const result = $('#proxy-dialog-result');
  result.className = 'proxy-test-result';
  result.textContent = item?.lastIp ? tx(`上次出口：${item.lastIp}`) : tx('保存前可先检测');
  syncThemedSelects($('#proxy-dialog'));
  $('#proxy-dialog').showModal();
}

function readProxyForm() {
  const rawInput = $('#proxy-raw')?.value?.trim() || '';
  const formProtocol = $('#proxy-protocol')?.value?.trim() || '';
  const formHost = $('#proxy-host')?.value?.trim() || '';
  const formPort = $('#proxy-port')?.value?.trim() || '';
  const formUser = $('#proxy-user')?.value || '';
  const formPass = $('#proxy-password')?.value || '';
  const formName = $('#proxy-name')?.value?.trim() || '';
  const formRemark = $('#proxy-remark')?.value?.trim() || '';

  let parsed = rawInput ? parseProxyInputForUi(rawInput, formProtocol || 'socks5') : null;
  if (!parsed && (formHost.includes(':') || formHost.includes('@') || formHost.includes('/'))) {
    try { parsed = parseProxyInputForUi(formHost, formProtocol || 'socks5'); } catch (_) {}
  }

  const protocol = formProtocol || parsed?.protocol || 'socks5';
  const host = (formHost && !formHost.includes(':') && !formHost.includes('@') && !formHost.includes('/'))
    ? formHost
    : (parsed?.host || formHost);
  const port = Number(formPort || parsed?.port || 0);
  const username = formUser || parsed?.username || '';
  const password = formPass || parsed?.password || '';
  const name = formName || parsed?.name || '';
  const remark = formRemark || parsed?.remark || '';

  const builtRaw = (host && port)
    ? buildProxyUiValue({ protocol, host, port, username, password, remark })
    : (parsed?.raw || undefined);

  const draft = {
    id: $('#proxy-edit-id')?.value || undefined,
    name,
    protocol,
    host,
    port,
    username,
    password,
    raw: builtRaw,
    ipChannel: $('#proxy-ip-channel')?.value || 'direct',
    maxConcurrency: Math.max(0, Math.min(1000, Number.parseInt($('#proxy-max-concurrency')?.value || '0', 10) || 0)),
    remark,
  };
  // Empty credentials are normally redacted by round-tripped UI data. Only
  // send an explicit clear operation when the user is editing an existing
  // authenticated record and deliberately emptied both fields.
  if (editingProxyRecord?.id && editingProxyRecord.authenticated && window.__proxyAuthFieldsTouched && !username && !password) {
    draft.proxyAuthAction = 'clear';
  }
  if (editingProxyRecord?.id && editingProxyRecord.authenticated && !window.__proxyAuthFieldsTouched && !username && !password) {
    delete draft.username;
    delete draft.password;
  }
  return draft;
}

function renderGroupFilterChips() {
  const host = $('#profile-group-chips');
  if (!host) return;
  host.replaceChildren();
  const mk = (id, label, count) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'group-chip' + (activeGroupFilter === id ? ' active' : '');
    btn.dataset.groupFilter = id;
    const g = findGroup(id);
    if (g?.color) btn.style.setProperty('--chip-color', g.color);
    const dot = document.createElement('span');
    dot.className = 'dot';
    const text = document.createElement('span');
    text.textContent = label;
    const badge = document.createElement('b');
    badge.textContent = String(count);
    btn.append(dot, text, badge);
    return btn;
  };
  const hasServerCounts = Boolean(serverProfileCounts && typeof serverProfileCounts === 'object');
  const allCount = hasServerCounts ? (serverProfileCounts.active ?? serverProfileCounts.total ?? 0) : ui.profiles.filter((p) => !p.trashed).length;
  const ungroupedCount = hasServerCounts ? (serverProfileCounts.ungrouped ?? 0) : countProfilesInGroup('ungrouped');
  const trashedCount = hasServerCounts ? (serverProfileCounts.trashed ?? 0) : ui.profiles.filter((p) => Boolean(p.trashed)).length;
  host.append(mk('all', t('groups.all'), allCount));
  host.append(mk('ungrouped', t('groups.ungrouped'), ungroupedCount));
  for (const g of listGroups()) {
    const count = hasServerCounts ? (serverProfileCounts.byGroup?.[g.id] ?? 0) : countProfilesInGroup(g.id);
    host.append(mk(g.id, localizeSystemLabel(g.name), count));
  }
  const trashBtn = mk('trash', t('groups.trash'), trashedCount);
  trashBtn.classList.add('trash-chip');
  host.append(trashBtn);
}

function updateProfileSelectionUi() {
  const pageIds = visibleProfilePageIds();
  const filter = $('#profile-search')?.value || '';
  const isServerPage = Boolean(
    pagedProfilesData &&
    pagedProfilesData.query === filter &&
    pagedProfilesData.activeGroupFilter === activeGroupFilter &&
    pagedProfilesData.pageSize === profilePageSize &&
    Array.isArray(pagedProfilesData.rows)
  );

  const totalProfiles = isServerPage ? pagedProfilesData.total : (ui.profiles?.length || 0);
  if (totalProfiles === 0) {
    selectedProfiles.clear();
  } else if (!isServerPage && ui.profiles?.length > 0) {
    const currentIds = new Set(ui.profiles.map((profile) => profile.id));
    for (const id of selectedProfiles) {
      if (!currentIds.has(id)) selectedProfiles.delete(id);
    }
  }
  const count = selectedProfiles.size;
  const bar = $('#profile-selection-bar');
  const label = $('#profile-selection-count');
  if (label) label.textContent = t('profiles.selected', { n: count });
  if (bar) {
    bar.hidden = count === 0;
    bar.classList.toggle('is-visible', count > 0);
  }
  const inTrash = activeGroupFilter === 'trash';
  const restoreBtn = $('#restore-selected');
  if (restoreBtn) restoreBtn.hidden = !inTrash;
  const normalActions = [
    '#start-selected',
    '#stop-selected',
    '#copy-selected',
    '#batch-edit-preferences',
    '#batch-update',
    '#batch-set-direct',
    '.batch-group-assign',
    '#batch-assign-group-btn',
  ];
  for (const sel of normalActions) {
    const el = $(sel);
    if (el) el.hidden = inTrash;
  }
  const deleteBtn = $('#delete-selected');
  if (deleteBtn) {
    const textSpan = deleteBtn.querySelector('span');
    if (textSpan) {
      textSpan.textContent = inTrash ? t('trash.purge') : t('profiles.batchDelete');
    }
  }
  $$('#profile-table tr[data-profile-id]').forEach((row) => {
    row.classList.toggle('selected-row', selectedProfiles.has(row.dataset.profileId));
  });
  const selectedOnPage = pageIds.filter((id) => selectedProfiles.has(id)).length;
  const selectAll = $('#select-all-profiles');
  if (selectAll) {
    selectAll.setAttribute('aria-label', t('profiles.selectPage'));
    selectAll.checked = pageIds.length > 0 && selectedOnPage === pageIds.length;
    selectAll.indeterminate = selectedOnPage > 0 && selectedOnPage < pageIds.length;
  }
}

function setStartingProgress(id, progress = {}) {
  if (!id) return;
  const prev = startingProfiles.get(id) || {};
  const percentRaw = Number(progress.percent);
  const percent = Number.isFinite(percentRaw)
    ? Math.max(0, Math.min(100, Math.round(percentRaw)))
    : (START_PROGRESS_PHASES[progress.phase] ?? prev.percent ?? 8);
  startingProfiles.set(id, {
    phase: progress.phase || prev.phase || 'prepare',
    percent,
    message: progress.message || prev.message || t('status.starting'),
    updatedAt: Date.now(),
  });
}

function clearStartingProgress(id) {
  if (id) startingProfiles.delete(id);
  else startingProfiles.clear();
}

// One notice per failure: the engine's error event and the IPC rejection describe the same start.
function notifyStartFailure(id, rawError, stage = '') {
  if (!id) return;
  const message = ipcErrorMessage(rawError) || t('status.startFailed');
  const prev = startFailures.get(id);
  const now = Date.now();
  startFailures.set(id, { message, stage: stage || prev?.stage || '', at: now });
  scheduleRenderProfiles();
  if (prev && prev.message === message && now - prev.at < 5000) return;
  const profile = ui.profiles.find((item) => item.id === id);
  const phaseKey = stage ? `status.startPhase.${stage}` : '';
  const phase = phaseKey && t(phaseKey) !== phaseKey ? t(phaseKey) : '';
  const text = t('status.startFailedNotice', {
    num: profile ? displayProfileNumber(profile) : id,
    message: phase ? `[${phase}] ${message}` : message,
  });
  log('Error', text);
  toast(text, { tone: 'error' });
}

function startProgressLabel(progress) {
  if (!progress) return t('status.starting');
  const phaseKey = progress.phase ? `status.startPhase.${progress.phase}` : '';
  const phaseText = phaseKey && t(phaseKey) !== phaseKey ? t(phaseKey) : '';
  if (phaseText) return phaseText;
  if (progress.message) return progress.message;
  return t('status.starting');
}

function buildStartProgressCell(profileId, progress) {
  const wrap = element('div', 'start-progress');
  wrap.dataset.profileId = profileId;
  wrap.dataset.phase = progress?.phase || 'prepare';
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');
  const label = element('span', 'start-progress-label', startProgressLabel(progress));
  const track = element('div', 'start-progress-track');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  const percent = Math.max(0, Math.min(100, Number(progress?.percent) || 8));
  track.setAttribute('aria-valuenow', String(percent));
  track.setAttribute('aria-label', startProgressLabel(progress));
  const fill = element('div', 'start-progress-fill');
  fill.style.width = `${percent}%`;
  const shimmer = element('span', 'start-progress-shimmer');
  fill.append(shimmer);
  track.append(fill);
  const pct = element('span', 'start-progress-percent', `${percent}%`);
  wrap.append(label, track, pct);
  wrap.title = progress?.message || startProgressLabel(progress);
  return wrap;
}


async function cloneProfile(id) {
  if (typeof window.ops?.cloneProfiles === 'function' && !window.__uiAuditCalls) {
    try {
      const res = await window.ops.cloneProfiles({ ids: [id] });
      invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
      invalidateAndRefreshProfiles();
      const created = res?.profiles?.[0];
      toast(tx(created ? `已克隆环境到 #${displayProfileNumber(created)}` : '已克隆环境'));
      log('Profile', `克隆环境 ${id}`);
      return;
    } catch (error) {
      toast(tx('克隆失败：' + error.message));
      return;
    }
  }
  let target = ui.profiles.find((item) => item.id === id);
  if ((!target || !target.fingerprint) && !window.__uiAuditCalls && typeof window.ops?.getProfile === 'function') {
    try {
      const full = await window.ops.getProfile(id);
      if (full && full.id) {
        const idx = ui.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) ui.profiles[idx] = full;
        else ui.profiles.push(full);
        target = full;
      }
    } catch (_) {}
  }
  if (!target) return toast(tx('未找到要克隆的环境'));
  const number = nextProfileNumber();
  const newId = createInternalProfileId(number);
  const cloned = normalizeProfileSettings({
    ...JSON.parse(JSON.stringify(target)),
    id: newId,
    number,
    name: String(number),
    title: target.title ? `${target.title} (副本)` : '',
    cookies: '',
    exitIp: '',
    exitCountryCode: '',
    exitTimezone: '',
    exitLatitude: '',
    exitLongitude: '',
    exitCheckedAt: '',
    exitLatencyMs: '',
    exitNetworkType: '',
  });
  ui.profiles.push(cloned);
  ui.nextProfileNumber = number + 1;
  save();
  invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
  try {
    engineProfiles = await window.ops.syncProfiles(ui.profiles);
    invalidateAndRefreshProfiles();
    toast(tx(`已克隆环境 #${displayProfileNumber(target)} 到 #${number}`));
    log('Profile', `克隆环境 #${displayProfileNumber(target)} 到 #${number}`);
  } catch (error) {
    ui.profiles = ui.profiles.filter((p) => p.id !== newId);
    save();
    toast(tx('克隆失败：' + error.message));
  }
}

async function restoreProfile(id) {
  try {
    await window.ops.restoreProfiles([id]);
    const target = ui.profiles.find((item) => item.id === id);
    if (target) {
      delete target.trashed;
      delete target.trashedAt;
    }
    save();
    invalidateViewCache(['profiles', 'groups', 'sync']);
    const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
    if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    updateProfileSelectionUi();
    invalidateAndRefreshProfiles();
    toast(t('trash.restored'));
  } catch (error) {
    toast(t('trash.restoreFailed') + ': ' + error.message);
  }
}

async function purgeProfile(id) {
  if (!await confirmAction({
    title: t('trash.purge'),
    message: t('trash.confirmPurgeSingle'),
    confirmText: t('trash.purge'),
    tone: 'danger',
  })) return;
  try {
    await window.ops.purgeProfiles([id], true);
    ui.profiles = ui.profiles.filter((item) => item.id !== id);
    selectedProfiles.delete(id);
    selectedSessions.delete(id);
    save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
    if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    updateProfileSelectionUi();
    invalidateAndRefreshProfiles();
    toast(t('trash.purged'));
  } catch (error) {
    toast(t('trash.purgeFailed') + ': ' + error.message);
  }
}

function filteredProfilesForCurrentView() {
  const filter = $('#profile-search')?.value || '';
  const profileList = window.OpenBrowserProfileList;
  if (profileList?.filterProfiles) {
    return profileList.filterProfiles({
      profiles: ui.profiles,
      activeGroupFilter,
      query: filter,
      displayProfileNumber,
      groupNameOf,
    });
  }
  return ui.profiles.filter((profile) => {
    if (activeGroupFilter === 'trash') return Boolean(profile.trashed);
    if (profile.trashed) return false;
    if (activeGroupFilter === 'ungrouped') return !profile.groupId;
    if (activeGroupFilter !== 'all' && profile.groupId !== activeGroupFilter) return false;
    return true;
  });
}

function buildProfileRow(profile) {
  const info = {
    ...profile,
    ...profileEngine(profile.id),
  };
  const isCorrupted = Boolean(profile.corrupted || profile.networkMode === 'corrupted');
  const row = document.createElement('tr');
  row.dataset.profileId = profile.id;
  if (isCorrupted) row.classList.add('is-corrupted');
  const selectCell = document.createElement('td'); const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = selectedProfiles.has(profile.id); checkbox.dataset.profileSelect = profile.id; selectCell.append(checkbox);
  checkbox.setAttribute('aria-label', t('profiles.selectOne', { n: displayProfileNumber(profile) }));
  const idCell = element('td', 'col-num', displayProfileNumber(profile));
  const nameCell = document.createElement('td');
  nameCell.append(buildEnvIdentity(profile));
  const groupCell = document.createElement('td');
  groupCell.className = 'col-group';
  const badge = element('span', 'group-badge group-badge-compact', groupNameOf(profile));
  badge.style.setProperty('--chip-color', groupColorOf(profile));
  badge.title = groupNameOf(profile);
  groupCell.append(badge);
  const browserCell = document.createElement('td');
  browserCell.className = 'col-browser';
  browserCell.append(buildEnvBrowserCell(profile));
  const proxyCell = document.createElement('td');
  proxyCell.className = 'col-network';
  if (isCorrupted) {
    const wrap = document.createElement('div');
    wrap.className = 'network-mode-cell network-mode-cell-compact';
    const cBadge = element('span', 'net-badge net-badge-corrupted', t('profiles.corrupted') || '损坏');
    cBadge.title = t('profiles.corruptedHint') || '环境数据损坏，无法读取';
    wrap.append(cBadge);
    proxyCell.append(wrap);
  } else {
    proxyCell.append(networkModeBadge(profile.proxy));
  }
  const networkCell = document.createElement('td');
  networkCell.className = 'col-exit';
  const network = info.network || (profile.exitIp ? { ip: profile.exitIp, countryCode: profile.exitCountryCode, checkedAt: profile.exitCheckedAt } : null);
  const networkInfo = element('div', 'network-info network-info-compact');
  if (isCorrupted) {
    const warnEl = element('span', 'network-pending text-danger', t('profiles.corruptedHint') || '环境数据损坏');
    networkInfo.append(warnEl);
  } else if (network?.ip) {
    const code = String(network.countryCode || '').toUpperCase();
    const line = element('span', 'exit-compact', (code ? countryFlag(code) + ' ' + code : '🌐') + (network.ip ? ' · ' + String(network.ip).replace(/^(\d+\.\d+)\.\d+\.\d+$/, '$1.*.*') : ''));
    line.title = (network.ip || '') + (code ? ' · ' + countryName(code) : '');
    networkInfo.append(line);
  } else {
    networkInfo.append(element('span', 'network-pending', isDirectProxy(profile.proxy) ? t('net.localHost') : t('net.untested')));
  }
  if (!isCorrupted && !isDirectProxy(profile.proxy)) {
    const exitChecking = checkingProfileExits.has(profile.id);
    const inspect = element('button', exitChecking ? 'network-check is-busy' : 'network-check', exitChecking ? t('status.checking') : t('action.check'));
    inspect.title = network?.ip ? t('action.recheck') : t('action.checkExit');
    inspect.dataset.proxyCheck = profile.id;
    if (exitChecking) { inspect.disabled = true; inspect.setAttribute('aria-busy', 'true'); }
    networkInfo.append(inspect);
  }
  networkCell.append(networkInfo);
  const extensionCell = element('td', 'col-ext', String(info.assignedExtensions?.length || 0));
  const statusCell = document.createElement('td');
  statusCell.className = 'col-status';
  const starting = !info.running && startingProfiles.has(profile.id);
  if (isCorrupted) {
    const status = element('span', 'status status-compact status-corrupted', t('status.corrupted') || '异常');
    status.title = t('profiles.corruptedHint') || '环境数据损坏，无法读取';
    statusCell.append(status);
  } else if (starting) {
    statusCell.append(buildStartProgressCell(profile.id, startingProfiles.get(profile.id)));
    row.classList.add('is-starting');
  } else if (!info.running && startFailures.has(profile.id)) {
    const failure = startFailures.get(profile.id);
    const status = element('span', 'status status-compact status-failed', t('status.startFailed'));
    status.title = failure.message;
    status.setAttribute('role', 'alert');
    statusCell.append(status);
  } else {
    const status = element('span', `status status-compact ${info.running ? 'running' : ''}`, info.running ? t('status.run') : t('status.stop'));
    if (info.running && info.port) status.title = t('status.runningCdp', { port: info.port });
    statusCell.append(status);
  }
  const actionCell = document.createElement('td');
  actionCell.className = 'col-actions';
  const actions = element('div', 'actions');
  if (activeGroupFilter === 'trash') {
    const restore = iconActionButton('rotate-ccw', t('trash.restore'), 'mini restore');
    restore.dataset.action = 'restore';
    restore.dataset.id = profile.id;
    const purge = iconActionButton('trash-2', t('trash.purge'), 'mini danger purge');
    purge.dataset.action = 'purge';
    purge.dataset.id = profile.id;
    actions.append(restore, purge);
  } else {
    const toggle = iconActionButton(info.running ? 'square' : 'play', info.running ? t('action.stop') : (starting ? t('status.starting') : t('action.start')));
    toggle.dataset.action = info.running ? 'stop' : 'start';
    toggle.dataset.id = profile.id;
    if (starting) {
      toggle.disabled = true;
      toggle.classList.add('is-starting');
      toggle.title = startProgressLabel(startingProfiles.get(profile.id));
      toggle.setAttribute('aria-label', toggle.title);
      toggle.setAttribute('aria-disabled', 'true');
    }
    const sync = iconActionButton('panels-top-left', t('profiles.syncSelect'), 'mini blue'); sync.dataset.action = 'select-sync'; sync.dataset.id = profile.id; sync.disabled = !info.running || starting; if (sync.disabled) sync.setAttribute('aria-disabled', 'true');
    const robot = iconActionButton('bot', t('action.cookieRobot') || '养号预热', 'mini robot'); robot.dataset.action = 'cookie-robot'; robot.dataset.id = profile.id;
    const edit = iconActionButton('pencil', t('action.edit'), 'mini edit'); edit.dataset.action = 'edit'; edit.dataset.id = profile.id;
    const clone = iconActionButton('copy', t('action.clone') || '克隆', 'mini clone'); clone.dataset.action = 'clone'; clone.dataset.id = profile.id;
    actions.append(toggle, sync, robot, edit, clone);
  }
  actionCell.append(actions);
  row.append(selectCell, idCell, nameCell, groupCell, browserCell, proxyCell, networkCell, extensionCell, statusCell, actionCell);
  return row;
}

let pagedProfilesData = null;
let serverProfileCounts = null;
let pagedQueryInProgress = false;
let pendingPagedQuery = null;
let measuredProfileRowHeight = 56;

// Only a response for the filter AND page still on screen may be applied; stale ones change nothing.
function profilesPageRequestIsCurrent(req) {
  return req.page === profilePage &&
    req.filters.activeGroupFilter === activeGroupFilter &&
    req.filters.query === ($('#profile-search')?.value || '') &&
    req.pageSize === profilePageSize;
}

async function requestProfilesPage(options = {}) {
  if (window.__uiAuditCalls || typeof window.ops?.queryProfiles !== 'function') return null;
  const req = {
    page: options.page || profilePage,
    pageSize: options.pageSize || profilePageSize,
    filters: {
      query: options.query !== undefined ? options.query : ($('#profile-search')?.value || ''),
      activeGroupFilter: options.groupFilter !== undefined ? options.groupFilter : activeGroupFilter,
      ...(options.filters || {}),
    },
    sort: options.sort || 'number ASC',
  };

  if (pagedQueryInProgress) {
    // Last request wins; it already carries its own captured filter/page.
    pendingPagedQuery = req;
    return null;
  }
  pagedQueryInProgress = true;
  try {
    const res = await window.ops.queryProfiles(req);
    if (!profilesPageRequestIsCurrent(req)) return null;
    // A newer request is already queued: its response is the one to apply.
    if (pendingPagedQuery) return null;
    if (res && Array.isArray(res.rows)) {
      if (res.counts) {
        serverProfileCounts = res.counts;
      }
      if (res.rows.length === 0 && res.total > 0 && req.page > 1) {
        // Queue the corrected page for the common scheduler instead of recursing (avoids a second in-flight request).
        const fixedPage = Math.max(1, Math.ceil(res.total / (res.pageSize || req.pageSize)));
        profilePage = fixedPage;
        pendingPagedQuery = { ...req, page: fixedPage };
        return null;
      }
      pagedProfilesData = {
        total: res.total,
        page: res.page,
        pageSize: res.pageSize,
        rows: res.rows,
        query: req.filters.query,
        activeGroupFilter: req.filters.activeGroupFilter,
      };
      // A newer page target may have been queued while this response was in flight.
      if (req.page === profilePage) profilePage = res.page;
      renderProfiles();
      return res;
    }
  } catch (err) {
    // A failed fetch must not discard whatever is already rendered.
    console.warn('[ProfilePagination] queryProfiles failed, falling back to local profiles:', err.message);
    // Roll the page label back to the rows still on screen; a stale failure changes nothing.
    if (profilesPageRequestIsCurrent(req) && !pendingPagedQuery && pagedProfilesData &&
        pagedProfilesData.query === req.filters.query &&
        pagedProfilesData.activeGroupFilter === req.filters.activeGroupFilter &&
        pagedProfilesData.pageSize === req.pageSize &&
        Array.isArray(pagedProfilesData.rows) && pagedProfilesData.rows.length &&
        pagedProfilesData.page !== profilePage) {
      profilePage = pagedProfilesData.page;
      renderProfiles();
    }
  } finally {
    pagedQueryInProgress = false;
    if (pendingPagedQuery) {
      const next = pendingPagedQuery;
      pendingPagedQuery = null;
      requestProfilesPage(next);
    }
  }
  return null;
}

function invalidateAndRefreshProfiles({ resetScroll = false } = {}) {
  pagedProfilesData = null;
  if (resetScroll) {
    resetProfileTableScroll();
  }
  renderProfiles();
  if (typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls) {
    requestProfilesPage();
  }
  if (typeof window.ops?.profileCounts === 'function' && !window.__uiAuditCalls) {
    window.ops.profileCounts().then((counts) => {
      if (counts) {
        serverProfileCounts = counts;
        renderGroupFilterChips();
      }
    }).catch(() => {});
  }
}
window.invalidateAndRefreshProfiles = invalidateAndRefreshProfiles;
window.requestProfilesPage = requestProfilesPage;
window.addEventListener('openbrowser:refresh-profiles', (e) => {
  invalidateAndRefreshProfiles({ resetScroll: Boolean(e?.detail?.resetScroll) });
});

let _virtualScrollAttached = false;
let _virtualScrollRaf = 0;
let _suppressVirtualScroll = false;
function attachTableCardVirtualScroll() {
  if (_virtualScrollAttached) return;
  const card = document.querySelector('#view-profiles .table-card');
  if (!card) return;
  _virtualScrollAttached = true;
  let lastScrollTop = card.scrollTop;
  card.addEventListener('scroll', () => {
    if (_suppressVirtualScroll) {
      lastScrollTop = card.scrollTop;
      return;
    }
    if (card.scrollTop === lastScrollTop) return;
    lastScrollTop = card.scrollTop;
    if (_virtualScrollRaf) return;
    _virtualScrollRaf = requestAnimationFrame(() => {
      _virtualScrollRaf = 0;
      const vp = document.getElementById('view-profiles');
      if (vp && (!vp.classList.contains('view') || vp.classList.contains('active'))) {
        renderProfiles();
      }
    });
  }, { passive: true });
}

function renderProfiles() {
  renderGroupFilterChips();
  const table = $('#profile-table');
  if (!table) return;

  const card = table.closest('.table-card');
  const savedScrollTop = card ? card.scrollTop : 0;
  const rawClientHeight = card?.clientHeight || 0;
  const maxCardHeight = card ? Number.parseFloat(getComputedStyle(card).maxHeight) : 0;
  const measuredViewportHeight = rawClientHeight >= 320
    ? rawClientHeight
    : (Number.isFinite(maxCardHeight) && maxCardHeight > 0 ? maxCardHeight : 600);
  const existingSampleRow = table.querySelector('tr:not(.virtual-spacer)');
  if (existingSampleRow && existingSampleRow.offsetHeight > 20) {
    measuredProfileRowHeight = existingSampleRow.offsetHeight;
  }

  table.replaceChildren();

  const filter = $('#profile-search')?.value || '';
  // With a server, `profilePage` is the requested target and must never be rewritten by the local single-page summary.
  const serverPagingActive = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
  const cacheMatchesFilter = Boolean(
    pagedProfilesData &&
    pagedProfilesData.query === filter &&
    pagedProfilesData.activeGroupFilter === activeGroupFilter &&
    pagedProfilesData.pageSize === profilePageSize &&
    Array.isArray(pagedProfilesData.rows)
  );

  let visible = [];
  let totalCount = 0;
  let totalPages = 1;

  if (cacheMatchesFilter) {
    totalCount = pagedProfilesData.total;
    totalPages = Math.max(1, Math.ceil(totalCount / profilePageSize));
    // A just-requested page may briefly render the previous rows until it settles.
    visible = pagedProfilesData.rows;
    if (profilePage > totalPages) totalPages = profilePage;
  } else {
    const filtered = filteredProfilesForCurrentView();
    const pageData = window.OpenBrowserProfileList?.paginate?.(filtered, serverPagingActive ? 1 : profilePage, profilePageSize)
      || { items: filtered, currentPage: 1, totalPages: 1 };
    if (!serverPagingActive) profilePage = pageData.currentPage;
    totalPages = serverPagingActive ? Math.max(profilePage, pageData.totalPages) : pageData.totalPages;
    visible = pageData.items;
    totalCount = filtered.length;
  }

  let rowsToRender = visible;
  if (visible.length > 25 && card && window.OpenBrowserProfileList?.calculateVirtualRange) {
    const vr = window.OpenBrowserProfileList.calculateVirtualRange({
      total: visible.length,
      scrollTop: savedScrollTop,
      viewportHeight: measuredViewportHeight,
      rowHeight: measuredProfileRowHeight,
      overscan: 5,
    });
    const frag = document.createDocumentFragment();
    if (vr.topPadding > 0) {
      const topSpacer = document.createElement('tr');
      topSpacer.className = 'virtual-spacer';
      topSpacer.style.height = `${vr.topPadding}px`;
      const td = document.createElement('td');
      td.colSpan = 10;
      td.style.height = `${vr.topPadding}px`;
      td.style.padding = '0';
      td.style.border = '0';
      topSpacer.append(td);
      frag.append(topSpacer);
    }
    rowsToRender = visible.slice(vr.startIndex, vr.endIndex);
    for (const profile of rowsToRender) {
      frag.append(buildProfileRow(profile));
    }
    if (vr.bottomPadding > 0) {
      const bottomSpacer = document.createElement('tr');
      bottomSpacer.className = 'virtual-spacer';
      bottomSpacer.style.height = `${vr.bottomPadding}px`;
      const td = document.createElement('td');
      td.colSpan = 10;
      td.style.height = `${vr.bottomPadding}px`;
      td.style.padding = '0';
      td.style.border = '0';
      bottomSpacer.append(td);
      frag.append(bottomSpacer);
    }
    table.append(frag);
    if (savedScrollTop > 0 && Math.abs(card.scrollTop - savedScrollTop) > 1) {
      _suppressVirtualScroll = true;
      card.scrollTop = savedScrollTop;
      requestAnimationFrame(() => { _suppressVirtualScroll = false; });
    }
    const firstRenderedRow = table.querySelector('tr:not(.virtual-spacer)');
    if (firstRenderedRow && firstRenderedRow.offsetHeight > 20) {
      const actualH = firstRenderedRow.offsetHeight;
      if (Math.abs(actualH - measuredProfileRowHeight) > 2) {
        measuredProfileRowHeight = actualH;
        const topSp = table.querySelector('tr.virtual-spacer:first-child');
        if (topSp && vr.startIndex > 0) {
          const newTopH = vr.startIndex * actualH;
          topSp.style.height = `${newTopH}px`;
          if (topSp.firstElementChild) topSp.firstElementChild.style.height = `${newTopH}px`;
        }
        const bottomSp = table.querySelector('tr.virtual-spacer:last-child');
        if (bottomSp && vr.endIndex < visible.length) {
          const newBottomH = Math.max(0, (visible.length - vr.endIndex) * actualH);
          bottomSp.style.height = `${newBottomH}px`;
          if (bottomSp.firstElementChild) bottomSp.firstElementChild.style.height = `${newBottomH}px`;
        }
      }
    }
  } else {
    const frag = document.createDocumentFragment();
    for (const profile of rowsToRender) {
      frag.append(buildProfileRow(profile));
    }
    table.append(frag);
  }

  const inTrash = activeGroupFilter === 'trash';
  const emptyBtn = $('#empty-trash-btn');
  if (emptyBtn) emptyBtn.hidden = !inTrash;
  const toolbarLeftButtons = ['#create-profile', '#batch-add', '#batch-import', '#toolbar-cookie-robot', '#renumber-profiles'];
  for (const sel of toolbarLeftButtons) {
    const el = $(sel);
    if (el) el.hidden = inTrash;
  }
  const empty = $('#profile-empty');
  const hasServerProfiles = Boolean(serverProfileCounts && (serverProfileCounts.total > 0 || serverProfileCounts.active > 0));
  const hasProfiles = totalCount > 0 || hasServerProfiles || ui.profiles.length > 0;
  empty.hidden = totalCount !== 0;
  table.closest('table').hidden = totalCount === 0;
  if (totalCount === 0) table.closest('.table-card').scrollLeft = 0;
  if (inTrash) {
    $('#profile-empty-title').textContent = t('trash.emptyTitle');
    $('#profile-empty-description').textContent = t('trash.emptyHint');
    $('#profile-clear-filters').hidden = true;
    $('#profile-empty-create').hidden = true;
  } else {
    $('#profile-empty-title').textContent = t(hasProfiles ? 'profiles.noResults' : 'profiles.empty');
    $('#profile-empty-description').textContent = t(hasProfiles ? 'profiles.filterHint' : 'profiles.emptyHint');
    $('#profile-clear-filters').hidden = !hasProfiles;
    $('#profile-empty-create').hidden = hasProfiles;
  }
  $('#profile-total').textContent = String(totalCount);
  const totalLabel = document.querySelector('#profile-pagination .profile-total');
  if (totalLabel) {
    // Keep strong#profile-total as number; wrap prefix via data-i18n or rebuild
    const strong = totalLabel.querySelector('#profile-total');
    const num = String(totalCount);
    if (strong) {
      totalLabel.replaceChildren(document.createTextNode(t('profiles.totalLabel')), strong);
      strong.textContent = num;
    } else {
      totalLabel.textContent = t('profiles.totalLabel') + num;
    }
  }
  const pageSize = $('#profile-page-size');
  if (pageSize) {
    const prev = pageSize.value;
    [...pageSize.options].forEach((opt) => {
      opt.textContent = t('profiles.perPageOpt', { n: opt.value });
    });
    pageSize.value = prev || String(profilePageSize);
  }
  $('#profile-page').value = String(profilePage);
  $('#profile-page').max = String(totalPages);
  $('#profile-pages').textContent = String(totalPages);
  $('#profile-page-size').value = String(profilePageSize);
  $('#profile-prev').disabled = profilePage <= 1;
  $('#profile-next').disabled = profilePage >= totalPages;
  const pageIds = visible.map((profile) => profile.id);
  const selectedOnPage = pageIds.filter((id) => selectedProfiles.has(id)).length;
  const selectAll = $('#select-all-profiles');
  selectAll.checked = pageIds.length > 0 && selectedOnPage === pageIds.length;
  selectAll.indeterminate = selectedOnPage > 0 && selectedOnPage < pageIds.length;
  updateProfileSelectionUi();
  // Translate any remaining Chinese chrome text that was just injected
  afterUiRender(document.getElementById('view-profiles') || document);
  if (typeof refreshIcons === 'function') refreshIcons();
  attachTableCardVirtualScroll();
  loadedViews.add('profiles');
}

function visibleProfilePageIds() {
  const filter = $('#profile-search')?.value || '';
  if (
    pagedProfilesData &&
    pagedProfilesData.query === filter &&
    pagedProfilesData.activeGroupFilter === activeGroupFilter &&
    pagedProfilesData.pageSize === profilePageSize &&
    Array.isArray(pagedProfilesData.rows)
  ) {
    return pagedProfilesData.rows.map((profile) => profile.id);
  }
  const filtered = filteredProfilesForCurrentView();
  const pageData = window.OpenBrowserProfileList?.paginate?.(filtered, profilePage, profilePageSize)
    || { items: filtered };
  return (pageData.items || []).map((profile) => profile.id);
}

let statusRevision = 0;
async function refreshStatus({ scheduled = false } = {}) {
  clearTimeout(__statusRefreshTimer);
  __statusRefreshTimer = 0;
  const revision = ++statusRevision;
  const profiles = await window.ops.profileStatus();
  if (revision !== statusRevision) return;
  engineProfiles = profiles;
  mergeEngineExitState(engineProfiles);
  if (scheduled) scheduleRenderProfiles();
  else {
    invalidateViewCache(['sync', 'profiles']);
    renderProfiles();
    if (typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls) requestProfilesPage();
  }
  if (document.querySelector('#view-proxies.view.active')) scheduleProxySearchRender();
}

// --- Render/IPC coalescing (perf) --------------------------------------------------
// Engine events arrive in bursts (a single launch emits ~8 start-progress events; a batch
// of N launches multiplies that and interleaves status events). Rendering each event
// synchronously means N×(full table rebuild) + IPC stampede → dropped frames.
// These helpers collapse a burst into at most one render per animation frame and one
// status/session fetch per ~120ms. ONLY the engine event loop uses them; synchronous
// callers (button handlers that render then read the DOM) keep the direct functions.
let __rafPending = 0;
function scheduleRenderProfiles() {
  if (__rafPending) return;
  __rafPending = requestAnimationFrame(() => {
    __rafPending = 0;
    if ($('#view-profiles').classList.contains('active')) renderProfiles();
    else invalidateViewCache('profiles');
  });
}
function resetProfileTableScroll() {
  const card = document.querySelector('#view-profiles .table-card');
  if (card) card.scrollTop = 0;
}

let __profileSearchTimer = 0;
function scheduleProfileSearchRender() {
  clearTimeout(__profileSearchTimer);
  __profileSearchTimer = setTimeout(() => {
    __profileSearchTimer = 0;
    profilePage = 1;
    resetProfileTableScroll();
    renderProfiles();
    if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage();
  }, 120);
}
let __proxySearchFrame = 0;
function scheduleProxySearchRender() {
  if (__proxySearchFrame) cancelAnimationFrame(__proxySearchFrame);
  __proxySearchFrame = requestAnimationFrame(() => {
    __proxySearchFrame = 0;
    renderProxies();
  });
}
// Leading-guard throttle: fetch at most once per window during a burst (keeps progress
// visible) instead of once per event; the trailing fetch captures the settled state.
let __statusRefreshTimer = 0;
function scheduleStatusRefresh() {
  if (__statusRefreshTimer) return;
  __statusRefreshTimer = setTimeout(() => {
    refreshStatus({ scheduled: true }).catch(() => scheduleRenderProfiles());
  }, 120);
}
let __sessionRefreshTimer = 0;
function scheduleSessionRefresh() {
  if (__refreshSessionsInFlight) { __refreshSessionsQueued = true; return; }
  if (__sessionRefreshTimer) return;
  __sessionRefreshTimer = setTimeout(() => {
    __sessionRefreshTimer = 0;
    // refreshSessions() already in-flight-dedups its IPC and renders sessions itself.
    refreshSessions();
  }, 120);
}
// -----------------------------------------------------------------------------------

async function startProfile(id) {
  invalidateViewCache(['sync', 'profiles']);
  let profile = ui.profiles.find((item) => item.id === id);
  if ((!profile || !profile.fingerprint) && !window.__uiAuditCalls && typeof window.ops?.getProfile === 'function') {
    try {
      const full = await window.ops.getProfile(id);
      if (full && full.id) {
        const idx = ui.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) ui.profiles[idx] = full;
        else ui.profiles.push(full);
        profile = full;
      }
    } catch (_) {}
  }
  if (!profile) return false;
  if (profileEngine(id).running || startingProfiles.has(id)) return true;
  startFailures.delete(id);
  const linkedProxyId = profileProxyId(profile);
  const linkedProxy = linkedProxyId ? proxyLibraryItem(linkedProxyId) : null;
  const allowFailed = Boolean(profile.allowFailedProxy || profile.proxyMeta?.allowFailedProxy || profile.ignoreBrokenProxy || profile.proxyMeta?.ignoreBrokenProxy);
  if (linkedProxy && !allowFailed) {
    const isProbeOk = linkedProxy.lastProbeOk !== undefined ? linkedProxy.lastProbeOk : linkedProxy.lastCheckOk;
    if (isProbeOk === false) {
      const probeAt = linkedProxy.lastProbeAt || linkedProxy.lastCheck;
      const elapsed = probeAt ? (Date.now() - new Date(probeAt).getTime()) : Infinity;
      if (elapsed >= 60000) {
        const name = linkedProxy.name || `${linkedProxy.host}:${linkedProxy.port}`;
        const msg = `代理「${name}」最近一次探测失败且已过重试窗口，已阻断启动以防真实 IP 泄漏。可勾选「仍要启动」强制启动。`;
        notifyStartFailure(id, tx(msg), 'proxy');
        return false;
      }
    }
  }
  const payload = {
    ...profile,
    group_name: groupNameRaw(profile) || '',
  };
  setStartingProgress(id, { phase: 'prepare', percent: 6, message: t('status.starting') });
  renderProfiles();
  try {
    const result = await window.ops.startProfile(payload);
    startFailures.delete(id);
    setStartingProgress(id, { phase: 'ready', percent: 100, message: t('status.startPhase.ready') });
    log('Browser', `${displayProfileNumber(profile)} 已启动 · ${result.browser} · CDP ${result.port || 'pending'}`);
    toast(tx(`${displayProfileNumber(profile)} 已启动`), { tone: 'success' });
    return true;
  } catch (error) {
    notifyStartFailure(id, error, error?.stage);
    return false;
  } finally {
    clearStartingProgress(id);
    await refreshAfterWindowChange();
  }
}

async function refreshAfterWindowChange() {
  // Tab enumeration can take seconds on an unrelated window; don't block the next command.
  scheduleSessionRefresh();
  try { await refreshStatus(); }
  catch (error) {
    log('Error', `环境状态刷新失败：${ipcErrorMessage(error)}`);
    scheduleRenderProfiles();
    scheduleStatusRefresh();
  }
}

async function stopProfile(id) {
  invalidateViewCache(['sync', 'profiles']);
  try { await window.ops.stopProfile(id); }
  catch (error) { log('Error', error.message); toast(tx(`停止失败：${error.message}`)); return; }
  const profile = ui.profiles.find((item) => item.id === id);
  log('Browser', `${profile?.name || id} 已停止`);
  await refreshAfterWindowChange();
}

async function checkProfileProxy(id) {
  let profile = ui.profiles.find((item) => item.id === id);
  if (!profile && !window.__uiAuditCalls && typeof window.ops?.getProfile === 'function') {
    try {
      const full = await window.ops.getProfile(id);
      if (full && full.id) {
        const idx = ui.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) ui.profiles[idx] = full;
        else ui.profiles.push(full);
        profile = full;
      }
    } catch (_) {}
  }
  if (!profile) return;
  if (checkingProfileExits.has(id)) return;
  checkingProfileExits.add(id);
  scheduleRenderProfiles();
  try {
    toast('正在通过环境 ' + displayProfileNumber(profile) + ' 的代理检测出口 IP...', { tone: 'progress' });
    const result = await window.ops.checkProfileProxy(profile);
    profile.exitIp = result.ip; profile.exitCountryCode = result.countryCode; profile.exitTimezone = result.timezone || ''; profile.exitLatitude = result.latitude; profile.exitLongitude = result.longitude; profile.exitCheckedAt = result.checkedAt;
    if (Number.isFinite(Number(result.latencyMs))) profile.exitLatencyMs = Number(result.latencyMs);
    if (result.networkType) profile.exitNetworkType = result.networkType;
    if (result.appliedFingerprint?.language) profile.language = result.appliedFingerprint.language;
    if (result.appliedFingerprint?.privacy) profile.privacy = { ...(profile.privacy || {}), ...result.appliedFingerprint.privacy };
    save();
    const number = displayProfileNumber(profile); await refreshStatus(); renderProfiles();
    const detail = formatProxyCheckResult(result);
    log('Proxy', '环境 ' + number + ' 出口检测成功 · ' + detail);
    toast('环境 ' + number + ' 出口：' + detail, { tone: 'success' });
  } catch (error) {
    log('Proxy', '环境 ' + displayProfileNumber(profile) + ' 检测失败 · ' + ipcErrorMessage(error));
    toast('代理检测失败：' + ipcErrorMessage(error), { tone: 'error' });
  } finally {
    checkingProfileExits.delete(id);
    scheduleRenderProfiles();
  }
}

function extensionIcon(name) { return name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase(); }

function createExtensionIcon(item) {
  const label = extensionIcon(item.name || 'OB');
  const icon = buildSquareMark(label, {
    color: item.builtIn || item.source === 'builtin' ? '#245cff' : '#a78bfa',
    title: item.name || tx('扩展'),
    size: UI_MARK_SIZE,
    className: 'extension-icon',
  });
  const iconUrl = String(item.iconUrl || item.icon_url || '');
  if (!/^(https:|file:|data:)/i.test(iconUrl)) return icon;
  const image = document.createElement('img');
  image.alt = '';
  image.loading = 'lazy';
  image.referrerPolicy = 'no-referrer';
  image.src = iconUrl;
  image.addEventListener('error', () => {
    icon.classList.remove('has-image');
    icon.replaceChildren();
    const num = document.createElement('span');
    num.className = 'env-badge-num';
    num.textContent = label;
    if (label.length >= 3) num.classList.add('env-badge-num-sm');
    icon.append(num);
  }, { once: true });
  icon.classList.add('has-image');
  icon.replaceChildren(image);
  return icon;
}

function renderAppCenterTabs() {
  $$('#app-center-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.appTab === appCenterTab));
  const counts = appCenterData.counts || {};
  const countsEl = $('#extension-counts');
  if (countsEl) countsEl.textContent = tx(`自带 ${counts.builtin || 0} · 推荐 ${counts.recommended || 0} · 本地 ${counts.local || counts.installed || 0}`);
}

function renderExtensions() {
  renderAppCenterTabs();
  const query = $('#extension-search').value.trim().toLowerCase();
  const grid = $('#extension-grid');
  grid.replaceChildren();

  if (appCenterTab === 'recommended') {
    const list = (appCenterData.recommended || []).filter((item) => [item.name, item.description, item.category, ...(item.tags || [])].join(' ').toLowerCase().includes(query));
    for (const app of list) {
      const card = element('article', 'extension-card recommended');
      const top = element('div', 'extension-top');
      top.append(createExtensionIcon(app));
      if (app.installed) top.append(element('span', 'status running', tx('已安装')));
      card.append(top, element('h3', '', app.name), element('p', '', app.description || 'Chrome Web Store'));
      const meta = element('div', 'extension-meta');
      meta.append(element('span', '', app.category || 'app'), element('span', '', app.installed ? `已启用环境 ${app.assigned_profiles || 0}` : '商店安装'));
      card.append(meta);
      const actions = element('div', 'card-actions');
      if (app.installed && app.extension_id) {
        const assign = element('button', 'primary', tx('批量分配'));
        assign.dataset.extensionAssign = app.extension_id;
        actions.append(assign);
      } else {
        const install = element('button', 'primary', tx('安装'));
        install.dataset.storeInstall = app.store_url || app.store_id;
        actions.append(install);
      }
      card.append(actions);
      grid.append(card);
    }
    $('#extension-empty').hidden = list.length !== 0;
    if (!list.length) $('#extension-empty').textContent = query ? tx('没有匹配的推荐应用') : tx('暂无推荐应用');
    return;
  }

  const sourceList = appCenterTab === 'builtin'
    ? (appCenterData.builtin || []).map((item) => {
      const full = extensions.find((ext) => ext.id === item.extension_id || ext.id === item.id);
      return full || {
        id: item.extension_id || item.id,
        name: item.name,
        description: item.description,
        version: item.version || '-',
        manifestVersion: item.manifest_version || 3,
        source: item.source,
        builtIn: item.source === 'builtin',
        enabledAll: item.enabled_all,
        assignedProfiles: item.assigned_profiles || 0,
        assignedProfileIds: [],
        iconUrl: item.icon_url || null,
      };
    })
    : extensions;

  const visible = sourceList.filter((item) => [item.name, item.description, item.version].join(' ').toLowerCase().includes(query));
  for (const extension of visible) {
    const card = element('article', 'extension-card');
    const top = element('div', 'extension-top');
    const toggleLabel = element('label', 'extension-toggle');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = extension.enabledAll;
    toggle.dataset.extensionToggle = extension.id;
    toggle.indeterminate = !extension.enabledAll && Number(extension.assignedProfiles) > 0;
    toggleLabel.title = extension.enabledAll ? tx('全部环境已启用') : toggle.indeterminate ? tx('部分环境已启用') : tx('全部环境已停用');
    toggle.setAttribute('aria-label', `${extension.name}: ${toggleLabel.title}`);
    toggleLabel.append(toggle, element('span', 'extension-toggle-slider'));
    top.append(createExtensionIcon(extension), toggleLabel);
    card.append(top, element('h3', '', extension.name), element('p', '', extension.description || 'Local unpacked Chrome extension'));
    const meta = element('div', 'extension-meta');
    meta.append(
      element('span', '', `v${extension.version} · MV${extension.manifestVersion} · ${extension.source || (extension.builtIn ? '内置' : '本地')}`),
      element('span', '', `已启用 ${extension.assignedProfiles}/${ui.profiles.length}`)
    );
    card.append(meta);
    const actions = element('div', 'card-actions');
    const assign = element('button', 'primary', tx('批量分配'));
    assign.dataset.extensionAssign = extension.id;
    actions.append(assign);
    if (!extension.builtIn) {
      const reload = element('button', 'outline', tx('重新加载'));
      reload.dataset.extensionReload = extension.id;
      actions.append(reload);
      const remove = element('button', 'outline', tx('移除'));
      remove.dataset.extensionRemove = extension.id;
      actions.append(remove);
    }
    card.append(actions);
    grid.append(card);
  }
  $('#extension-empty').hidden = visible.length !== 0;
  if (!visible.length) $('#extension-empty').textContent = appCenterTab === 'builtin' ? tx('暂无自带应用') : tx('尚未添加扩展');
}

async function refreshExtensions() {
  extensions = await window.ops.extensionList();
  try {
    const payload = await window.ops.appCenterList({ tab: 'all' });
    if (payload?.list && !Array.isArray(payload.list)) {
      appCenterData = {
        builtin: payload.list.builtin || [],
        recommended: payload.list.recommended || [],
        local: payload.list.local || [],
        counts: payload.counts || {},
      };
    } else {
      appCenterData = { builtin: [], recommended: [], local: extensions, counts: { builtin: 0, recommended: 0, local: extensions.length, installed: extensions.length } };
    }
  } catch (_) {
    appCenterData = {
      builtin: extensions.filter((item) => item.builtIn),
      recommended: [],
      local: extensions,
      counts: { builtin: 0, recommended: 0, local: extensions.length, installed: extensions.length },
    };
  }
  renderExtensions();
  hydrateAppCenterIcons().catch(() => {});
  loadedViews.add('extensions');
}

async function hydrateAppCenterIcons() {
  const items = [...(appCenterData.recommended || []), ...(appCenterData.local || []), ...(appCenterData.builtin || [])];
  const missingStoreIds = [...new Set(items
    .filter((item) => {
      const storeId = item.store_id || item.storeId || item.chromeId;
      const hasIcon = Boolean(item.icon_url || item.iconUrl);
      return storeId && !hasIcon;
    })
    .map((item) => item.store_id || item.storeId || item.chromeId)
    .filter(Boolean))];
  if (!missingStoreIds.length) return;

  let changed = false;
  // Prefer page/CRX metadata; fall back to dedicated icon scrape (both return data: URLs)
  const [metadata, icons] = await Promise.all([
    window.ops.appCenterMetadata?.(missingStoreIds).catch(() => ({})) || {},
    window.ops.appCenterIcons?.(missingStoreIds).catch(() => ({})) || {},
  ]);

  for (const item of items) {
    const storeId = item.store_id || item.storeId || item.chromeId;
    if (!storeId) continue;
    const meta = metadata?.[storeId];
    const iconUrl = meta?.icon_url || icons?.[storeId] || null;
    if (iconUrl && item.icon_url !== iconUrl && item.iconUrl !== iconUrl) {
      item.icon_url = iconUrl;
      item.iconUrl = iconUrl;
      changed = true;
    }
    if (meta?.description && item.description !== meta.description) {
      item.description = meta.description;
      changed = true;
    }
    if (meta?.name && !item.name) {
      item.name = meta.name;
      changed = true;
    }
  }
  if (changed) renderExtensions();
  afterUiRender(document.getElementById('view-extensions') || document);
}

function openAssign(id) {
  currentExtension = extensions.find((item) => item.id === id); if (!currentExtension) return;
  $('#assign-extension-name').textContent = tx(`${currentExtension.name} · 运行中的环境需重启后生效`);
  const list = $('#assign-profile-list'); list.replaceChildren();
  const assigned = new Set(currentExtension.assignedProfileIds || []);
  for (const profile of ui.profiles) { const label = element('label', 'assign-item'); const input = document.createElement('input'); input.type = 'checkbox'; input.value = profile.id; input.checked = assigned.has(profile.id); label.append(input, element('span', '', '环境 ' + displayProfileNumber(profile))); list.append(label); }
  $('#assign-dialog').showModal();
}

async function applyAssignment(enabled) {
  const ids = $$('#assign-profile-list input:checked').map((input) => input.value); if (!ids.length) return toast(tx('请先选择环境'));
  const result = await window.ops.assignExtension(currentExtension.id, ids, enabled); $('#assign-dialog').close(); invalidateViewCache(['extensions', 'profiles', 'sync']); await refreshExtensions(); await refreshStatus();
  log('Extension', `${currentExtension.name} ${enabled ? '添加到' : '移出'} ${ids.length} 个环境`);
  toast(result.restartRequired?.length ? `已保存；${result.restartRequired.length} 个运行环境需重启` : '批量分配已生效');
}

function orderedSelectedSessionIds() {
  const ids = [...selectedSessions];
  if (!preferredMasterId || !selectedSessions.has(preferredMasterId)) preferredMasterId = ids[0] || null;
  return preferredMasterId ? [preferredMasterId, ...ids.filter((id) => id !== preferredMasterId)] : ids;
}

function syncGroupKey(item) {
  return item.profile?.tag ? `tag:${item.profile.tag}` : 'ungrouped';
}

function visibleSessions() {
  const key = $('#sync-group').value || 'all';
  return key === 'all' ? sessions : sessions.filter((item) => syncGroupKey(item) === key);
}

function populateSyncGroups() {
  const select = $('#sync-group');
  const current = select.value;
  const groups = [...new Set(sessions.map(syncGroupKey))].sort();
  const choices = [['all', t('groups.allGroups')], ...groups.map((key) =>
    [key, key === 'ungrouped' ? t('groups.ungrouped') : key.slice(4)])];
  if (select.options.length === choices.length && choices.every(([key, label], i) =>
    select.options[i].value === key && select.options[i].textContent === label)) return;
  select.replaceChildren(...choices.map(([key, label]) => new Option(label, key)));
  select.value = groups.includes(current) ? current : 'all';
}

let sessionRenderPending = false;
const sessionRows = new Map();
function buildSessionRow(id) {
  const row = document.createElement('tr');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.dataset.sessionSelect = id;
  const select = document.createElement('td');
  select.append(checkbox);
  const number = document.createElement('td');
  const name = document.createElement('td');
  const browser = document.createElement('td');
  const count = document.createElement('td');
  const status = document.createElement('td');
  const role = element('span', 'sync-role');
  status.append(role);
  const actionCell = document.createElement('td');
  const actions = element('div', 'sync-actions');
  const master = element('button', 'sync-show');
  master.dataset.masterSelect = id;
  const show = element('button', 'sync-show');
  show.dataset.showWindow = id;
  actions.append(master, show);
  actionCell.append(actions);
  row.append(select, number, name, browser, count, status, actionCell);
  return { row, checkbox, number, name, browser, count, role, master, show };
}

function renderSessions() {
  if (!$('#view-sync').classList.contains('active')) { sessionRenderPending = true; return; }
  sessionRenderPending = false;
  populateSyncGroups();
  const visible = visibleSessions();
  const table = $('#session-table');
  const remaining = new Set(sessionRows.keys());
  const light = isCurrentThemeLight();
  const locale = document.documentElement.lang;
  let next = table.firstElementChild;
  for (const value of visible) {
    const id = value.id;
    const profile = value.profile || { id };
    const number = displayProfileNumber(profile);
    const title = profile.title && String(profile.title) !== number ? profile.title : t('profiles.envName', { n: number });
    const cells = sessionRows.get(id) || buildSessionRow(id);
    sessionRows.set(id, cells);
    remaining.delete(id);
    // Selection changes don't invalidate SVGs. Theme, locale and kernel changes do.
    const identity = JSON.stringify([number, title, profile.browser, profile.kernelVersion, installedKernelVersion, light, locale]);
    if (cells.identity !== identity) {
      cells.identity = identity;
      cells.number.replaceChildren(buildEnvBadge(profile, UI_MARK_SIZE));
      cells.name.replaceChildren(element('strong', '', title));
      cells.browser.replaceChildren(buildEnvBrowserCell(profile));
      cells.show.textContent = t('action.preview');
      cells.checkbox.setAttribute('aria-label', title);
    }
    const count = String(value.tabCount ?? value.tabs.length);
    if (cells.count.textContent !== count) cells.count.textContent = count;
    if (cells.row !== next) table.insertBefore(cells.row, next);
    next = cells.row.nextElementSibling;
  }
  for (const id of remaining) {
    sessionRows.get(id).row.remove();
    sessionRows.delete(id);
  }
  $('#session-empty').style.display = visible.length ? 'none' : 'block';
  renderSessionSelection();
}

function renderSessionSelection() {
  if (!$('#view-sync').classList.contains('active')) { sessionRenderPending = true; return; }
  const master = syncState.active ? syncState.master : preferredMasterId;
  const masterLabel = t('tag.master');
  const memberLabel = t('tag.workgroup');
  const unselectedLabel = tx('未选择');
  const setMasterLabel = tx('设为主控');
  let checked = 0;
  for (const [id, cells] of sessionRows) {
    const selected = selectedSessions.has(id);
    const isMaster = selected && master === id;
    if (selected) checked++;
    const role = isMaster ? masterLabel : selected ? memberLabel : unselectedLabel;
    const action = isMaster ? masterLabel : setMasterLabel;
    cells.row.classList.toggle('selected-row', selected);
    cells.row.classList.toggle('master-row', isMaster);
    if (cells.checkbox.checked !== selected) cells.checkbox.checked = selected;
    if (cells.checkbox.disabled !== syncState.active) cells.checkbox.disabled = syncState.active;
    if (cells.role.textContent !== role) cells.role.textContent = role;
    if (cells.master.textContent !== action) cells.master.textContent = action;
    if (cells.master.disabled !== (syncState.active || !selected)) cells.master.disabled = syncState.active || !selected;
  }
  const label = t('profiles.selected', { n: selectedSessions.size });
  $('#selected-count').textContent = label;
  $('#sync-selected').textContent = label;
  const allBox = $('#select-all-sessions');
  allBox.checked = checked > 0 && checked === sessionRows.size;
  allBox.indeterminate = checked > 0 && !allBox.checked;
  renderSyncState();
  renderTabInventory();
}

function renderSyncState() {
  $('#start-sync').hidden = syncState.active;
  $('#stop-sync').hidden = !syncState.active;
  $('#restart-sync').disabled = selectedSessions.size < 2;
  $('#select-all-sessions').disabled = syncState.active; $('#sync-group').disabled = syncState.active;
  const health = $('#sync-health');
  if (!health) return;
  if (!syncState.active) { health.className = 'sync-health idle'; health.textContent = t('sync.idle'); }
  else if (syncHealth.recovering) { health.className = 'sync-health warning'; health.textContent = t('sync.recovering'); }
  else if (syncHealth.queueDepth > 24 || syncHealth.lastLatencyMs > 800) { health.className = 'sync-health warning'; health.textContent = tx(`同步繁忙 · 队列 ${syncHealth.queueDepth}`); }
  else { health.className = 'sync-health healthy'; health.textContent = tx(`同步正常 · ${syncHealth.lastLatencyMs || 0}ms`); }
}

function pushSyncSelection() {
  if (syncState.active) return;
  const ids = orderedSelectedSessionIds();
  const previous = syncState.selected || [];
  if (ids.length === previous.length && ids.every((id, i) => id === previous[i])) return;
  syncState.selected = ids;
  const restoreSelection = (selected) => {
    if (syncState.selected !== ids || syncState.active) return;
    syncState.selected = selected;
    selectedSessions = new Set(selected);
    preferredMasterId = selected[0] || null;
    renderSessionSelection();
  };
  window.ops.setSyncSelection(ids).then((snapshot) => {
    // The host refuses edits while a sync start is pending. Only reconcile the
    // latest edit; an older reply must never undo a subsequent click.
    const accepted = snapshot?.selected;
    if (Array.isArray(accepted) && (accepted.length !== ids.length || accepted.some((id, i) => id !== ids[i]))) {
      restoreSelection(accepted);
    }
  }).catch((error) => {
    restoreSelection(previous);
    log('Error', error.message);
  });
}

function renderTabInventory() {
  if (!$('#console-tabs').classList.contains('active') || !$('#view-sync').classList.contains('active')) return;
  const fragment = document.createDocumentFragment();
  for (const value of sessions) {
    if (!selectedSessions.has(value.id)) continue;
    const group = element('div', 'tab-group');
    const name = t('profiles.envName', { n: displayProfileNumber(value.profile || { id: value.id }) });
    group.append(element('strong', '', `${name} · ${value.tabCount ?? value.tabs.length} ${t('common.tabs')}`));
    for (const tab of value.tabs.slice(0, 6)) group.append(element('span', '', `${tab.title || 'Untitled'} — ${tab.url}`));
    fragment.append(group);
  }
  $('#tab-inventory').replaceChildren(fragment);
}

let __refreshSessionsInFlight = null;
let __refreshSessionsQueued = false;
function refreshSessions() {
  clearTimeout(__sessionRefreshTimer);
  __sessionRefreshTimer = 0;
  if (__refreshSessionsInFlight) {
    __refreshSessionsQueued = true;
    return __refreshSessionsInFlight;
  }
  __refreshSessionsInFlight = drainSessionRefreshes();
  return __refreshSessionsInFlight;
}

async function drainSessionRefreshes() {
  try {
    do {
      __refreshSessionsQueued = false;
      let next;
      try { next = await window.ops.syncSessions(); }
      catch (error) { log('CDP', error.message); continue; }
      // Don't prune a newly selected window using a snapshot taken before it opened.
      if (__refreshSessionsQueued) continue;
      sessions = next;
      const live = new Set(sessions.map((item) => item.id));
      if (syncState.active) selectedSessions = new Set(syncState.selected || []);
      else if (!sessionsInitialized && !selectedSessions.size) selectedSessions = live;
      else selectedSessions = new Set([...selectedSessions].filter((id) => live.has(id)));
      sessionsInitialized = true;
      if (!selectedSessions.has(preferredMasterId)) preferredMasterId = orderedSelectedSessionIds()[0] || null;
      pushSyncSelection();
      renderSessions();
      loadedViews.add('sync');
    } while (__refreshSessionsQueued);
  } catch (error) { log('CDP', error.message); }
  finally { __refreshSessionsInFlight = null; }
}
function selectedSessionIds(minimum = 1) { const ids = orderedSelectedSessionIds(); if (ids.length < minimum) throw new Error(`请至少选择 ${minimum} 个运行环境`); return ids; }
function specifiedTextItems(value) {
  return String(value || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

function distributeSpecifiedTexts(items, count, mode = 'sequence', cursor = 0, random = Math.random) {
  const values = Array.isArray(items) ? items.map((item) => String(item)).filter((item) => item.length > 0) : [];
  const amount = Math.max(0, Number.parseInt(count, 10) || 0);
  if (!values.length || !amount) return { texts: [], nextCursor: Math.max(0, Number.parseInt(cursor, 10) || 0) };
  if (mode === 'random') {
    return {
      texts: Array.from({ length: amount }, () => values[Math.min(values.length - 1, Math.max(0, Math.floor(Number(random()) * values.length)))]),
      nextCursor: Math.max(0, Number.parseInt(cursor, 10) || 0)
    };
  }
  const start = ((Number.parseInt(cursor, 10) || 0) % values.length + values.length) % values.length;
  return { texts: Array.from({ length: amount }, (_unused, index) => values[(start + index) % values.length]), nextCursor: (start + amount) % values.length };
}

function saveSpecifiedTextGroups() {
  try {
    localStorage.setItem(SPECIFIED_TEXT_GROUPS_KEY, JSON.stringify(specifiedTextGroups.map(({ id, mode, text, cursor }) => ({ id, mode, text, cursor }))));
  } catch (_) {}
}

function renderSpecifiedTextGroups() {
  const target = $('#specified-text-groups'); if (!target) return;
  target.replaceChildren();
  specifiedTextGroups.forEach((group, index) => {
    const card = element('article', 'specified-text-group'); card.dataset.specifiedGroup = group.id;
    const head = element('div', 'specified-text-group-head');
    head.append(element('strong', '', '\u6587\u672c\u7ec4' + (index + 1)));
    const remove = element('button', 'specified-text-remove', '\u5220\u9664'); remove.type = 'button'; remove.dataset.specifiedRemove = group.id; remove.hidden = specifiedTextGroups.length <= 1; head.append(remove);
    const modes = element('div', 'specified-text-modes');
    for (const [value, labelText] of [['sequence', '\u987a\u5e8f\u8f93\u5165'], ['random', '\u968f\u673a\u8f93\u5165']]) {
      const label = document.createElement('label'); const input = document.createElement('input');
      input.type = 'radio'; input.name = 'specified-mode-' + group.id; input.value = value; input.checked = group.mode === value; input.dataset.specifiedMode = group.id;
      label.append(input, document.createTextNode(labelText)); modes.append(label);
    }
    const textarea = document.createElement('textarea'); textarea.value = group.text; textarea.dataset.specifiedText = group.id; textarea.placeholder = '\u6bcf\u884c\u4e00\u6761\u6587\u672c\uff0c\u8f93\u5165\u65f6\u6309\u73af\u5883\u5206\u914d';
    const foot = element('div', 'specified-text-group-foot');
    const count = element('span', 'specified-text-count', specifiedTextItems(group.text).length + ' \u6761\u6587\u672c'); count.dataset.specifiedCount = group.id;
    const send = element('button', 'specified-text-send', '\u8f93\u5165 (Shift+F1)'); send.type = 'button'; send.dataset.specifiedSend = group.id;
    foot.append(count, send); card.append(head, modes, textarea, foot); target.append(card);
  });
}

function specifiedTextSessionIds() {
  return selectedSessionIds().sort((left, right) => {
    const leftSession = sessions.find((item) => item.id === left);
    const rightSession = sessions.find((item) => item.id === right);
    const leftNumber = String(displayProfileNumber(leftSession?.profile || { id: left }));
    const rightNumber = String(displayProfileNumber(rightSession?.profile || { id: right }));
    return leftNumber.localeCompare(rightNumber, 'zh-CN', { numeric: true, sensitivity: 'base' }) || String(left).localeCompare(String(right));
  });
}

function specifiedTextFailureLabel(id) {
  const session = sessions.find((item) => item.id === id);
  return displayProfileNumber(session?.profile || { id });
}

async function sendSpecifiedTextGroup(id) {
  const group = specifiedTextGroups.find((item) => item.id === id); if (!group) return;
  let ids;
  try { ids = specifiedTextSessionIds(); } catch (error) { return toast(error.message); }
  const items = specifiedTextItems(group.text); if (!items.length) return toast('\u8bf7\u5148\u5728\u6587\u672c\u7ec4\u4e2d\u6bcf\u884c\u586b\u5199\u4e00\u6761\u6587\u672c');
  const assignment = distributeSpecifiedTexts(items, ids.length, group.mode, group.cursor);
  const [delayMin, delayMax] = textDelayRange();
  const button = document.querySelector('[data-specified-send="' + id + '"]'); if (button) button.disabled = true;
  try {
    const label = group.mode === 'random' ? '\u968f\u673a\u6307\u5b9a\u6587\u672c' : '\u987a\u5e8f\u6307\u5b9a\u6587\u672c';
    const result = await window.ops.batchTextAction(ids, assignment.texts, delayMin, delayMax);
    log('Sync', label + ' \u00b7 ' + JSON.stringify(result));
    if (!result?.success) {
      const failed = (result?.failures || []).map((item) => specifiedTextFailureLabel(item.id));
      const suffix = failed.length ? '\uff1b\u8bf7\u5148\u5728\u73af\u5883 ' + failed.join('\u3001') + ' \u4e2d\u70b9\u51fb\u4f60\u8981\u8f93\u5165\u7684\u4f4d\u7f6e' : '';
      return toast('\u6307\u5b9a\u6587\u672c\u4ec5\u5199\u5165 ' + (result?.profiles?.length || 0) + '/' + ids.length + ' \u4e2a\u73af\u5883' + suffix);
    }
    if (group.mode === 'sequence') { group.cursor = assignment.nextCursor; saveSpecifiedTextGroups(); }
    toast(label + '\u5b8c\u6210\uff1a' + result.profiles.length + '/' + ids.length + ' \u4e2a\u73af\u5883\u5df2\u5b9e\u9645\u5199\u5165');
  } catch (error) { log('Error', error.message); toast(error.message); }
  finally { if (button) button.disabled = false; }
}
function normalizeUrl(value) { const raw = String(value || '').trim(); if (!raw) return 'about:blank'; if (/^(https?:\/\/|about:)/i.test(raw)) return raw; return `https://${raw}`; }

function normalizedProxyType(value) {
  return normalizeProxyProtocolForUi(value);
}
function normalizeProxy(value, selectedType = 'socks5') {
  const parsed = parseProxyInputForUi(value, selectedType);
  return parsed ? parsed.raw : 'Direct';
}
function proxyLines(textareaId, typeId) { return $(textareaId).value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).map((item) => normalizeProxy(item, $(typeId).value)); }
async function verifyProxyAssignments(profiles, proxies) {
  if (profiles.length !== proxies.length) throw new Error('\u4ee3\u7406\u6570\u91cf\u5fc5\u987b\u4e0e\u73af\u5883\u6570\u91cf\u4e00\u81f4\uff0c\u786e\u4fdd\u6bcf\u4e2a\u73af\u5883\u7ed1\u5b9a\u81ea\u5df1\u7684\u4ee3\u7406');
  const results = [];
  for (let index = 0; index < profiles.length; index += 1) {
    const profile = profiles[index]; toast('\u6b63\u5728\u68c0\u6d4b\u4ee3\u7406 ' + (index + 1) + '/' + profiles.length + '\uff08\u73af\u5883 ' + displayProfileNumber(profile) + '\uff09...');
    try { results.push(await window.ops.testProfileProxy({ ...profile, proxy: proxies[index] })); }
    catch (error) { throw new Error('\u73af\u5883 ' + displayProfileNumber(profile) + ' \u4ee3\u7406\u4e0d\u53ef\u7528\uff1a' + error.message); }
  }
  return results;
}
function installProxyTypeControl(textareaId, selectId) {
  const textarea = $(textareaId); if (!textarea || $(selectId)) return;
  const label = document.createElement('label'); label.className = 'proxy-type-field'; label.dataset.proxyFor = textarea.id; label.textContent = '\u4ee3\u7406\u7c7b\u578b\uff08\u672a\u586b\u5199\u524d\u7f00\u65f6\u4f7f\u7528\uff09';
  const select = document.createElement('select'); select.id = selectId;
  for (const [value, text] of [['socks5', 'SOCKS5'], ['http', 'HTTP'], ['https', 'HTTPS']]) { const option = document.createElement('option'); option.value = value; option.textContent = text; select.append(option); }
  label.append(select);
  const note = element('p', 'store-note', '\u53ef\u76f4\u63a5\u8f93\u5165 IP:\u7aef\u53e3:\u7528\u6237\u540d:\u5bc6\u7801\uff1b\u68c0\u6d4b\u6210\u529f\u540e\u624d\u4f1a\u5199\u5165\u73af\u5883\u3002'); note.dataset.proxyFor = textarea.id;
  const field = textarea.closest('label') || textarea; field.before(label, note);
}
installProxyTypeControl('#batch-add-proxies', 'batch-add-proxy-type');
installProxyTypeControl('#batch-proxy-list', 'batch-update-proxy-type');
function installBatchUpdateNetworkMode() {
  const form = $('#batch-update-form');
  const hidden = $('#batch-update-network-mode');
  const fields = $('#batch-update-proxy-fields');
  const textarea = $('#batch-proxy-list');
  const submit = $('#batch-update-submit') || form?.querySelector('button.primary[value="default"]');
  if (!form || !hidden) return;
  const sync = () => {
    const selected = document.querySelector('input[name="batch-update-network"]:checked')?.value
      || (hidden.value === 'direct' ? 'direct' : 'proxy');
    const direct = selected === 'direct';
    hidden.value = direct ? 'direct' : 'proxy';
    if (fields) fields.hidden = direct;
    if (textarea) textarea.disabled = direct;
    form.querySelectorAll('[data-proxy-for="batch-proxy-list"]').forEach((item) => { item.hidden = direct; });
    if (submit) submit.textContent = direct ? tx('应用本地直连') : tx('检测并应用代理');
  };
  form.querySelectorAll('input[name="batch-update-network"]').forEach((input) => {
    input.addEventListener('change', sync);
  });
  // keep legacy select support if something still injects it
  const legacy = document.getElementById('batch-update-network-mode-select');
  if (legacy) legacy.addEventListener('change', () => { hidden.value = legacy.value; sync(); });
  sync();
}
installBatchUpdateNetworkMode();

function installCreateNetworkMode() {
  const fields = $('#create-proxy-fields');
  const input = $('#create-proxy-input');
  const sync = () => {
    const mode = document.querySelector('input[name="create-network"]:checked')?.value || 'direct';
    const direct = mode === 'direct';
    if (fields) fields.hidden = direct;
    if (input) {
      input.required = !direct;
      if (direct) input.value = '';
    }
  };
  document.querySelectorAll('input[name="create-network"]').forEach((el) => el.addEventListener('change', sync));
  sync();
}
installCreateNetworkMode();

$('#create-proxy-library')?.addEventListener('change', (event) => {
  const id = String(event.target.value || '').trim();
  if (id) applyProxyLibrarySelection('create', id);
});
$('#editor-proxy-library')?.addEventListener('change', (event) => {
  const id = String(event.target.value || '').trim();
  if (id) applyProxyLibrarySelection('editor', id);
  else {
    const status = $('#editor-proxy-library-status');
    if (status) status.textContent = '未关联代理库节点';
  }
});
$('#batch-add-proxy-library')?.addEventListener('change', (event) => {
  const id = String(event.target.value || '').trim();
  const item = proxyLibraryItem(id);
  const textarea = $('#batch-add-proxies');
  if (item && textarea) textarea.value = parseProxyInputForUi(item, item.protocol || 'socks5')?.raw || item.raw || `${item.host}:${item.port}`;
});

function installBatchAddNetworkMode() {
  const fields = $('#batch-add-proxy-fields');
  const sync = () => {
    const mode = document.querySelector('input[name="batch-add-network"]:checked')?.value || 'direct';
    if (fields) fields.hidden = mode === 'direct';
  };
  document.querySelectorAll('input[name="batch-add-network"]').forEach((el) => el.addEventListener('change', sync));
  sync();
}
installBatchAddNetworkMode();
renderSpecifiedTextGroups();

async function runSyncAction(label, action, { refresh = true } = {}) {
  try {
    const result = await action();
    if (result?.superseded) return null;
    log('Sync', label + ' · ' + JSON.stringify(result));
    if (result?.success === false) {
      const failures = Array.isArray(result.failures) ? result.failures : [];
      const failed = failures.map((item) => specifiedTextFailureLabel(item.id)).join('、');
      toast(label + '仅完成 ' + (result.profiles?.length || 0) + ' 个环境' + (failed ? '；失败环境：' + failed : ''));
    } else toast(label + '完成');
    if (refresh) await refreshSessions();
    return result;
  }
  catch (error) { log('Error', error.message); toast(error.message); return null; }
}

function buildLogRow(item) {
  const row = element('div', 'log-row');
  row.append(element('span', '', item.time), element('span', '', item.module), element('span', '', item.message));
  return row;
}

function renderLogs() {
  const target = $('#log-list');
  if (ui.logs.length) target.replaceChildren(...ui.logs.map(buildLogRow));
  else target.replaceChildren(element('div', 'log-empty', tx('暂无操作记录')));
  logsDirty = false;
}

function themePopoverViewport() {
  // Prefer visualViewport so page zoom / pinch / OS scale stay correct.
  const vv = window.visualViewport;
  if (vv && Number.isFinite(vv.width) && vv.width > 0) {
    return {
      left: vv.offsetLeft || 0,
      top: vv.offsetTop || 0,
      width: vv.width,
      height: vv.height,
    };
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/** Header uses backdrop-filter which makes position:fixed relative to header in Chromium.
 *  Portal the menu to <body> so fixed coords match getBoundingClientRect (viewport). */
function ensureThemePopoverPortaled() {
  const popover = $('#theme-popover');
  if (!popover) return null;
  if (popover.parentElement !== document.body) {
    document.body.appendChild(popover);
  }
  return popover;
}

function positionThemePopover() {
  const trigger = $('#theme-trigger');
  const popover = ensureThemePopoverPortaled() || $('#theme-popover');
  if (!trigger || !popover || popover.hidden) return;

  const rect = trigger.getBoundingClientRect();
  const vp = themePopoverViewport();
  const pad = 10;
  // Leave room for macOS traffic lights (left) and Windows caption buttons (right).
  const safeRight = 10;
  const gap = 8;
  const maxW = Math.max(200, Math.min(vp.width - pad - safeRight, vp.width - pad * 2));
  // Native / English labels need more width than the old 300px fixed box.
  const preferred = Math.min(360, Math.max(280, maxW));
  const width = Math.min(preferred, maxW);

  popover.style.position = 'fixed';
  popover.style.zIndex = '2147483000';
  popover.style.boxSizing = 'border-box';
  popover.style.width = `${Math.round(width)}px`;
  popover.style.maxWidth = `${Math.round(maxW)}px`;
  popover.style.minWidth = `${Math.min(240, maxW)}px`;
  popover.style.right = 'auto';
  popover.style.bottom = 'auto';
  popover.style.margin = '0';
  popover.style.overflowX = 'hidden';
  popover.style.overflowY = 'auto';

  // Measure after width is applied so height reflects wrapped content.
  const measuredW = Math.min(Math.max(popover.offsetWidth || width, width * 0.9), maxW);
  const measuredH = popover.offsetHeight || 280;
  const maxH = Math.max(160, vp.height - pad * 2);
  popover.style.maxHeight = `${Math.round(maxH)}px`;

  // Prefer align to trigger right edge (menu hangs left under the Theme button).
  let left = rect.right - measuredW;
  // Clamp fully inside the visual viewport.
  const maxLeft = vp.left + vp.width - measuredW - pad;
  const minLeft = vp.left + pad;
  left = Math.min(Math.max(left, minLeft), maxLeft);

  let top = rect.bottom + gap;
  const spaceBelow = (vp.top + vp.height - pad) - top;
  const spaceAbove = rect.top - gap - (vp.top + pad);
  const useH = Math.min(measuredH, maxH);
  if (useH > spaceBelow && spaceAbove > spaceBelow) {
    top = Math.max(vp.top + pad, rect.top - useH - gap);
  } else {
    top = Math.min(top, vp.top + vp.height - useH - pad);
    top = Math.max(vp.top + pad, top);
  }

  // Final hard clamp (guards float rounding + titlebar overlays).
  if (left + measuredW > vp.left + vp.width - 4) {
    left = Math.max(minLeft, vp.left + vp.width - measuredW - 4);
  }
  if (top + useH > vp.top + vp.height - 4) {
    top = Math.max(vp.top + pad, vp.top + vp.height - useH - 4);
  }

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

function setThemePopoverOpen(open) {
  const trigger = $('#theme-trigger');
  const popover = ensureThemePopoverPortaled() || $('#theme-popover');
  if (!popover || !trigger) return;
  popover.hidden = !open;
  trigger.setAttribute('aria-expanded', String(open));
  if (open) {
    // next frames: portal + paint, then measure (appearance row may show for native theme)
    requestAnimationFrame(() => {
      positionThemePopover();
      requestAnimationFrame(() => {
        positionThemePopover();
        // appearance panel toggle can change height after theme click
        setTimeout(positionThemePopover, 0);
      });
    });
  }
}

$('#theme-trigger').addEventListener('click', (event) => {
  event.stopPropagation();
  setThemePopoverOpen($('#theme-popover')?.hidden !== false);
});
window.addEventListener('resize', () => positionThemePopover());
window.addEventListener('scroll', () => positionThemePopover(), true);
try {
  window.visualViewport?.addEventListener('resize', () => positionThemePopover());
  window.visualViewport?.addEventListener('scroll', () => positionThemePopover());
} catch (_) {}

document.addEventListener('click', async (event) => {
  const cancelButton = event.target.closest('dialog button[value="cancel"]');
  if (cancelButton) {
    const dialog = cancelButton.closest('dialog');
    if (dialog?.open) {
      event.preventDefault();
      dialog.close('cancel');
      return;
    }
  }
  const selectOption = event.target.closest('.themed-select-option');
  if (selectOption && openSelectMenu) {
    const { select } = openSelectMenu;
    select.selectedIndex = Number(selectOption.dataset.optionIndex);
    select.dispatchEvent(new Event('change', { bubbles: true }));
    syncThemedSelect(select);
    closeSelectMenu({ restoreFocus: true });
    return;
  }
  if (!event.target.closest('.themed-select-menu, .themed-select')) closeSelectMenu();
  const colorModeBtn = event.target.closest('[data-color-mode]');
  if (colorModeBtn && colorModeBtn.closest('#theme-appearance')) {
    event.stopPropagation();
    applyColorMode(colorModeBtn.dataset.colorMode);
    return;
  }
  const themeOption = event.target.closest('[data-ui-theme-option]');
  if (themeOption) {
    applyUiTheme(themeOption.dataset.uiThemeOption);
    // Keep popover open so user can switch light/dark for 系统原生
    if (themeOption.dataset.uiThemeOption !== 'element-admin') setThemePopoverOpen(false);
  } else if (!event.target.closest('#theme-picker') && !event.target.closest('#theme-popover')) {
    setThemePopoverOpen(false);
  }
  const nav = event.target.closest('[data-view]'); if (nav) switchView(nav.dataset.view, nav.dataset.rpaTab);
  const action = event.target.closest('[data-action]');
  if (action?.dataset.action === 'start') startProfile(action.dataset.id);
  if (action?.dataset.action === 'stop') stopProfile(action.dataset.id);
  if (action?.dataset.action === 'edit') openProfileEditor(action.dataset.id);
  if (action?.dataset.action === 'clone') cloneProfile(action.dataset.id);
  if (action?.dataset.action === 'restore') restoreProfile(action.dataset.id);
  if (action?.dataset.action === 'purge') purgeProfile(action.dataset.id);
  if (action?.dataset.action === 'select-sync') {
    if (!syncState.active) {
      selectedSessions.add(action.dataset.id);
      pushSyncSelection();
      sessionRenderPending = true;
      if (!sessions.some((item) => item.id === action.dataset.id)) {
        invalidateViewCache('sync');
        if (__refreshSessionsInFlight) __refreshSessionsQueued = true;
      }
    }
    switchView('sync');
  }
  if (action?.dataset.action === 'cookie-robot') openCookieRobotModal(action.dataset.id);

  const assign = event.target.closest('[data-extension-assign]'); if (assign) openAssign(assign.dataset.extensionAssign);
  const reload = event.target.closest('[data-extension-reload]'); if (reload) { try { const updated = await window.ops.reloadExtension(reload.dataset.extensionReload); toast(tx('扩展已重新加载：') + (updated?.name || '') + ' v' + (updated?.version || '')); invalidateViewCache('extensions'); await refreshExtensions(); } catch (error) { toast(tx('重新加载失败：') + error.message); } }
  const remove = event.target.closest('[data-extension-remove]'); if (remove) { try { await window.ops.removeExtension(remove.dataset.extensionRemove); invalidateViewCache(['extensions', 'profiles', 'sync']); await refreshExtensions(); } catch (error) { toast(error.message); } }
  const windowButton = event.target.closest('[data-window]');
  if (windowButton) {
    const action = windowButton.dataset.window;
    const buttons = $$('[data-window]');
    const previous = buttons.find((button) => button.classList.contains('active')) || null;
    buttons.forEach((button) => { button.disabled = true; });
    const result = await runSyncAction('窗口操作', () => window.ops.windowAction(selectedSessionIds(), action), { refresh: false });
    buttons.forEach((button) => { button.disabled = false; });
    buttons.forEach((button) => button.classList.toggle('active', result?.success ? button === windowButton : button === previous));
  }
  const masterSelect = event.target.closest('[data-master-select]');
  if (masterSelect && !syncState.active && selectedSessions.has(masterSelect.dataset.masterSelect)) {
    preferredMasterId = masterSelect.dataset.masterSelect;
    pushSyncSelection();
    renderSessionSelection();
  }
  const showWindow = event.target.closest('[data-show-window]'); if (showWindow) runSyncAction('\u663e\u793a\u7a97\u53e3', () => window.ops.windowAction([showWindow.dataset.showWindow], 'preview'), { refresh: false });
  const proxyCheck = event.target.closest('[data-proxy-check]'); if (proxyCheck) checkProfileProxy(proxyCheck.dataset.proxyCheck);
  const consoleButton = event.target.closest('[data-console]');
  if (consoleButton) {
    $$('.console-tabs button').forEach((button) => button.classList.toggle('active', button === consoleButton));
    $$('.console-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `console-${consoleButton.dataset.console}`));
    if (consoleButton.dataset.console === 'tabs') renderTabInventory();
  }
});

document.addEventListener('focusin', (event) => {
  if (!openSelectMenu || openSelectMenu.settling) return;
  if (openSelectMenu.menu.contains(event.target) || openSelectMenu.button.contains(event.target)) return;
  closeSelectMenu();
});

let shellLayoutFrame = 0;
let shellLayoutSignature = '';
let shellLayoutObserver = null;
function reconcileShellLayout() {
  shellLayoutFrame = 0;
  const content = document.querySelector('.content');
  const main = content?.querySelector(':scope > main');
  if (!content || !main) return;
  const contentRect = content.getBoundingClientRect();
  const mainRect = main.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportWidth = Math.max(0, Math.round(viewport?.width || document.documentElement.clientWidth || window.innerWidth || 0));
  const viewportHeight = Math.max(0, Math.round(viewport?.height || document.documentElement.clientHeight || window.innerHeight || 0));
  const signature = [viewportWidth, viewportHeight, Math.round(contentRect.width), Math.round(mainRect.width)].join(':');
  if (signature !== shellLayoutSignature) {
    shellLayoutSignature = signature;
    document.documentElement.style.setProperty('--openbrowser-viewport-width', `${viewportWidth}px`);
    document.documentElement.style.setProperty('--openbrowser-viewport-height', `${viewportHeight}px`);
    document.documentElement.style.setProperty('--openbrowser-content-width', `${Math.max(0, Math.round(contentRect.width))}px`);
    // Theme styles occasionally leave a historical max-width on a view. Keep
    // the live workspace tied to the actual grid track after native resizing.
    content.style.maxInlineSize = 'none';
    main.style.inlineSize = '100%';
    main.style.maxInlineSize = 'none';
    for (const view of main.querySelectorAll(':scope > .view')) {
      view.style.inlineSize = '100%';
      view.style.maxInlineSize = 'none';
    }
  }
  if (openSelectMenu) positionSelectMenu(openSelectMenu.menu, openSelectMenu.button);
  positionThemePopover();
}

function scheduleShellLayoutReconcile() {
  if (shellLayoutFrame) return;
  shellLayoutFrame = requestAnimationFrame(reconcileShellLayout);
}

window.addEventListener('resize', scheduleShellLayoutReconcile);
window.visualViewport?.addEventListener('resize', scheduleShellLayoutReconcile);
if (typeof ResizeObserver === 'function') {
  shellLayoutObserver = new ResizeObserver(scheduleShellLayoutReconcile);
  const content = document.querySelector('.content');
  const main = content?.querySelector(':scope > main');
  if (content) shellLayoutObserver.observe(content);
  if (main) shellLayoutObserver.observe(main);
}
scheduleShellLayoutReconcile();
// Close dropdown on outer scroll — but NOT when scrolling the menu itself
// (long lists need overflow scroll; previous capture-scroll closed them instantly)
window.addEventListener('scroll', (event) => {
  if (!openSelectMenu || openSelectMenu.settling) return;
  const target = event.target;
  if (target === openSelectMenu.menu || openSelectMenu.menu.contains(target)) return;
  // Also ignore scrolls bubbling from within the open menu (some browsers)
  if (typeof target?.closest === 'function' && target.closest('.themed-select-menu')) return;
  if (target instanceof Element && (target.contains(openSelectMenu.button) || openSelectMenu.button.closest('dialog') === target)) {
    positionSelectMenu(openSelectMenu.menu, openSelectMenu.button);
    return;
  }
  closeSelectMenu();
}, true);
document.addEventListener('keydown', (event) => {
  if (!openSelectMenu) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeSelectMenu({ restoreFocus: true });
    return;
  }
  const option = event.target.closest?.('.themed-select-option');
  if (!option || !openSelectMenu.menu.contains(option)) return;
  const options = [...openSelectMenu.menu.querySelectorAll('.themed-select-option:not(:disabled)')];
  if (!options.length) return;
  const current = Math.max(0, options.indexOf(option));
  let next = current;
  if (event.key === 'ArrowDown') next = (current + 1) % options.length;
  else if (event.key === 'ArrowUp') next = (current - 1 + options.length) % options.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = options.length - 1;
  else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    option.click();
    return;
  } else if (event.key === 'Tab') {
    closeSelectMenu();
    return;
  } else return;
  event.preventDefault();
  options[next].focus({ preventScroll: true });
  options[next].scrollIntoView({ block: 'nearest' });
});

document.addEventListener('close', (event) => {
  if (event.target instanceof HTMLDialogElement && openSelectMenu?.select.closest('dialog') === event.target) closeSelectMenu();
}, true);

document.addEventListener('change', async (event) => {
  if (event.target.dataset.extensionToggle) {
    const input = event.target; input.disabled = true;
    try { toast(input.checked ? '正在批量启用扩展并重启运行环境...' : '正在批量停用扩展并重启运行环境...'); const result = await window.ops.toggleExtensionAll(input.dataset.extensionToggle, input.checked); invalidateViewCache(['extensions', 'profiles', 'sync']); await refreshExtensions(); await refreshStatus(); await refreshSessions(); toast(tx(`已${input.checked ? '启用' : '停用'}，影响 ${result.affected} 个环境，重启 ${result.restarted} 个`)); }
    catch (error) { input.checked = !input.checked; toast(error.message); } finally { input.disabled = false; }
  }
  if (event.target.dataset.profileSelect) { event.target.checked ? selectedProfiles.add(event.target.dataset.profileSelect) : selectedProfiles.delete(event.target.dataset.profileSelect); updateProfileSelectionUi(); }
  if (event.target.dataset.sessionSelect && !syncState.active) {
    const id = event.target.dataset.sessionSelect;
    if (event.target.checked) selectedSessions.add(id);
    else selectedSessions.delete(id);
    pushSyncSelection();
    renderSessionSelection();
  }
});

$('#select-all-profiles').addEventListener('change', (event) => { for (const id of visibleProfilePageIds()) event.target.checked ? selectedProfiles.add(id) : selectedProfiles.delete(id); renderProfiles(); });
$('#select-all-sessions').addEventListener('change', (event) => {
  if (syncState.active) return;
  for (const { id } of visibleSessions()) {
    if (event.target.checked) selectedSessions.add(id);
    else selectedSessions.delete(id);
  }
  pushSyncSelection();
  renderSessionSelection();
});
$('#sync-group').addEventListener('change', () => {
  if (syncState.active) return;
  const values = visibleSessions();
  selectedSessions = new Set(values.map((item) => item.id));
  preferredMasterId = values[0]?.id || null;
  pushSyncSelection();
  renderSessions();
});
$('#profile-search').addEventListener('input', scheduleProfileSearchRender);
$('#profile-search').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !event.target.value) return;
  event.preventDefault();
  clearTimeout(__profileSearchTimer);
  event.target.value = '';
  profilePage = 1;
  pagedProfilesData = null;
  resetProfileTableScroll();
  renderProfiles();
  if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage();
});
$('#profile-clear-filters').addEventListener('click', () => {
  clearTimeout(__profileSearchTimer);
  $('#profile-search').value = '';
  activeGroupFilter = 'all';
  profilePage = 1;
  pagedProfilesData = null;
  resetProfileTableScroll();
  renderProfiles();
  if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage();
  $('#profile-search').focus();
});
$('#profile-empty-create').addEventListener('click', () => $('#create-profile').click());
$('#extension-search').addEventListener('input', renderExtensions);
$('#profile-page-size').addEventListener('change', (event) => { const value = Number(event.target.value); profilePageSize = PROFILE_PAGE_SIZES.includes(value) ? value : 10; profilePage = 1; resetProfileTableScroll(); try { localStorage.setItem(PROFILE_PAGE_SIZE_KEY, String(profilePageSize)); } catch (_) {} renderProfiles(); if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage(); });
$('#profile-prev').addEventListener('click', () => { profilePage = Math.max(1, profilePage - 1); resetProfileTableScroll(); renderProfiles(); if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage(); });
$('#profile-next').addEventListener('click', () => { profilePage += 1; resetProfileTableScroll(); renderProfiles(); if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage(); });
$('#profile-page').addEventListener('change', (event) => { profilePage = Math.max(1, Number.parseInt(event.target.value, 10) || 1); resetProfileTableScroll(); renderProfiles(); if (typeof window.ops?.queryProfiles === 'function') requestProfilesPage(); });
async function resolveNextProfileNumber() {
  if (typeof window.ops?.nextProfileNumber === 'function' && !window.__uiAuditCalls) {
    try {
      const num = await window.ops.nextProfileNumber();
      if (Number.isFinite(num) && num > 0) return num;
    } catch (_) {}
  }
  return nextProfileNumber();
}

async function openCreateProfileDialog() {
  fillGroupSelect($('#profile-create-group'), listGroups()[0]?.id || UNGROUPED_ID);
  const directRadio = document.querySelector('input[name="create-network"][value="direct"]');
  if (directRadio) directRadio.checked = true;
  const proxyInput = $('#create-proxy-input');
  if (proxyInput) proxyInput.value = '';
  renderProxyLibrarySelect($('#create-proxy-library'), '');
  renderProxyLibrarySelect($('#batch-add-proxy-library'), '');
  const fields = $('#create-proxy-fields');
  if (fields) fields.hidden = true;
  const number = await resolveNextProfileNumber();
  const form = $('#profile-form');
  if (form?.elements?.name) {
    form.elements.name.value = String(number);
    form.elements.name.readOnly = true;
  }
  if (form?.elements?.startUrl) form.elements.startUrl.value = '';
  const templateSelect = $('#profile-create-template');
  if (templateSelect) {
    templateSelect.replaceChildren();
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = tx('使用新环境默认偏好');
    templateSelect.appendChild(defaultOpt);
    const tplSources = ui.profiles.length ? ui.profiles : (pagedProfilesData?.rows || []);
    for (const p of tplSources) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${displayProfileNumber(p)} - ${p.name || '环境'}${p.startUrl ? ' (' + p.startUrl + ')' : ''}`;
      templateSelect.appendChild(opt);
    }
  }
  const createProxyRaw = $('#create-proxy-raw');
  if (createProxyRaw) createProxyRaw.value = '';
  const createPlatform = $('#profile-create-platform');
  if (createPlatform) createPlatform.value = 'other';
  document.querySelectorAll('#profile-create-platform-chips .mini-chip').forEach((c) => c.classList.remove('active'));
  const createSaveToLib = $('#create-proxy-save-to-library');
  if (createSaveToLib) createSaveToLib.checked = false;
  syncThemedSelects($('#profile-dialog'));
  $('#profile-dialog')?.showModal();
}
$('#create-profile').addEventListener('click', openCreateProfileDialog); $('#quick-create').addEventListener('click', openCreateProfileDialog);

// group filter chips
document.getElementById('profile-group-chips')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-group-filter]');
  if (!btn) return;
  activeGroupFilter = btn.dataset.groupFilter || 'all';
  selectedProfiles.clear();
  profilePage = 1;
  updateProfileSelectionUi();
  invalidateAndRefreshProfiles({ resetScroll: true });
});

// groups page actions
document.getElementById('group-create')?.addEventListener('click', () => openGroupDialog(null));
document.getElementById('group-refresh')?.addEventListener('click', () => renderGroupsPage());
document.getElementById('group-table')?.addEventListener('click', (event) => {
  const editId = event.target.closest('[data-group-edit]')?.dataset.groupEdit;
  const delId = event.target.closest('[data-group-delete]')?.dataset.groupDelete;
  const viewId = event.target.closest('[data-group-view]')?.dataset.groupView;
  if (editId) openGroupDialog(findGroup(editId));
  if (delId) deleteGroup(delId);
  if (viewId) {
    activeGroupFilter = viewId;
    profilePage = 1;
    switchView('profiles');
    invalidateAndRefreshProfiles({ resetScroll: true });
  }
});
document.getElementById('group-color-chips')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-color]');
  if (!btn) return;
  $('#group-color').value = btn.dataset.color;
  $('#group-color-preview')?.style.setProperty('--group-color', btn.dataset.color);
  $$('#group-color-chips .group-color-pick').forEach((b) => b.classList.toggle('active', b === btn));
});
document.getElementById('group-color')?.addEventListener('input', (event) => {
  const color = event.target.value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(color)) {
    $('#group-color-preview')?.style.setProperty('--group-color', color);
    $$('#group-color-chips .group-color-pick').forEach((button) => button.classList.toggle('active', button.dataset.color.toLowerCase() === color.toLowerCase()));
  }
});
document.getElementById('group-form')?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#group-dialog').close();
  try {
    saveGroupFromDialog();
    $('#group-dialog').close();
    toast(tx('分组已保存'));
    log('Group', tx('保存分组'));
  } catch (error) { toast(error.message); }
});
document.getElementById('batch-assign-group-btn')?.addEventListener('click', async () => {
  try {
    const gid = $('#batch-assign-group')?.value;
    await assignSelectedToGroup(gid === '' ? UNGROUPED_ID : gid);
  } catch (error) { toast(error.message); }
});
$('#profile-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (event.submitter?.value === 'cancel') return $('#profile-dialog').close();
  const form = event.currentTarget; const data = new FormData(form);
  const number = await resolveNextProfileNumber();
  const previousNext = ui.nextProfileNumber;
  const groupId = String(data.get('groupId') || $('#profile-create-group')?.value || UNGROUPED_ID);
  let startUrl = '';
  try { startUrl = normalizeOptionalWebUrl(data.get('startUrl')); }
  catch (error) { return toast(error.message); }
  const networkMode = document.querySelector('input[name="create-network"]:checked')?.value || 'direct';
  const proxyLibraryId = String($('#create-proxy-library')?.value || '').trim();
  let proxy = 'Direct';
  if (networkMode === 'proxy') {
    const libraryItem = proxyLibraryItem(proxyLibraryId);
    if (proxyLibraryId && !libraryItem) return toast(tx('所选代理库节点已失效，请重新选择'));
    const type = $('#create-proxy-type')?.value || libraryItem?.protocol || 'socks5';
    const libraryProxy = libraryItem ? parseProxyInputForUi(libraryItem, type) : null;
    const raw = libraryProxy?.raw || String(data.get('proxy') || '').trim();
    if (raw) {
      try { proxy = normalizeProxy(raw, type); }
      catch (error) { return toast('代理格式错误：' + error.message); }
    }
  }
  const templateId = String($('#profile-create-template')?.value || '').trim();
  let template = templateId ? ui.profiles.find((item) => item.id === templateId) : null;
  if (templateId && !template && typeof window.ops?.getProfile === 'function' && !window.__uiAuditCalls) {
    try { template = await window.ops.getProfile(templateId); } catch (_) {}
  }
  const profile = {
    id: createInternalProfileId(number),
    number,
    name: String(number),
    browser: data.get('browser') || template?.browser || 'Google Chrome',
    language: data.get('language') || template?.language || 'en-US',
    networkMode: isDirectProxy(proxy) ? 'direct' : 'proxy',
    proxy,
    proxyId: isDirectProxy(proxy) ? null : (proxyLibraryId || null),
    tag: String(data.get('tag') || template?.tag || 'Default'),
    groupId,
    os: template?.os || 'Windows',
    userAgent: template?.userAgent || '',
    location: 'Local',
    startUrl,
    platform: { type: 'other', startUrl },
    ...(template?.platform ? { platform: { ...template.platform, startUrl } } : {}),
    advanced: { ...(template?.advanced || {}), startUrls: startUrl },
    privacy: {
      languageMode: 'ip',
      langFromIp: true,
      uiLanguage: 'profile',
      deviceProfile: 'persona',
      ...(template?.privacy ? JSON.parse(JSON.stringify(template.privacy)) : {}),
    },
    ...(template?.fingerprint ? { fingerprint: JSON.parse(JSON.stringify(template.fingerprint)) } : {}),
    proxyMeta: { proxyId: isDirectProxy(proxy) ? null : (proxyLibraryId || null) },
  };
  const shouldSaveToLib = Boolean($('#create-proxy-save-to-library')?.checked);
  const useIncrementalSave = typeof window.ops?.saveProfile === 'function' && !window.__uiAuditCalls;
  if (!useIncrementalSave) {
    ui.profiles.push(profile);
  }
  ui.nextProfileNumber = number + 1;
  save();
  invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
  try {
    if (useIncrementalSave) {
      await window.ops.saveProfile(profile);
    } else {
      await window.ops.syncProfiles(ui.profiles);
    }
    $('#profile-dialog').close(); form.reset();
    if (shouldSaveToLib && !isDirectProxy(proxy)) {
      try {
        const parsed = parseProxyInputForUi(proxy, $('#create-proxy-type')?.value || 'socks5');
        if (parsed?.host && parsed?.port) {
          const createdLib = await window.ops.proxyCreate({
            name: `环境${number}代理`,
            protocol: parsed.protocol || 'socks5',
            host: parsed.host,
            port: Number(parsed.port),
            username: parsed.username || '',
            password: parsed.password || '',
            raw: parsed.raw || proxy,
            remark: `由环境${number}创建时自动保存`,
          });
          if (createdLib?.id) {
            profile.proxyId = createdLib.id;
            profile.proxyMeta = { ...(profile.proxyMeta || {}), proxyId: createdLib.id };
            if (useIncrementalSave) await window.ops.saveProfile(profile);
            save();
          }
          await refreshProxies();
        }
      } catch (saveErr) {
        console.warn('自动保存代理到代理库失败', saveErr);
      }
    }
    const directRadio = document.querySelector('input[name="create-network"][value="direct"]');
    if (directRadio) directRadio.checked = true;
    const fields = $('#create-proxy-fields'); if (fields) fields.hidden = true;
    await refreshStatus();
    invalidateAndRefreshProfiles();
    log('Profile', '创建环境 ' + number + ' · ' + (isDirectProxy(proxy) ? '本地直连' : '代理'));
    toast(isDirectProxy(proxy) && networkMode === 'proxy' ? '未填写代理，已自动切换为本地直连' : (isDirectProxy(proxy) ? '已创建（本地直连）' : '已创建（代理模式）'));
  } catch (error) {
    ui.profiles = ui.profiles.filter((item) => item.id !== profile.id); ui.nextProfileNumber = previousNext; save(); toast('创建失败：' + error.message);
  }
});

$$('[data-editor-tab]').forEach((button) => {
  button.addEventListener('click', () => setEditorTab(button.dataset.editorTab));
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const tabs = $$('[data-editor-tab]');
    if (!tabs.length) return;
    const currentIndex = tabs.indexOf(button);
    if (currentIndex < 0) return;
    event.preventDefault();
    const nextIndex = event.key === 'ArrowRight'
      ? (currentIndex + 1) % tabs.length
      : (currentIndex - 1 + tabs.length) % tabs.length;
    const nextTabBtn = tabs[nextIndex];
    if (nextTabBtn?.dataset?.editorTab) {
      setEditorTab(nextTabBtn.dataset.editorTab, true);
    }
  });
});
setEditorTab('basic');
$('#editor-back').addEventListener('click', () => { editingProfileId = null; editorNetworkResult = null; switchView('profiles'); });
$('#editor-cancel').addEventListener('click', () => { editingProfileId = null; editorNetworkResult = null; switchView('profiles'); });
$('#editor-test-proxy')?.addEventListener('click', testEditorProxy);
$('#editor-apply-proxy-fp')?.addEventListener('click', applyEditorProxyFingerprint);
$('#editor-refresh-proxy')?.addEventListener('click', refreshEditorProxy);
$('#editor-system-defaults').addEventListener('click', useSystemEditorDefaults);
const editorProxyFieldsSelector = '#editor-proxy-host,#editor-proxy-port,#editor-proxy-user,#editor-proxy-password,#editor-proxy-raw';
const editorProxyGeneralSelector = '#editor-proxy-type,input[name="editor-network"],' + editorProxyFieldsSelector;
const onEditorFormChange = (event) => {
  if (event.target.matches(editorProxyGeneralSelector)) {
    if (event.isTrusted && !window.__proxyLibrarySelectionInProgress && event.target.matches(editorProxyFieldsSelector)) {
      const library = $('#editor-proxy-library');
      if (library && library.value) {
        library.value = '';
        syncThemedSelect(library);
      }
      const status = $('#editor-proxy-library-status');
      if (status) status.textContent = '未关联代理库节点（已改为手动代理）';
    }
    editorNetworkResult = null;
    $('#editor-proxy-result').className = 'proxy-test-result';
    $('#editor-proxy-result').textContent = editorSelectedNetwork() === 'direct' ? tx('本地直连') : tx('设置已更改，请重新检测');
  }
  updateEditorVisibility(); renderEditorSummary();
};
$('#profile-editor-form').addEventListener('input', onEditorFormChange);
$('#profile-editor-form').addEventListener('change', onEditorFormChange);

// Platform preset → fill 指定地址
function applyPlatformPresetToStartUrl() {
  const sel = document.getElementById('editor-platform-type');
  const urlInput = document.getElementById('editor-start-url');
  if (!sel || !urlInput) return;
  const opt = sel.selectedOptions?.[0];
  const preset = opt?.getAttribute('data-url');
  const type = sel.value;
  if (type === 'blank') {
    urlInput.value = '';
    urlInput.placeholder = tx('空白页 — 启动不打开站点');
    return;
  }
  if (type === 'other') {
    urlInput.placeholder = tx('手填任意 URL，例如 https://www.example.com');
    // do not clear custom URL when switching to other
    return;
  }
  if (preset != null && preset !== '') {
    urlInput.value = preset;
    urlInput.placeholder = tx('选择平台后自动填入，也可手动修改');
  }
}
document.getElementById('editor-platform-type')?.addEventListener('change', () => {
  applyPlatformPresetToStartUrl();
  renderEditorSummary?.();
});

function setupPlatformPresets(selectId, chipsId, inputId) {
  const select = document.getElementById(selectId);
  const chips = document.getElementById(chipsId);
  const input = document.getElementById(inputId);
  if (!select || !input) return;

  const updateActiveChip = (platform) => {
    if (!chips) return;
    chips.querySelectorAll('.mini-chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.platform === platform);
    });
  };

  select.addEventListener('change', () => {
    const opt = select.selectedOptions?.[0];
    const url = opt?.getAttribute('data-url') ?? '';
    const platform = select.value;
    if (platform === 'blank') {
      input.value = '';
      input.placeholder = tx('空白页 (about:blank)');
    } else if (url) {
      input.value = url;
    }
    updateActiveChip(platform);
  });

  chips?.addEventListener('click', (e) => {
    const chip = e.target.closest('.mini-chip');
    if (!chip) return;
    const url = chip.dataset.url ?? '';
    const platform = chip.dataset.platform || 'other';
    select.value = platform;
    if (platform === 'blank') {
      input.value = '';
      input.placeholder = tx('空白页 (about:blank)');
    } else if (url) {
      input.value = url;
    }
    updateActiveChip(platform);
  });
}
setupPlatformPresets('profile-create-platform', 'profile-create-platform-chips', 'profile-create-start-url');
setupPlatformPresets('batch-add-platform', 'batch-add-platform-chips', 'batch-add-start-url');

// Cookie tools (export/import/clear)
document.getElementById('editor-cookie-export')?.addEventListener('click', () => {
  try {
    const raw = ($('#editor-cookies')?.value || '').trim() || '[]';
    JSON.parse(raw); // validate
    const blob = new Blob([raw], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `cookies-${editingProfileId || 'profile'}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(tx('Cookie 已导出'));
  } catch (error) { toast('导出失败：' + error.message); }
});
document.getElementById('editor-cookie-import-file')?.addEventListener('click', () => {
  document.getElementById('editor-cookie-file')?.click();
});
document.getElementById('editor-cookie-file')?.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!Array.isArray(data)) throw new Error(tx('Cookie 必须是 JSON 数组'));
    editorSet('#editor-cookies', JSON.stringify(data, null, 2));
    toast('已导入 ' + data.length + ' 条 Cookie（保存环境后生效）');
  } catch (error) { toast('导入失败：' + error.message); }
});
document.getElementById('editor-clear-cache-cookie')?.addEventListener('click', async () => {
  if (!editingProfileId) return toast(tx('未打开环境'));
  if (!await confirmAction({
    title: tx('清除缓存及 Cookie'),
    message: tx('清除该环境的缓存及 Cookie？需先关闭窗口。'),
    confirmLabel: tx('确认清除'),
    tone: 'danger',
  })) return;
  try {
    await window.ops.clearProfileCacheCookies(editingProfileId);
    editorSet('#editor-cookies', '');
    const idx = ui.profiles.findIndex((p) => p.id === editingProfileId);
    if (idx >= 0) {
      ui.profiles[idx] = { ...ui.profiles[idx], cookies: '', updatedAt: new Date().toISOString() };
      save();
      invalidateViewCache('profiles');
    }
    toast(tx('缓存及 Cookie 已清除'));
  } catch (error) { toast(error.message); }
});
$('#profile-editor-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const index = ui.profiles.findIndex((item) => item.id === editingProfileId); if (index < 0) return toast(tx('环境不存在'));
  const shouldSaveEditorProxyToLib = Boolean($('#editor-proxy-save-to-library')?.checked);
  try {
    const previous = ui.profiles[index]; const draft = editorDraft(true); if (!draft.name) throw new Error(tx('环境名称不能为空'));
    if (draft.proxy !== previous.proxy && !editorNetworkResult) { delete draft.exitIp; delete draft.exitCountryCode; delete draft.exitTimezone; delete draft.exitLatitude; delete draft.exitLongitude; delete draft.exitCheckedAt; }
    draft.updatedAt = new Date().toISOString();
    ui.profiles[index] = draft;
    save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    const savePayload = { ...draft, credentialsAction: 'replace' };
    const useIncrementalSave = typeof window.ops?.saveProfile === 'function' && !window.__uiAuditCalls;
    if (useIncrementalSave) {
      await window.ops.saveProfile(savePayload);
      invalidateAndRefreshProfiles();
    } else {
      const syncPayload = ui.profiles.slice();
      syncPayload[index] = savePayload;
      engineProfiles = await window.ops.syncProfiles(syncPayload);
      renderProfiles();
    }
    if (shouldSaveEditorProxyToLib && !isDirectProxy(draft.proxy)) {
      try {
        const parsed = parseProxyInputForUi(draft.proxy, $('#editor-proxy-type')?.value || 'socks5');
        if (parsed?.host && parsed?.port) {
          const createdLib = await window.ops.proxyCreate({
            name: `环境${displayProfileNumber(draft)}代理`,
            protocol: parsed.protocol || 'socks5',
            host: parsed.host,
            port: Number(parsed.port),
            username: parsed.username || '',
            password: parsed.password || '',
            raw: parsed.raw || draft.proxy,
            remark: `由环境${displayProfileNumber(draft)}编辑时自动保存`,
          });
          if (createdLib?.id) {
            draft.proxyId = createdLib.id;
            draft.proxyMeta = { ...(draft.proxyMeta || {}), proxyId: createdLib.id };
            ui.profiles[index] = draft;
            save();
            if (useIncrementalSave) {
              await window.ops.saveProfile(draft);
            } else {
              await window.ops.syncProfiles(ui.profiles);
            }
          }
          await refreshProxies();
        }
      } catch (saveErr) {
        console.warn('编辑时自动保存代理到代理库失败', saveErr);
      }
    }
    const running = profileEngine(draft.id).running; log('Profile', '已更新环境 ' + displayProfileNumber(draft)); editingProfileId = null; editorNetworkResult = null; switchView('profiles'); toast(running ? '设置已保存，请重启该环境后生效' : '环境设置已保存');
  } catch (error) { toast('保存失败：' + error.message); }
});

$('#batch-add').addEventListener('click', async () => {
  $('#batch-add-start').value = String(await resolveNextProfileNumber());
  fillGroupSelect($('#batch-add-group'), listGroups()[0]?.id || UNGROUPED_ID);
  fillGroupSelect($('#batch-assign-group'), UNGROUPED_ID, { includeUngrouped: true });
  const directRadio = document.querySelector('input[name="batch-add-network"][value="direct"]');
  if (directRadio) directRadio.checked = true;
  renderProxyLibrarySelect($('#batch-add-proxy-library'), '');
  if ($('#batch-add-proxies')) $('#batch-add-proxies').value = '';
  if ($('#batch-add-start-url')) $('#batch-add-start-url').value = '';
  if ($('#batch-add-platform')) $('#batch-add-platform').value = 'other';
  document.querySelectorAll('#batch-add-platform-chips .mini-chip').forEach((c) => c.classList.remove('active'));
  if ($('#batch-add-os')) $('#batch-add-os').value = 'Windows';
  if ($('#batch-add-resolution')) $('#batch-add-resolution').value = '1280x820';
  if ($('#batch-add-block-images')) $('#batch-add-block-images').checked = false;
  if ($('#batch-add-block-sound')) $('#batch-add-block-sound').checked = false;
  if ($('#batch-add-clear-cache')) $('#batch-add-clear-cache').checked = false;
  if ($('#batch-add-multi-open')) $('#batch-add-multi-open').checked = false;
  const fields = $('#batch-add-proxy-fields'); if (fields) fields.hidden = true;
  const template = $('#batch-add-template');
  if (template) {
    template.replaceChildren(new Option(tx('使用新环境默认偏好'), ''));
    const tplSources = ui.profiles.length ? ui.profiles : (pagedProfilesData?.rows || []);
    for (const profile of tplSources) template.append(new Option(`环境 ${displayProfileNumber(profile)}${profile.title ? ' · ' + profile.title : ''}`, profile.id));
  }
  $('#batch-add-dialog').showModal();
});
$('#batch-add-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (event.submitter?.value === 'cancel') return $('#batch-add-dialog').close();
  const count = Number.parseInt($('#batch-add-count').value, 10); const start = await resolveNextProfileNumber(); const previousNext = ui.nextProfileNumber;
  if (!Number.isInteger(count) || count < 1 || count > 200) return toast(tx('新增数量必须为 1-200'));
  const language = $('#batch-add-language').value; const tag = $('#batch-add-tag').value.trim() || '批量创建';
  const groupId = $('#batch-add-group')?.value || UNGROUPED_ID;
  const templateId = $('#batch-add-template')?.value || '';
  let templateProfile = templateId ? (profileEngine(templateId)?.id ? profileEngine(templateId) : ui.profiles.find((item) => item.id === templateId)) : null;
  if (templateId && !templateProfile && typeof window.ops?.getProfile === 'function' && !window.__uiAuditCalls) {
    try { templateProfile = await window.ops.getProfile(templateId); } catch (_) {}
  }
  const templatePreferences = templateProfile ? cloneProfilePreferences(templateProfile) : null;
  let batchStartUrl = '';
  const inputBatchStartUrl = $('#batch-add-start-url')?.value?.trim();
  if (inputBatchStartUrl) {
    try { batchStartUrl = normalizeOptionalWebUrl(inputBatchStartUrl); }
    catch (e) { return toast(e.message); }
  } else if (templatePreferences?.startUrl) {
    batchStartUrl = templatePreferences.startUrl;
  }
  const networkMode = document.querySelector('input[name="batch-add-network"]:checked')?.value || 'direct';
  const proxyLibraryId = String($('#batch-add-proxy-library')?.value || '').trim();
  let proxies = [];
  const proxyIds = [];
  if (networkMode === 'proxy') {
    const libraryItem = proxyLibraryItem(proxyLibraryId);
    if (proxyLibraryId && !libraryItem) return toast(tx('所选代理库节点已失效，请重新选择'));
    try {
      const libraryProxy = libraryItem ? parseProxyInputForUi(libraryItem, libraryItem.protocol || $('#batch-add-proxy-type')?.value || 'socks5') : null;
      proxies = libraryProxy ? Array(count).fill(libraryProxy.raw) : proxyLines('#batch-add-proxies', '#batch-add-proxy-type');
    }
    catch (error) { return toast('代理格式错误：' + error.message); }
    if (!proxies.length) return toast(tx('代理模式请填写代理列表'));
    if (libraryItem) proxyIds.push(...Array(count).fill(libraryItem.id));
  }
  if (proxies.length && proxies.length !== count) return toast(tx('代理数量必须等于新增环境数量，每个环境对应一条代理'));
  const batchOs = $('#batch-add-os')?.value || templatePreferences?.os || 'Windows';
  const batchResolution = $('#batch-add-resolution')?.value || '1280x820';
  let [bWidth, bHeight] = batchResolution.split('x').map(Number);
  bWidth = bWidth >= 640 ? bWidth : (templatePreferences?.width || 1280);
  bHeight = bHeight >= 480 ? bHeight : (templatePreferences?.height || 820);
  const blockImages = Boolean($('#batch-add-block-images')?.checked);
  const blockSound = Boolean($('#batch-add-block-sound')?.checked);
  const clearCache = Boolean($('#batch-add-clear-cache')?.checked);
  const multiOpen = Boolean($('#batch-add-multi-open')?.checked);

  const used = new Set(ui.profiles.map((item) => item.id)); const created = [];
  while (created.length < count) {
    const number = start + created.length; const id = createInternalProfileId(number, used); used.add(id);
    const assignedProxyId = proxyIds[created.length] || null;
    const effectiveStartUrl = batchStartUrl || templatePreferences?.startUrl || '';
    created.push({
      ...(templatePreferences ? structuredClone(templatePreferences) : {}),
      id,
      number,
      name: String(number),
      title: '',
      browser: 'Google Chrome',
      language,
      networkMode: proxies.length ? 'proxy' : 'direct',
      proxy: proxies.length ? proxies[created.length] : 'Direct',
      proxyId: assignedProxyId,
      proxyMeta: { ...(templatePreferences?.proxyMeta || {}), proxyId: assignedProxyId },
      tag,
      groupId,
      startUrl: effectiveStartUrl,
      platform: { type: 'other', startUrl: effectiveStartUrl },
      advanced: {
        ...(templatePreferences?.advanced || {}),
        startUrls: effectiveStartUrl,
        blockImages,
        blockSound,
        clearCacheOnStart: clearCache,
        multiOpen,
      },
      os: batchOs,
      width: bWidth,
      height: bHeight,
      location: 'Local',
      cookies: '',
    });
  }
  try {
    const verified = proxies.length ? await verifyProxyAssignments(created, proxies) : [];
    created.forEach((profile, index) => {
      const result = verified[index]; if (!result) return;
      profile.exitIp = result.ip; profile.exitCountryCode = result.countryCode; profile.exitTimezone = result.timezone || ''; profile.exitLatitude = result.latitude; profile.exitLongitude = result.longitude; profile.exitCheckedAt = result.checkedAt;
    });
    const useIncrementalSave = typeof window.ops?.saveProfile === 'function' && !window.__uiAuditCalls;
    if (useIncrementalSave) {
      for (const p of created) await window.ops.saveProfile(p);
    } else {
      ui.profiles.push(...created);
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    ui.nextProfileNumber = start + created.length; save(); invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    selectedProfiles = new Set(created.map((item) => item.id)); $('#select-all-profiles').checked = false; $('#batch-add-dialog').close(); $('#batch-add-proxies').value = '';
    await refreshStatus(); await refreshExtensions(); invalidateAndRefreshProfiles();
    log('Batch', '批量新增 ' + created.length + ' 个环境 · ' + (networkMode === 'direct' ? '本地直连' : '代理'));
    toast('已批量创建 ' + created.length + ' 个环境（' + (networkMode === 'direct' ? '本地直连' : '代理模式') + '）');
  } catch (error) {
    ui.profiles = ui.profiles.filter((item) => !created.some((createdItem) => createdItem.id === item.id)); ui.nextProfileNumber = previousNext; save(); toast('批量新增失败：' + error.message);
  }
});
$('#delete-selected').addEventListener('click', async () => {
  pendingDeleteProfiles = [...selectedProfiles];
  if (!pendingDeleteProfiles.length) return toast(tx('请先勾选要删除的环境'));
  const inTrash = activeGroupFilter === 'trash';
  try {
    const status = await window.ops.profileStatus(); const running = status.filter((item) => item.running && pendingDeleteProfiles.includes(item.id)).length;
    if (inTrash) {
      $('#batch-delete-title').textContent = t('trash.purge');
      $('#batch-delete-summary').textContent = t('trash.purgeSummary', { count: pendingDeleteProfiles.length });
      $('#batch-delete-warning').textContent = t('trash.purgeWarning');
      $('#batch-delete-data-label').hidden = true;
      $('#batch-delete-confirm').textContent = t('trash.purge');
    } else {
      $('#batch-delete-title').textContent = t('profiles.batchDeleteTitle');
      $('#batch-delete-summary').textContent = tx('已选择 ') + pendingDeleteProfiles.length + ' 个环境，其中 ' + running + ' 个正在运行。';
      $('#batch-delete-warning').textContent = t('trash.trashWarning');
      $('#batch-delete-data-label').hidden = false;
      $('#batch-delete-confirm').textContent = t('profiles.batchDelete');
    }
    $('#batch-delete-dialog').showModal();
  } catch (error) { toast(error.message); }
});

$('#batch-delete-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (event.submitter?.value === 'cancel') { pendingDeleteProfiles = []; return $('#batch-delete-dialog').close(); }
  const ids = [...pendingDeleteProfiles]; if (!ids.length) return $('#batch-delete-dialog').close();
  const submitter = event.submitter; if (submitter) submitter.disabled = true;
  const inTrash = activeGroupFilter === 'trash';
  try {
    const deleteData = inTrash ? true : $('#batch-delete-data').checked;
    const result = inTrash
      ? await window.ops.purgeProfiles(ids, deleteData)
      : (deleteData
          ? await window.ops.purgeProfiles(ids, true)
          : await window.ops.trashProfiles(ids));
    if (inTrash || deleteData) {
      ui.profiles = ui.profiles.filter((item) => !ids.includes(item.id));
    } else {
      for (const id of ids) {
        const p = ui.profiles.find((item) => item.id === id);
        if (p) {
          p.trashed = true;
          p.trashedAt = new Date().toISOString();
        }
      }
    }
    for (const id of ids) { selectedProfiles.delete(id); selectedSessions.delete(id); }
    if (!ui.profiles.length) ui.nextProfileNumber = 1;
    pendingDeleteProfiles = []; save(); $('#select-all-profiles').checked = false; $('#batch-delete-dialog').close();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    await refreshStatus(); await refreshSessions(); await refreshExtensions();
    const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
    if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    updateProfileSelectionUi();
    invalidateAndRefreshProfiles();
    if (inTrash || deleteData) {
      log('Batch', '彻底删除 ' + (result?.deleted ?? ids.length) + ' 个环境');
      toast(t('trash.purged'));
    } else {
      log('Batch', '移入回收站 ' + (result?.deleted ?? ids.length) + ' 个环境');
      toast(t('trash.movedToTrash', { n: result?.deleted ?? ids.length }));
    }
  } catch (error) { toast(error.message); } finally { if (submitter) submitter.disabled = false; }
});

$('#restore-selected')?.addEventListener('click', async () => {
  const ids = [...selectedProfiles];
  if (!ids.length) return toast(tx('请先勾选环境'));
  try {
    await window.ops.restoreProfiles(ids);
    for (const id of ids) {
      const p = ui.profiles.find((item) => item.id === id);
      if (p) {
        delete p.trashed;
        delete p.trashedAt;
      }
      selectedProfiles.delete(id);
    }
    save();
    invalidateViewCache(['profiles', 'groups', 'sync']);
    const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
    if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    updateProfileSelectionUi();
    invalidateAndRefreshProfiles();
    toast(t('trash.restored'));
  } catch (err) {
    toast(t('trash.restoreFailed') + ': ' + err.message);
  }
});

$('#empty-trash-btn')?.addEventListener('click', async () => {
  const hasServerCounts = Boolean(serverProfileCounts && typeof serverProfileCounts === 'object');
  const trashedCount = hasServerCounts ? (serverProfileCounts.trashed ?? 0) : ui.profiles.filter((p) => p.trashed).length;
  if (!trashedCount) return toast(t('trash.emptyTitle'));
  if (!await confirmAction({
    title: t('trash.empty'),
    message: t('trash.confirmEmpty'),
    confirmText: t('trash.purge'),
    tone: 'danger',
  })) return;
  try {
    await window.ops.emptyTrash(true);
    ui.profiles = ui.profiles.filter((p) => !p.trashed);
    selectedProfiles.clear();
    save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
    if (!hasRealBackend && typeof window.ops?.syncProfiles === 'function') {
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    updateProfileSelectionUi();
    invalidateAndRefreshProfiles({ resetScroll: true });
    toast(t('trash.emptied'));
  } catch (err) {
    toast(t('trash.emptyFailed') + ': ' + err.message);
  }
});
$('#start-selected').addEventListener('click', async () => {
  if (!selectedProfiles.size) return toast(tx('请先选择环境'));
  const ids = [...selectedProfiles];
  const failed = [];
  for (const id of ids) {
    if (!await startProfile(id)) failed.push(id);
  }
  if (ids.length > 1 && failed.length) {
    const numbers = failed.map((id) => { const p = ui.profiles.find((item) => item.id === id); return p ? displayProfileNumber(p) : id; }).join('、');
    const text = t('status.batchStartSummary', { ok: ids.length - failed.length, fail: failed.length, list: numbers });
    log('Error', text);
    toast(text, { tone: 'error' });
  }
});
$('#stop-selected').addEventListener('click', async () => { if (!selectedProfiles.size) return toast(tx('请先选择环境')); for (const id of selectedProfiles) await stopProfile(id); });
$('#copy-selected')?.addEventListener('click', async () => {
  const ids = [...selectedProfiles];
  if (!ids.length) return toast(tx('请先选择环境'));
  if (typeof window.ops?.cloneProfiles === 'function' && !window.__uiAuditCalls) {
    try {
      const res = await window.ops.cloneProfiles({ ids });
      const createdList = res?.profiles || [];
      selectedProfiles = new Set(createdList.map((item) => item.id));
      invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
      await refreshExtensions();
      await refreshStatus();
      invalidateAndRefreshProfiles();
      const count = createdList.length || ids.length;
      log('Batch', `复制 ${count} 个环境配置`);
      toast(`已复制 ${count} 个环境配置（未复制 Cookie 和账号密码）`);
      return;
    } catch (error) {
      toast('复制环境失败：' + error.message);
      return;
    }
  }
  const sources = ui.profiles.filter((profile) => selectedProfiles.has(profile.id));
  if (!sources.length) return toast(tx('请先选择环境'));
  const previousNext = ui.nextProfileNumber;
  const used = new Set(ui.profiles.map((item) => item.id));
  const created = sources.map((local, index) => {
    const engineProfile = engineProfiles.find((item) => item.id === local.id);
    const source = normalizeProfileSettings(engineProfile ? { ...local, ...engineProfile } : local);
    const number = previousNext + index;
    const id = createInternalProfileId(number, used); used.add(id);
    const clone = normalizeProfileSettings({
      ...source,
      ...cloneProfilePreferences(source),
      id,
      number,
      name: String(number),
      title: source.title ? `${source.title} 副本` : '',
      cookies: '',
      platform: { ...(source.platform || {}), username: '', password: '', totpSecret: '' },
      exitIp: '', exitCountryCode: '', exitTimezone: '', exitLatitude: '', exitLongitude: '', exitCheckedAt: '', exitLatencyMs: '', exitNetworkType: '',
    });
    return clone;
  });
  try {
    ui.profiles.push(...created); ui.nextProfileNumber = previousNext + created.length; save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    engineProfiles = await window.ops.syncProfiles(ui.profiles);
    for (let index = 0; index < sources.length; index += 1) {
      const extensionIds = profileEngine(sources[index].id).assignedExtensions || [];
      for (const extensionId of extensionIds) await window.ops.assignExtension(extensionId, [created[index].id], true);
    }
    await refreshExtensions();
    await refreshStatus();
    selectedProfiles = new Set(created.map((item) => item.id));
    invalidateAndRefreshProfiles();
    log('Batch', `复制 ${created.length} 个环境配置`);
    toast(`已复制 ${created.length} 个环境配置（未复制 Cookie 和账号密码）`);
  } catch (error) {
    await window.ops.deleteProfiles(created.map((item) => item.id), false).catch(() => {});
    ui.profiles = ui.profiles.filter((item) => !created.some((createdItem) => createdItem.id === item.id));
    ui.nextProfileNumber = previousNext; save(); toast('复制环境失败：' + error.message);
  }
});
$('#renumber-profiles')?.addEventListener('click', async () => {
  const hasServerCounts = Boolean(serverProfileCounts && typeof serverProfileCounts === 'object');
  const totalCount = hasServerCounts ? (serverProfileCounts.total ?? 0) : (ui.profiles?.length || 0);
  if (!totalCount) return toast(tx('当前暂无环境'));
  if (!await confirmAction({
    title: tx('重排环境编号'),
    message: tx('是否将所有环境按列表顺序重新编号为 1 到 N？'),
    confirmLabel: tx('确认重排'),
    tone: 'danger',
  })) return;
  try {
    if (typeof window.ops?.renumberProfiles === 'function' && !window.__uiAuditCalls) {
      const res = await window.ops.renumberProfiles();
      const count = res?.count ?? totalCount;
      invalidateViewCache('profiles');
      invalidateAndRefreshProfiles();
      log('Profile', `已将 ${count} 个环境重新编号为 1..${count}`);
      toast(tx(`已将 ${count} 个环境重排为 1..${count}`));
    } else {
      ui.profiles.forEach((profile, index) => {
        const num = index + 1;
        profile.number = num;
        profile.name = String(num);
      });
      ui.nextProfileNumber = ui.profiles.length + 1;
      save();
      invalidateViewCache('profiles');
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
      invalidateAndRefreshProfiles();
      log('Profile', `已将 ${ui.profiles.length} 个环境重新编号为 1..${ui.profiles.length}`);
      toast(tx(`已将 ${ui.profiles.length} 个环境重排为 1..${ui.profiles.length}`));
    }
  } catch (error) {
    toast(tx('重排编号失败：') + error.message);
  }
});
$('#add-extension').addEventListener('click', () => $('#add-app-dialog').showModal());
$('#close-add-app').addEventListener('click', () => $('#add-app-dialog').close());
$('#cancel-add-app').addEventListener('click', () => $('#add-app-dialog').close());
$('#choose-extension-folder').addEventListener('click', async () => {
  try {
    const result = await window.ops.addExtensionFolder();
    if (!result.canceled) { invalidateViewCache(['extensions', 'profiles', 'sync']); await refreshExtensions(); await refreshStatus(); await refreshSessions(); $('#add-app-dialog').close(); log('Extension', `添加 ${result.extension.name}，默认分配 ${result.assigned || 0} 个环境，重启 ${result.restarted || 0} 个`); toast(tx(`已添加 ${result.extension.name}，默认启用 ${result.assigned || 0}/${ui.profiles.length}`)); }
  } catch (error) { toast(error.message); }
});
$('#add-store-submit').addEventListener('click', async () => {
  const url = $('#chrome-store-url').value.trim();
  if (!url) return toast(tx('请输入 Chrome 应用商店 URL'));
  const all = $('#store-assign-all').checked; const ids = all ? ui.profiles.map((item) => item.id) : [];
  try {
    toast(tx('正在从 Chrome 应用商店获取扩展...'));
    const result = await window.ops.addExtensionStore(url, ids, all);
    invalidateViewCache(['extensions', 'profiles', 'sync']); await refreshExtensions(); await refreshStatus(); await refreshSessions();
    $('#add-app-dialog').close(); $('#chrome-store-url').value = '';
    log('Extension', '商店添加 ' + result.extension.name + ', 分配 ' + result.assigned + ', 重启 ' + result.restarted);
    toast('已添加 ' + result.extension.name + '，分配 ' + result.assigned + ' 个环境');
  } catch (error) { toast('商店添加失败：' + error.message); }
});
$('#refresh-extensions').addEventListener('click', refreshExtensions);
$('#app-center-tabs')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-app-tab]');
  if (!button) return;
  appCenterTab = button.dataset.appTab;
  renderExtensions();
});

// ---- proxy library ----
$('#proxy-create')?.addEventListener('click', () => openProxyDialog(null));
$('#proxy-refresh')?.addEventListener('click', refreshProxies);
$('#proxy-search')?.addEventListener('input', scheduleProxySearchRender);
$('#proxy-select-all')?.addEventListener('change', (event) => {
  const checked = event.target.checked;
  const q = ($('#proxy-search')?.value || '').trim().toLowerCase();
  const list = proxyLibrary.filter((item) => !q || [item.name, item.host, item.protocol, item.remark, item.lastIp, String(item.port)].join(' ').toLowerCase().includes(q));
  for (const item of list) {
    if (checked) selectedProxies.add(item.id); else selectedProxies.delete(item.id);
  }
  renderProxies();
});
$('#proxy-delete-selected')?.addEventListener('click', async () => {
  const ids = [...selectedProxies];
  if (!ids.length) return toast(tx('请先勾选代理'));
  if (!await confirmAction({
    title: tx('删除代理'),
    message: tx(`确定删除选中的 ${ids.length} 条代理？`),
    confirmLabel: tx('确认删除'),
    tone: 'danger',
  })) return;
  try {
    await window.ops.proxyDelete(ids);
    ids.forEach((id) => selectedProxies.delete(id));
    invalidateViewCache(['proxies', 'profiles']);
    await refreshProxies();
    toast('已删除 ' + ids.length + ' 条代理');
    log('Proxy', '删除 ' + ids.length + ' 条');
  } catch (error) { toast(error.message); }
});
const PROXY_CHECK_CONCURRENCY = 6;
const PROXY_BATCH_BUTTONS = ['#proxy-check-selected', '#proxy-check-all', '#proxy-batch-speed-btn'];
let activeProxySpeedRun = null;
let proxyRenderFrame = 0;

function scheduleProxyRender() {
  if (proxyRenderFrame) return;
  proxyRenderFrame = requestAnimationFrame(() => { proxyRenderFrame = 0; renderProxies(); });
}

function setProxyBatchBusy(busy) {
  proxyBatchBusy = busy;
  for (const selector of PROXY_BATCH_BUTTONS) {
    const button = $(selector);
    if (!button) continue;
    button.disabled = busy;
    button.classList.toggle('is-busy', busy);
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }
}

function proxyResultTone(ok, fail) {
  if (fail && !ok) return 'error';
  return fail ? 'warning' : 'success';
}

async function runProxyBatchCheck(ids) {
  if (!ids.length) return toast(tx('请先勾选代理'));
  if (proxyBatchBusy) return toast(tx('已有批量检测正在进行，请稍候'), { tone: 'warning' });
  setProxyBatchBusy(true);
  for (const id of ids) { checkingProxies.add(id); proxyLiveResults.delete(id); }
  renderProxies();
  const total = ids.length;
  let ok = 0; let fail = 0; let done = 0; let cursor = 0;
  const report = () => toast(t('proxy.checkProgress', { done, total, ok, fail }), { tone: 'progress' });
  report();
  // Renderer-driven pool: every id is checked (no silent cap) and each row updates as it finishes.
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try {
        const result = await window.ops.proxyCheck({ id });
        ok += 1;
        proxyLiveResults.set(id, { ok: true, latencyMs: result?.latencyMs, countryCode: result?.countryCode || '' });
      } catch (error) {
        fail += 1;
        proxyLiveResults.set(id, { ok: false, errorClass: error?.errorClass || '', message: ipcErrorMessage(error) });
      }
      done += 1;
      checkingProxies.delete(id);
      report();
      scheduleProxyRender();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PROXY_CHECK_CONCURRENCY, ids.length) }, () => worker()));
  } catch (error) {
    toast(tx('批量检测失败：') + ipcErrorMessage(error), { tone: 'error' });
    log('Proxy', '批量检测失败 · ' + ipcErrorMessage(error));
    return;
  } finally {
    for (const id of ids) checkingProxies.delete(id);
    setProxyBatchBusy(false);
    invalidateViewCache('proxies');
    await refreshProxies();
  }
  toast(tx(`检测完成：成功 ${ok} · 失败 ${fail}`), { tone: proxyResultTone(ok, fail) });
  log('Proxy', `批量检测完成：${ok} 成功，${fail} 失败`);
}
$('#proxy-check-selected')?.addEventListener('click', async () => {
  await runProxyBatchCheck([...selectedProxies]);
});
async function runBatchSpeedTest(ids) {
  if (!ids.length) return toast(tx('请先勾选代理'));
  if (proxyBatchBusy) return toast(tx('已有批量检测正在进行，请稍候'), { tone: 'warning' });
  const fn = window.ops?.batchSpeedTest || window.ops?.proxyBatchSpeedTest;
  if (typeof fn !== 'function') return toast(tx('批量测速失败：') + 'unavailable', { tone: 'error' });
  setProxyBatchBusy(true);
  for (const id of ids) { checkingProxies.add(id); proxyLiveResults.delete(id); }
  renderProxies();
  const run = { runId: `speed-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, total: ids.length, done: 0, ok: 0, fail: 0 };
  activeProxySpeedRun = run;
  const report = () => toast(t('proxy.speedProgress', { done: run.done, total: run.total, ok: run.ok, fail: run.fail }), { tone: 'progress' });
  report();
  let res = null;
  try {
    res = await fn({ ids, concurrency: 16, runId: run.runId });
  } catch (error) {
    toast(tx('批量测速失败：') + ipcErrorMessage(error), { tone: 'error' });
    log('Proxy', '批量测速失败 · ' + ipcErrorMessage(error));
    return;
  } finally {
    activeProxySpeedRun = null;
    for (const id of ids) checkingProxies.delete(id);
    setProxyBatchBusy(false);
    invalidateViewCache('proxies');
    await refreshProxies();
  }
  const ok = res?.okCount ?? 0;
  const fail = res?.failCount ?? 0;
  const tested = Number(res?.testedCount ?? res?.total ?? ids.length);
  let text = tx('批量测速完成：成功 ') + ok + tx(' · 失败 ') + fail;
  if (tested < ids.length) text += ' · ' + t('proxy.speedTruncated', { tested, total: ids.length });
  toast(text, { tone: proxyResultTone(ok, fail) });
  log('Proxy', `批量测速完成：${ok} 成功，${fail} 失败`);
}
function handleProxySpeedProgress(value) {
  const run = activeProxySpeedRun;
  if (!run || value.runId !== run.runId) return;
  run.done = Number(value.done) || run.done + 1;
  if (value.ok) run.ok += 1; else run.fail += 1;
  if (value.id) {
    checkingProxies.delete(value.id);
    proxyLiveResults.set(value.id, value.ok
      ? { ok: true, latencyMs: value.latencyMs, countryCode: value.countryCode || '' }
      : { ok: false, errorClass: value.errorClass || '' });
  }
  toast(t('proxy.speedProgress', { done: run.done, total: run.total, ok: run.ok, fail: run.fail }), { tone: 'progress' });
  scheduleProxyRender();
}
$('#proxy-batch-speed-btn')?.addEventListener('click', async () => {
  const targets = selectedProxies.size ? [...selectedProxies] : (proxyLibrary || []).map((p) => p.id);
  if (!targets.length) return toast(tx('代理库为空'));
  await runBatchSpeedTest(targets);
});
$('#proxy-check-all')?.addEventListener('click', async () => {
  const ids = (proxyLibrary || []).map((item) => item.id);
  if (!ids.length) return toast(tx('代理库为空'));
  await runProxyBatchCheck(ids);
});
document.addEventListener('change', (event) => {
  const box = event.target.closest('[data-proxy-select]');
  if (!box) return;
  if (box.checked) selectedProxies.add(box.dataset.proxySelect);
  else selectedProxies.delete(box.dataset.proxySelect);
});
document.addEventListener('click', async (event) => {
  const edit = event.target.closest('[data-proxy-edit]');
  if (edit) {
    const item = proxyLibrary.find((p) => p.id === edit.dataset.proxyEdit);
    if (item) openProxyDialog(item);
    return;
  }
  const del = event.target.closest('[data-proxy-delete]');
  if (del) {
    const id = del.dataset.proxyDelete;
    if (!await confirmAction({
      title: tx('删除代理'),
      message: tx('确定删除该代理？'),
      confirmLabel: tx('确认删除'),
      tone: 'danger',
    })) return;
    try {
      await window.ops.proxyDelete([id]);
      selectedProxies.delete(id);
      invalidateViewCache(['proxies', 'profiles']);
      await refreshProxies();
      toast(tx('已删除'));
    } catch (error) { toast(error.message); }
    return;
  }
  const test = event.target.closest('[data-proxy-test]');
  if (test) {
    const id = test.dataset.proxyTest;
    if (checkingProxies.has(id)) return;
    const item = proxyLibrary.find((p) => p.id === id);
    const name = item ? (item.name || `${item.host}:${item.port}`) : id;
    checkingProxies.add(id);
    proxyLiveResults.delete(id);
    renderProxies();
    toast(tx('正在检测代理 ') + name + '…', { tone: 'progress' });
    try {
      const result = await window.ops.proxyCheck({ id });
      const latency = Number.isFinite(Number(result.latencyMs)) ? ` · ${Number(result.latencyMs)}ms` : '';
      toast('连接成功 · ' + result.ip + (result.countryCode ? ' · ' + result.countryCode : '') + latency, { tone: 'success' });
      log('Proxy', '检测 ' + name + ' → ' + result.ip);
    } catch (error) {
      toast('检测失败：' + ipcErrorMessage(error), { tone: 'error' });
      log('Proxy', '检测 ' + name + ' 失败 · ' + ipcErrorMessage(error));
    } finally {
      checkingProxies.delete(id);
      invalidateViewCache('proxies');
      await refreshProxies();
    }
    return;
  }
  const applyBtn = event.target.closest('[data-proxy-apply]');
  if (applyBtn) {
    const item = proxyLibrary.find((p) => p.id === applyBtn.dataset.proxyApply);
    if (item) openProxyApplyDialog(item);
    return;
  }
  const use = event.target.closest('[data-proxy-use]');
  if (use) {
    const item = proxyLibrary.find((p) => p.id === use.dataset.proxyUse);
    if (!item) return;
    openCreateProfileDialog();
    renderProxyLibrarySelect($('#create-proxy-library'), item.id);
    const librarySelect = $('#create-proxy-library');
    if (librarySelect) librarySelect.value = item.id;
    const proxyRadio = document.querySelector('input[name="create-network"][value="proxy"]');
    if (proxyRadio) {
      proxyRadio.checked = true;
      proxyRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const type = $('#create-proxy-type');
    if (type && item.protocol) type.value = item.protocol;
    const input = $('#create-proxy-input') || document.querySelector('#profile-form input[name="proxy"]');
    if (input) input.value = item.raw || `${item.host}:${item.port}`;
    const fields = $('#create-proxy-fields');
    if (fields) fields.hidden = false;
    toast(tx('已切换为代理模式并关联代理库节点'));
  }
});
async function openProxyApplyDialog(item) {
  const dialog = $('#proxy-apply-dialog');
  if (!dialog) return;
  $('#proxy-apply-id').value = item.id;
  $('#proxy-apply-title').textContent = `${tx('应用代理到环境')} · ${item.name || `${item.host}:${item.port}`}`;
  $('#proxy-apply-summary').textContent = `${String(item.protocol || 'socks5').toUpperCase()}://${item.host}:${item.port}${item.remark ? ' (' + item.remark + ')' : ''}`;
  
  const listEl = $('#proxy-apply-list');
  listEl.replaceChildren();
  
  const updateCount = () => {
    const checkedBoxes = listEl.querySelectorAll('input[type="checkbox"]:checked');
    const countEl = $('#proxy-apply-count');
    if (countEl) countEl.textContent = `已选择 ${checkedBoxes.length} 个环境`;
    const selectAll = $('#proxy-apply-select-all');
    if (selectAll) {
      const allBoxes = listEl.querySelectorAll('input[type="checkbox"]');
      selectAll.checked = allBoxes.length > 0 && checkedBoxes.length === allBoxes.length;
      selectAll.indeterminate = checkedBoxes.length > 0 && checkedBoxes.length < allBoxes.length;
    }
  };

  let targetProfiles = ui.profiles;
  if (typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls) {
    try {
      const res = await window.ops.queryProfiles({ page: 1, pageSize: 1000, filters: { activeGroupFilter: 'all' } });
      if (Array.isArray(res?.rows)) targetProfiles = res.rows;
    } catch (_) {}
  }

  for (const p of targetProfiles) {
    const isBound = p.proxyId === item.id;
    const label = document.createElement('label');
    label.className = 'assign-item';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = p.id;
    checkbox.checked = isBound;
    checkbox.addEventListener('change', updateCount);
    const span = document.createElement('span');
    span.textContent = `${displayProfileNumber(p)} - ${p.name || '环境'} (${p.networkMode === 'direct' ? '直连' : (p.proxy || '代理')})`;
    if (isBound) {
      const tag = document.createElement('small');
      tag.className = 'field-hint';
      tag.style.marginLeft = 'auto';
      tag.textContent = tx('当前绑定');
      label.append(checkbox, span, tag);
    } else {
      label.append(checkbox, span);
    }
    listEl.append(label);
  }
  updateCount();
  dialog.showModal();
}

$('#proxy-apply-select-all')?.addEventListener('change', (e) => {
  const checked = e.target.checked;
  const boxes = document.querySelectorAll('#proxy-apply-list input[type="checkbox"]');
  boxes.forEach((b) => { b.checked = checked; });
  const countEl = $('#proxy-apply-count');
  if (countEl) countEl.textContent = `已选择 ${checked ? boxes.length : 0} 个环境`;
});

$('#proxy-apply-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#proxy-apply-dialog').close();
  const proxyId = $('#proxy-apply-id')?.value;
  const item = proxyLibraryItem(proxyId);
  if (!item) return $('#proxy-apply-dialog').close();
  const checkedIds = Array.from(document.querySelectorAll('#proxy-apply-list input[type="checkbox"]:checked')).map((el) => el.value);
  if (!checkedIds.length) {
    toast(tx('未选择任何环境'));
    return $('#proxy-apply-dialog').close();
  }
  const proxyVal = item.raw || `${item.protocol || 'socks5'}://${item.username ? encodeURIComponent(item.username) + ':' + encodeURIComponent(item.password || '') + '@' : ''}${item.host}:${item.port}`;
  try {
    if (typeof window.ops?.batchPatchProfiles === 'function' && !window.__uiAuditCalls) {
      await window.ops.batchPatchProfiles({
        ids: checkedIds,
        networkMode: 'proxy',
        proxy: proxyVal,
        proxyId: item.id,
      });
      invalidateViewCache(['proxies', 'profiles']);
      invalidateAndRefreshProfiles();
    } else {
      for (const pid of checkedIds) {
        const idx = ui.profiles.findIndex((p) => p.id === pid);
        if (idx >= 0) {
          ui.profiles[idx].networkMode = 'proxy';
          ui.profiles[idx].proxy = proxyVal;
          ui.profiles[idx].proxyId = item.id;
          ui.profiles[idx].proxyMeta = { ...(ui.profiles[idx].proxyMeta || {}), proxyId: item.id };
        }
      }
      save();
      invalidateViewCache(['proxies', 'profiles']);
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
      renderProfiles();
    }
    $('#proxy-apply-dialog').close();
    toast(`已成功应用代理到 ${checkedIds.length} 个环境`);
    log('Proxy', `应用代理 ${item.name || item.host} 到 ${checkedIds.length} 个环境`);
  } catch (err) {
    toast('应用失败：' + err.message);
  }
});

$('#proxy-dialog-test')?.addEventListener('click', async (event) => {
  const output = $('#proxy-dialog-result');
  const button = event.currentTarget;
  if (button?.disabled) return;
  if (button) { button.disabled = true; button.classList.add('is-busy'); }
  try {
    const draft = readProxyForm();
    output.className = 'proxy-test-result checking';
    output.textContent = tx('正在检测…');
    let proxyValue = draft.raw;
    if (!proxyValue && draft.host && Number.isInteger(draft.port) && draft.port > 0 && draft.port <= 65535) {
      const auth = draft.username ? `${encodeURIComponent(draft.username)}:${encodeURIComponent(draft.password || '')}@` : '';
      proxyValue = `${draft.protocol || 'socks5'}://${auth}${draft.host}:${draft.port}`;
    }
    if (!proxyValue) throw new Error(tx('请先填写主机和端口'));
    const checkPayload = { proxy: proxyValue, ...draft };
    if (draft.id) checkPayload.id = draft.id;
    const result = await window.ops.proxyCheck(checkPayload);
    output.className = 'proxy-test-result success';
    output.textContent = tx('连接成功 · ') + result.ip + (result.countryCode ? ' · ' + result.countryCode : '');
    if (draft.id) await refreshProxies();
  } catch (error) {
    output.className = 'proxy-test-result error';
    output.textContent = tx('检测失败 · ') + ipcErrorMessage(error);
  } finally {
    if (button) { button.disabled = false; button.classList.remove('is-busy'); }
  }
});
$('#proxy-user')?.addEventListener('input', () => { window.__proxyAuthFieldsTouched = true; });
$('#proxy-password')?.addEventListener('input', () => { window.__proxyAuthFieldsTouched = true; });
const handleProxyRawChange = () => {
  const raw = ($('#proxy-raw')?.value || '').trim();
  const statusEl = $('#proxy-raw-status');
  if (!raw) {
    if (statusEl) statusEl.textContent = tx('粘贴整行代理（如 socks5://user:pass@host:port#备注）会自动拆分填入下方各字段');
    return;
  }
  try {
    const parsed = parseProxyInputForUi(raw, $('#proxy-protocol')?.value || 'socks5');
    if (!parsed) return;
    if ($('#proxy-protocol')) $('#proxy-protocol').value = parsed.protocol;
    if ($('#proxy-host')) $('#proxy-host').value = parsed.host;
    if ($('#proxy-port')) $('#proxy-port').value = parsed.port;
    if ($('#proxy-user')) $('#proxy-user').value = parsed.username;
    if ($('#proxy-password')) $('#proxy-password').value = parsed.password;
    if ($('#proxy-remark')) $('#proxy-remark').value = parsed.remark;
    if (!$('#proxy-name')?.value.trim() || $('#proxy-name').dataset.autoProxyName === 'true') {
      $('#proxy-name').value = parsed.name;
      $('#proxy-name').dataset.autoProxyName = 'true';
    }
    if (statusEl) {
      statusEl.textContent = `已自动解析：${parsed.protocol.toUpperCase()}://${parsed.host}:${parsed.port}${parsed.username ? ' (含认证)' : ''}${parsed.remark ? ' #' + parsed.remark : ''}`;
    }
    syncThemedSelects($('#proxy-dialog'));
  } catch (_) {}
};

['input', 'change'].forEach((evt) => {
  $('#proxy-raw')?.addEventListener(evt, handleProxyRawChange);
});
$('#proxy-raw')?.addEventListener('paste', () => {
  setTimeout(handleProxyRawChange, 0);
});

$('#proxy-name')?.addEventListener('input', () => { delete $('#proxy-name').dataset.autoProxyName; });

const handleProxyHostChange = () => {
  const value = ($('#proxy-host')?.value || '').trim();
  if (!value || (!value.includes(':') && !value.includes('@') && !value.includes('/'))) return;
  try {
    const parsed = parseProxyInputForUi(value, $('#proxy-protocol')?.value || 'socks5');
    if (!parsed) return;
    if ($('#proxy-protocol')) $('#proxy-protocol').value = parsed.protocol;
    $('#proxy-host').value = parsed.host;
    if (parsed.port && $('#proxy-port')) $('#proxy-port').value = parsed.port;
    if (parsed.username && $('#proxy-user')) $('#proxy-user').value = parsed.username;
    if (parsed.password && $('#proxy-password')) $('#proxy-password').value = parsed.password;
    if (parsed.remark && $('#proxy-remark')) $('#proxy-remark').value = parsed.remark;
    if ($('#proxy-raw')) $('#proxy-raw').value = parsed.raw;
    if (!$('#proxy-name')?.value.trim() || $('#proxy-name').dataset.autoProxyName === 'true') {
      $('#proxy-name').value = parsed.name;
      $('#proxy-name').dataset.autoProxyName = 'true';
    }
    syncThemedSelects($('#proxy-dialog'));
  } catch (_) {}
};

['input', 'change'].forEach((evt) => {
  $('#proxy-host')?.addEventListener(evt, handleProxyHostChange);
});
$('#proxy-host')?.addEventListener('paste', () => {
  setTimeout(handleProxyHostChange, 0);
});
$('#proxy-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitter = event.submitter;
  if (submitter?.value === 'cancel') return $('#proxy-dialog').close('cancel');
  if (submitter && submitter.id !== 'proxy-dialog-save' && submitter.value !== 'default') return;
  try {
    const draft = readProxyForm();
    if (draft.id) await window.ops.proxyUpdate(draft);
    else await window.ops.proxyCreate(draft);
    $('#proxy-dialog').close();
    invalidateViewCache(['proxies', 'profiles']);
    await refreshProxies();
    toast(draft.id ? '代理已更新' : '代理已创建');
    log('Proxy', (draft.id ? '更新 ' : '新建 ') + (draft.name || draft.host));
  } catch (error) {
    toast('保存失败：' + error.message);
  }
});
$('#proxy-dialog')?.addEventListener('close', () => { editingProxyRecord = null; });

$('#profile-create-template')?.addEventListener('change', (event) => {
  const selectedId = event.target.value;
  if (!selectedId) return;
  const target = ui.profiles.find((p) => p.id === selectedId);
  if (!target) return;
  const targetStartUrl = target.startUrl || target.platform?.startUrl || target.advanced?.startUrls || '';
  const form = $('#profile-form');
  if (form?.elements?.startUrl) {
    form.elements.startUrl.value = targetStartUrl;
  }
  const startUrlInput = $('#profile-create-start-url');
  if (startUrlInput) {
    startUrlInput.value = targetStartUrl;
  }
  if (targetStartUrl) {
    const platformSelect = $('#profile-create-platform');
    if (platformSelect) {
      let matched = false;
      for (const opt of platformSelect.options) {
        if (opt.dataset.url && targetStartUrl.includes(opt.dataset.url.replace(/^https?:\/\/(www\.)?/, ''))) {
          platformSelect.value = opt.value;
          matched = true;
          break;
        }
      }
      if (!matched) platformSelect.value = 'other';
    }
    document.querySelectorAll('#profile-create-platform-chips .mini-chip').forEach((c) => {
      const chipUrl = c.dataset.url;
      if (chipUrl && targetStartUrl.includes(chipUrl.replace(/^https?:\/\/(www\.)?/, ''))) {
        c.classList.add('active');
      } else {
        c.classList.remove('active');
      }
    });
  }
  if (target.language) {
    const langSelect = $('#profile-create-language');
    if (langSelect) langSelect.value = target.language;
  }
  if (target.groupId) {
    const groupSelect = $('#profile-create-group');
    if (groupSelect) groupSelect.value = target.groupId;
  }
  if (target.networkMode === 'proxy' && target.proxy && !isDirectProxy(target.proxy)) {
    const modeProxy = document.querySelector('input[name="create-network"][value="proxy"]') || $('#create-network-proxy');
    if (modeProxy) {
      modeProxy.checked = true;
      modeProxy.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const proxyFields = $('#create-proxy-fields');
    if (proxyFields) proxyFields.hidden = false;
    const rawInput = $('#create-proxy-raw');
    if (rawInput) rawInput.value = target.proxy;
    const proxyInput = $('#create-proxy-input');
    if (proxyInput) proxyInput.value = target.proxy;
    try {
      const parsed = parseProxyInputForUi(target.proxy);
      if (parsed) {
        if ($('#create-proxy-type')) $('#create-proxy-type').value = parsed.protocol;
        if ($('#create-proxy-host')) $('#create-proxy-host').value = parsed.host;
        if ($('#create-proxy-port')) $('#create-proxy-port').value = parsed.port;
        if ($('#create-proxy-user')) $('#create-proxy-user').value = parsed.username;
        if ($('#create-proxy-password')) $('#create-proxy-password').value = parsed.password;
        if (proxyInput) proxyInput.value = parsed.raw || `${parsed.host}:${parsed.port}`;
      }
    } catch (_) {}
  } else {
    const modeDirect = document.querySelector('input[name="create-network"][value="direct"]') || $('#create-network-direct');
    if (modeDirect) {
      modeDirect.checked = true;
      modeDirect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const proxyFields = $('#create-proxy-fields');
    if (proxyFields) proxyFields.hidden = true;
  }
  syncThemedSelects($('#profile-dialog'));
  toast(tx('已沿用所选环境偏好设置'));
});

$('#batch-add-template')?.addEventListener('change', (event) => {
  const selectedId = event.target.value;
  if (!selectedId) return;
  const target = ui.profiles.find((p) => p.id === selectedId);
  if (!target) return;
  const targetStartUrl = target.startUrl || target.platform?.startUrl || target.advanced?.startUrls || '';
  if ($('#batch-add-start-url')) $('#batch-add-start-url').value = targetStartUrl;
  if (target.os && $('#batch-add-os')) $('#batch-add-os').value = target.os;
  const targetRes = (target.width && target.height) ? `${target.width}x${target.height}` : '';
  if (targetRes && $('#batch-add-resolution')) {
    let matched = false;
    for (const opt of $('#batch-add-resolution').options) {
      if (opt.value === targetRes) {
        $('#batch-add-resolution').value = targetRes;
        matched = true;
        break;
      }
    }
    if (!matched) {
      const newOpt = new Option(`${target.width} × ${target.height}`, targetRes, true, true);
      $('#batch-add-resolution').add(newOpt);
    }
  }
  if (target.language && $('#batch-add-language')) $('#batch-add-language').value = target.language;
  if (target.groupId && $('#batch-add-group')) $('#batch-add-group').value = target.groupId;
  if ($('#batch-add-block-images')) $('#batch-add-block-images').checked = Boolean(target.advanced?.blockImages);
  if ($('#batch-add-block-sound')) $('#batch-add-block-sound').checked = Boolean(target.advanced?.blockAudio);
  if ($('#batch-add-clear-cache')) $('#batch-add-clear-cache').checked = Boolean(target.advanced?.clearCacheOnStart);
  if ($('#batch-add-multi-open')) $('#batch-add-multi-open').checked = Boolean(target.advanced?.allowMultiOpen);
  if (targetStartUrl) {
    const platformSelect = $('#batch-add-platform');
    if (platformSelect) {
      let matched = false;
      for (const opt of platformSelect.options) {
        if (opt.dataset.url && targetStartUrl.includes(opt.dataset.url.replace(/^https?:\/\/(www\.)?/, ''))) {
          platformSelect.value = opt.value;
          matched = true;
          break;
        }
      }
      if (!matched) platformSelect.value = 'other';
    }
    document.querySelectorAll('#batch-add-platform-chips .mini-chip').forEach((c) => {
      const chipUrl = c.dataset.url;
      if (chipUrl && targetStartUrl.includes(chipUrl.replace(/^https?:\/\/(www\.)?/, ''))) {
        c.classList.add('active');
      } else {
        c.classList.remove('active');
      }
    });
  }
  syncThemedSelects($('#batch-add-dialog'));
  toast(tx('已沿用所选环境偏好设置'));
});

$('#create-proxy-raw')?.addEventListener('input', () => {
  const raw = $('#create-proxy-raw').value.trim();
  if (!raw) return;
  try {
    const parsed = parseProxyInputForUi(raw, $('#create-proxy-type')?.value || 'socks5');
    if (!parsed) return;
    if ($('#create-proxy-type')) $('#create-proxy-type').value = parsed.protocol;
    if ($('#create-proxy-host')) $('#create-proxy-host').value = parsed.host;
    if ($('#create-proxy-port')) $('#create-proxy-port').value = parsed.port;
    if ($('#create-proxy-user')) $('#create-proxy-user').value = parsed.username;
    if ($('#create-proxy-password')) $('#create-proxy-password').value = parsed.password;
    const input = $('#create-proxy-input') || document.querySelector('#profile-form input[name="proxy"]');
    if (input) input.value = parsed.raw;
    const library = $('#create-proxy-library');
    if (library) library.value = '';
    syncThemedSelects($('#profile-dialog'));
  } catch (_) {}
});

$('#create-proxy-host')?.addEventListener('input', () => {
  const value = $('#create-proxy-host').value.trim();
  if (!value || (!value.includes(':') && !value.includes('@') && !value.includes('/'))) return;
  try {
    const parsed = parseProxyInputForUi(value, $('#create-proxy-type')?.value || 'socks5');
    if (!parsed) return;
    if ($('#create-proxy-type')) $('#create-proxy-type').value = parsed.protocol;
    $('#create-proxy-host').value = parsed.host;
    if (parsed.port && $('#create-proxy-port')) $('#create-proxy-port').value = parsed.port;
    if (parsed.username && $('#create-proxy-user')) $('#create-proxy-user').value = parsed.username;
    if (parsed.password && $('#create-proxy-password')) $('#create-proxy-password').value = parsed.password;
    if ($('#create-proxy-raw')) $('#create-proxy-raw').value = parsed.raw;
    const input = $('#create-proxy-input') || document.querySelector('#profile-form input[name="proxy"]');
    if (input) input.value = parsed.raw;
    const library = $('#create-proxy-library');
    if (library) library.value = '';
    syncThemedSelects($('#profile-dialog'));
  } catch (_) {}
});

$('#editor-proxy-raw')?.addEventListener('input', () => {
  const raw = $('#editor-proxy-raw').value.trim();
  if (!raw) return;
  try {
    const parsed = parseProxyInputForUi(raw, $('#editor-proxy-type')?.value || 'socks5');
    if (!parsed) return;
    if ($('#editor-proxy-type')) $('#editor-proxy-type').value = parsed.protocol;
    if ($('#editor-proxy-host')) $('#editor-proxy-host').value = parsed.host;
    if ($('#editor-proxy-port')) $('#editor-proxy-port').value = parsed.port;
    if ($('#editor-proxy-user')) $('#editor-proxy-user').value = parsed.username;
    if ($('#editor-proxy-password')) $('#editor-proxy-password').value = parsed.password;
    const library = $('#editor-proxy-library');
    if (library) library.value = '';
    const status = $('#editor-proxy-library-status');
    if (status) status.textContent = '未关联代理库节点（使用快捷粘贴代理）';
    window.__editorProxyAuthTouched = true;
    syncThemedSelects($('#editor-proxy-fields'));
  } catch (_) {}
});

$('#editor-proxy-host')?.addEventListener('input', () => {
  const value = $('#editor-proxy-host').value.trim();
  if (!value || (!value.includes(':') && !value.includes('@') && !value.includes('/'))) return;
  try {
    const parsed = parseProxyInputForUi(value, $('#editor-proxy-type')?.value || 'socks5');
    if (!parsed) return;
    if ($('#editor-proxy-type')) $('#editor-proxy-type').value = parsed.protocol;
    $('#editor-proxy-host').value = parsed.host;
    if (parsed.port && $('#editor-proxy-port')) $('#editor-proxy-port').value = parsed.port;
    if (parsed.username && $('#editor-proxy-user')) {
      $('#editor-proxy-user').value = parsed.username;
      window.__editorProxyAuthTouched = true;
    }
    if (parsed.password && $('#editor-proxy-password')) {
      $('#editor-proxy-password').value = parsed.password;
      window.__editorProxyAuthTouched = true;
    }
    if ($('#editor-proxy-raw')) $('#editor-proxy-raw').value = parsed.raw;
    const library = $('#editor-proxy-library');
    if (library) library.value = '';
    const status = $('#editor-proxy-library-status');
    if (status) status.textContent = '未关联代理库节点（使用快捷粘贴代理）';
    syncThemedSelects($('#editor-proxy-fields'));
  } catch (_) {}
});

$('#editor-proxy-user')?.addEventListener('input', () => { window.__editorProxyAuthTouched = true; });
$('#editor-proxy-password')?.addEventListener('input', () => { window.__editorProxyAuthTouched = true; });

async function handleQuickPasteToInput(targetInputSelector) {
  try {
    let text = '';
    if (window.ops?.readClipboardText) {
      try { text = await window.ops.readClipboardText(); } catch (_) {}
    }
    if (!text && navigator.clipboard?.readText) {
      try { text = await navigator.clipboard.readText(); } catch (_) {}
    }
    text = String(text || '').trim();
    if (!text) {
      toast(tx('剪贴板为空'));
      return;
    }
    const input = $(targetInputSelector);
    if (input) {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      toast(tx('已粘贴并解析代理'));
    }
  } catch (err) {
    toast(tx('读取剪贴板失败：') + err.message);
  }
}

$('#proxy-raw-paste-btn')?.addEventListener('click', () => handleQuickPasteToInput('#proxy-raw'));
$('#create-proxy-raw-paste-btn')?.addEventListener('click', () => handleQuickPasteToInput('#create-proxy-raw'));
$('#editor-proxy-raw-paste-btn')?.addEventListener('click', () => handleQuickPasteToInput('#editor-proxy-raw'));
$('#editor-proxy-import-and-bind-btn')?.addEventListener('click', async () => {
  const rawInput = ($('#editor-proxy-raw')?.value || '').trim();
  const formProtocol = $('#editor-proxy-type')?.value || 'socks5';
  const formHost = ($('#editor-proxy-host')?.value || '').trim();
  const formPort = ($('#editor-proxy-port')?.value || '').trim();
  const formUser = $('#editor-proxy-user')?.value || '';
  const formPass = $('#editor-proxy-password')?.value || '';

  const fallbackRaw = formHost && formPort
    ? buildProxyUiValue({ protocol: formProtocol, host: formHost, port: formPort, username: formUser, password: formPass })
    : '';
  const targetRaw = rawInput || fallbackRaw;
  if (!targetRaw) return toast(tx('请先输入或快捷粘贴代理信息'));

  const parsed = parseProxyInputForUi(targetRaw, formProtocol);
  if (!parsed || !parsed.host || !parsed.port) return toast(tx('代理格式不正确，缺少主机或端口'));

  try {
    const current = ui.profiles.find((p) => p.id === editingProfileId) || {};
    const profNumber = displayProfileNumber(current) || '';
    const name = parsed.name || (profNumber ? `环境${profNumber}-代理` : `代理-${parsed.host}:${parsed.port}`);
    const created = await window.ops.proxyCreate({
      name,
      protocol: parsed.protocol || 'socks5',
      host: parsed.host,
      port: Number(parsed.port),
      username: parsed.username || '',
      password: parsed.password || '',
      raw: parsed.raw || targetRaw,
      remark: parsed.remark || (profNumber ? `由环境${profNumber}入库并绑定` : '快捷入库'),
      ipChannel: $('#editor-ip-channel')?.value || 'ip-api',
    });

    invalidateViewCache(['proxies', 'profiles']);
    await refreshProxies();
    if (created?.id) {
      applyProxyLibrarySelection('editor', created.id);
      if (editingProfileId) {
        const idx = ui.profiles.findIndex((p) => p.id === editingProfileId);
        if (idx >= 0) {
          ui.profiles[idx] = normalizeProxyAssociationForUi(ui.profiles[idx], created.id);
          save();
        }
      }
      toast(tx('代理已存入代理库并绑定当前环境'));
    }
  } catch (error) {
    toast(tx('入库并绑定失败：') + error.message);
  }
});

$('#create-proxy-input')?.addEventListener('input', () => {
  const val = $('#create-proxy-input').value.trim();
  if (!val) return;
  try {
    const parsed = parseProxyInputForUi(val, $('#create-proxy-type')?.value || 'socks5');
    if (!parsed) return;
    if ($('#create-proxy-type')) $('#create-proxy-type').value = parsed.protocol;
    if ($('#create-proxy-host')) $('#create-proxy-host').value = parsed.host;
    if ($('#create-proxy-port')) $('#create-proxy-port').value = parsed.port;
    if ($('#create-proxy-user')) $('#create-proxy-user').value = parsed.username;
    if ($('#create-proxy-password')) $('#create-proxy-password').value = parsed.password;
    if ($('#create-proxy-raw')) $('#create-proxy-raw').value = parsed.raw;
    syncThemedSelects($('#profile-dialog'));
  } catch (_) {}
});

$('#proxy-batch-import-btn')?.addEventListener('click', () => {
  $('#proxy-batch-import-text').value = '';
  syncThemedSelects($('#proxy-batch-import-dialog'));
  $('#proxy-batch-import-dialog')?.showModal();
});

$('#proxy-batch-import-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#proxy-batch-import-dialog').close('cancel');
  const text = $('#proxy-batch-import-text')?.value || '';
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//') && !l.startsWith('#'));
  if (!lines.length) return toast(tx('请输入要导入的代理'));
  const defaultProtocol = $('#proxy-batch-default-protocol')?.value || 'socks5';
  const ipChannel = $('#proxy-batch-ip-channel')?.value || 'ip-api';
  let successCount = 0;
  let failCount = 0;
  for (const line of lines) {
    try {
      const parsed = parseProxyInputForUi(line, defaultProtocol);
      if (!parsed || !parsed.host || !parsed.port) {
        failCount++;
        continue;
      }
      const draft = {
        name: parsed.name || `${parsed.protocol.toUpperCase()} ${parsed.host}:${parsed.port}`,
        protocol: parsed.protocol,
        ipChannel,
        host: parsed.host,
        port: Number(parsed.port),
        username: parsed.username || '',
        password: parsed.password || '',
        raw: parsed.raw,
        remark: parsed.remark || '',
      };
      await window.ops.proxyCreate(draft);
      successCount++;
    } catch (_) {
      failCount++;
    }
  }
  $('#proxy-batch-import-dialog').close();
  invalidateViewCache(['proxies', 'profiles']);
  await refreshProxies();
  toast(tx(`批量导入完成：成功 ${successCount} 个` + (failCount ? `，失败 ${failCount} 个` : '')));
  log('Proxy', `批量导入代理完成：${successCount} 成功，${failCount} 失败`);
});

let providerPreviewProxies = [];

$('#proxy-provider-import-btn')?.addEventListener('click', () => {
  if ($('#proxy-provider-url')) $('#proxy-provider-url').value = '';
  if ($('#proxy-provider-preview-box')) $('#proxy-provider-preview-box').style.display = 'none';
  if ($('#proxy-provider-preview-list')) $('#proxy-provider-preview-list').replaceChildren();
  if ($('#proxy-provider-submit')) $('#proxy-provider-submit').disabled = true;
  if ($('#proxy-provider-preview-summary')) $('#proxy-provider-preview-summary').textContent = '';
  providerPreviewProxies = [];
  syncThemedSelects($('#proxy-provider-dialog'));
  $('#proxy-provider-dialog')?.showModal();
});

$('#proxy-provider-template')?.addEventListener('change', () => {
  const isJson = $('#proxy-provider-template')?.value === 'json';
  const jsonOptions = $('#proxy-provider-json-options');
  if (jsonOptions) jsonOptions.style.display = isJson ? 'flex' : 'none';
});

$('#proxy-provider-select-all')?.addEventListener('change', (e) => {
  const checked = Boolean(e.target.checked);
  const boxes = document.querySelectorAll('#proxy-provider-preview-list input[type="checkbox"]');
  for (const b of boxes) b.checked = checked;
  const countEl = $('#proxy-provider-selected-count');
  if (countEl) countEl.textContent = checked ? `${boxes.length} / ${boxes.length}` : '0 / ' + boxes.length;
  if ($('#proxy-provider-submit')) $('#proxy-provider-submit').disabled = !checked;
});

$('#proxy-provider-fetch-btn')?.addEventListener('click', async () => {
  const url = ($('#proxy-provider-url')?.value || '').trim();
  if (!url) return toast(tx('请输入提取 URL'));
  if (!/^https?:\/\//i.test(url)) return toast(tx('提取 URL 必须以 http:// 或 https:// 开头'));

  toast(tx('正在从供应商 API 提取代理…'));
  const btn = $('#proxy-provider-fetch-btn');
  if (btn) btn.disabled = true;
  try {
    const template = $('#proxy-provider-template')?.value || 'auto';
    const protocol = $('#proxy-provider-default-protocol')?.value || 'socks5';
    const fieldMapping = {};
    const endpointFields = ($('#proxy-provider-fields-endpoint')?.value || '').split(',').map((s) => s.trim());
    if (endpointFields[0]) fieldMapping.ip = endpointFields[0];
    if (endpointFields[1]) fieldMapping.port = endpointFields[1];
    const authFields = ($('#proxy-provider-fields-auth')?.value || '').split(',').map((s) => s.trim());
    if (authFields[0]) fieldMapping.user = authFields[0];
    if (authFields[1]) fieldMapping.pass = authFields[1];

    let deduped = [];
    if (typeof window.ops?.fetchProviderProxies === 'function' || typeof window.ops?.proxyProviderFetch === 'function') {
      const fn = window.ops.fetchProviderProxies || window.ops.proxyProviderFetch;
      const result = await fn({
        url,
        template,
        protocol,
        fieldMapping,
      });
      deduped = Array.isArray(result?.proxies) ? result.proxies : [];
    }

    providerPreviewProxies = deduped;
    if (!deduped.length) {
      toast(tx('未解析到有效代理，请检查 URL 或模板设置'));
      return;
    }

    const previewList = $('#proxy-provider-preview-list');
    if (previewList) {
      previewList.replaceChildren();
      for (let i = 0; i < deduped.length; i++) {
        const item = deduped[i];
        const row = document.createElement('label');
        row.className = 'check-row';
        row.style.fontSize = '12px';
        row.style.margin = '2px 0';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.dataset.providerIdx = String(i);
        cb.addEventListener('change', () => {
          const checked = document.querySelectorAll('#proxy-provider-preview-list input[type="checkbox"]:checked').length;
          const countEl = $('#proxy-provider-selected-count');
          if (countEl) countEl.textContent = `${checked} / ${deduped.length}`;
          if ($('#proxy-provider-submit')) $('#proxy-provider-submit').disabled = checked === 0;
        });
        row.append(cb, document.createTextNode(` ${item.protocol.toUpperCase()} ${item.host}:${item.port}${item.username ? ' (' + item.username + ')' : ''}`));
        previewList.append(row);
      }
    }
    if ($('#proxy-provider-preview-box')) $('#proxy-provider-preview-box').style.display = 'block';
    if ($('#proxy-provider-selected-count')) $('#proxy-provider-selected-count').textContent = `${deduped.length} / ${deduped.length}`;
    if ($('#proxy-provider-preview-summary')) $('#proxy-provider-preview-summary').textContent = tx('提取成功，已解析 ') + deduped.length + tx(' 条代理，请勾选后导入');
    if ($('#proxy-provider-submit')) $('#proxy-provider-submit').disabled = false;
    toast(tx('提取成功，已解析 ') + deduped.length + tx(' 条代理'));
  } catch (err) {
    toast(tx('提取失败：') + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('#proxy-provider-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#proxy-provider-dialog')?.close('cancel');
  const checkedBoxes = document.querySelectorAll('#proxy-provider-preview-list input[type="checkbox"]:checked');
  if (!checkedBoxes.length) return toast(tx('请勾选要导入的代理'));

  let successCount = 0;
  let failCount = 0;
  for (const box of checkedBoxes) {
    const idx = Number(box.dataset.providerIdx);
    const item = providerPreviewProxies[idx];
    if (!item) continue;
    try {
      const draft = {
        name: item.name || `${item.protocol.toUpperCase()} ${item.host}:${item.port}`,
        protocol: item.protocol,
        ipChannel: 'ip-api',
        host: item.host,
        port: Number(item.port),
        username: item.username || '',
        password: item.password || '',
        raw: item.raw,
        remark: item.remark || tx('从供应商 API 导入'),
      };
      await window.ops.proxyCreate(draft);
      successCount++;
    } catch (_) {
      failCount++;
    }
  }
  $('#proxy-provider-dialog')?.close();
  invalidateViewCache(['proxies', 'profiles']);
  await refreshProxies();
  toast(tx('已成功导入 ') + successCount + tx(' 条代理') + (failCount ? ` · 失败 ${failCount}` : ''));
  log('Proxy', `从供应商 API 导入代理完成：${successCount} 成功，${failCount} 失败`);
});

document.addEventListener('click', async (event) => {
  const install = event.target.closest('[data-store-install]');
  if (!install) return;
  const url = install.dataset.storeInstall;
  if (!url) return;
  try {
    toast(tx('正在从 Chrome 应用商店安装…'));
    const ids = ui.profiles.map((item) => item.id);
    const result = await window.ops.addExtensionStore(url.includes('://') ? url : `https://chromewebstore.google.com/detail/${url}`, ids, true);
    invalidateViewCache(['extensions', 'profiles', 'sync']);
    await refreshExtensions();
    await refreshStatus();
    await refreshSessions();
    toast(tx(`已安装 ${result.extension?.name || '扩展'}`));
    log('Extension', `推荐安装 ${result.extension?.name || url}`);
  } catch (error) {
    toast('安装失败：' + error.message);
    log('Error', error.message);
  }
});
$('#assign-extension').addEventListener('click', (event) => { event.preventDefault(); applyAssignment(true); }); $('#unassign-extension').addEventListener('click', (event) => { event.preventDefault(); applyAssignment(false); });
$('#refresh-sessions').addEventListener('click', refreshSessions);
$('#start-sync').addEventListener('click', () => { invalidateViewCache('sync'); return runSyncAction('\u542f\u52a8\u540c\u6b65', () => window.ops.startSync(selectedSessionIds(2))); });
$('#stop-sync').addEventListener('click', () => { invalidateViewCache('sync'); return runSyncAction('\u505c\u6b62\u540c\u6b65', () => window.ops.stopSync()); });
$('#restart-sync').addEventListener('click', () => { invalidateViewCache('sync'); return runSyncAction('\u91cd\u542f\u540c\u6b65', () => window.ops.restartSync()); });
async function sendSameText() { const [delayMin, delayMax] = textDelayRange(); return runSyncAction('\u6587\u672c\u8f93\u5165', () => window.ops.textAction(selectedSessionIds(), 'insert', $('#sync-text').value, delayMin, delayMax)); }
async function sendRandomNumbers() {
  let ids; try { ids = specifiedTextSessionIds(); } catch (error) { return toast(error.message); }
  let min = Number($('#random-number-min').value), max = Number($('#random-number-max').value); if (!Number.isFinite(min) || !Number.isFinite(max)) return toast('\u8bf7\u8f93\u5165\u6709\u6548\u7684\u6570\u5b57\u8303\u56f4'); if (max < min) [min, max] = [max, min];
  const decimals = Math.max((String($('#random-number-min').value).split('.')[1] || '').length, (String($('#random-number-max').value).split('.')[1] || '').length);
  const texts = ids.map(() => (min + Math.random() * (max - min)).toFixed(Math.min(8, decimals)));
  const [delayMin, delayMax] = textDelayRange(); return runSyncAction('\u968f\u673a\u6570\u5b57\u8f93\u5165', () => window.ops.batchTextAction(ids, texts, delayMin, delayMax));
}
$('#send-text').addEventListener('click', sendSameText);
$('#send-random-number').addEventListener('click', sendRandomNumbers);
$('#sync-settings-button').addEventListener('click', () => { fillSyncSettingsForm(); $('#sync-settings-dialog').showModal(); });
$('#sync-settings-form').addEventListener('submit', async (event) => { event.preventDefault(); if (event.submitter?.value === 'cancel') return $('#sync-settings-dialog').close('cancel'); await applySyncSettings(syncSettingsFromForm(), true); $('#sync-settings-dialog').close(); });
$('#delay-input').addEventListener('change', () => applySyncSettings({ ...syncSettings, delayInput: $('#delay-input').checked }));
$('#delay-click').addEventListener('change', () => applySyncSettings({ ...syncSettings, delayClick: $('#delay-click').checked }));
$('#clear-text').addEventListener('click', () => runSyncAction('清空内容', () => window.ops.textAction(selectedSessionIds(), 'clear', '', 0, 0)));
$('#add-specified-text-group').addEventListener('click', () => {
  if (specifiedTextGroups.length >= SPECIFIED_TEXT_GROUP_LIMIT) return toast('\u6700\u591a\u6dfb\u52a0 ' + SPECIFIED_TEXT_GROUP_LIMIT + ' \u4e2a\u6587\u672c\u7ec4');
  specifiedTextGroups.push(createSpecifiedTextGroup(specifiedTextGroups.length)); saveSpecifiedTextGroups(); renderSpecifiedTextGroups();
});
$('#specified-text-groups').addEventListener('input', (event) => {
  const id = event.target.dataset.specifiedText; if (!id) return;
  const group = specifiedTextGroups.find((item) => item.id === id); if (!group) return;
  group.text = event.target.value.slice(0, 500000); group.cursor = Math.min(group.cursor, Math.max(0, specifiedTextItems(group.text).length - 1)); saveSpecifiedTextGroups();
  const counter = document.querySelector('[data-specified-count="' + id + '"]'); if (counter) counter.textContent = specifiedTextItems(group.text).length + ' \u6761\u6587\u672c';
});
$('#specified-text-groups').addEventListener('change', (event) => {
  const id = event.target.dataset.specifiedMode; if (!id) return;
  const group = specifiedTextGroups.find((item) => item.id === id); if (!group) return;
  group.mode = event.target.value === 'random' ? 'random' : 'sequence'; group.cursor = 0; saveSpecifiedTextGroups();
});
$('#specified-text-groups').addEventListener('click', (event) => {
  const send = event.target.closest('[data-specified-send]'); if (send) return sendSpecifiedTextGroup(send.dataset.specifiedSend);
  const remove = event.target.closest('[data-specified-remove]'); if (!remove || specifiedTextGroups.length <= 1) return;
  specifiedTextGroups = specifiedTextGroups.filter((item) => item.id !== remove.dataset.specifiedRemove); saveSpecifiedTextGroups(); renderSpecifiedTextGroups();
});
$('#new-tab').addEventListener('click', () => runSyncAction('新建标签页', () => window.ops.tabAction(selectedSessionIds(), 'new', { url: normalizeUrl($('#tab-url').value) })));
$('#navigate-tab').addEventListener('click', () => runSyncAction('批量导航', () => window.ops.tabAction(selectedSessionIds(), 'navigate', { url: normalizeUrl($('#tab-url').value) })));
$('#reload-tab').addEventListener('click', () => runSyncAction('刷新标签页', () => window.ops.tabAction(selectedSessionIds(), 'reload', {})));
$('#close-tab').addEventListener('click', () => runSyncAction('关闭标签页', () => window.ops.tabAction(selectedSessionIds(), 'close', {})));
$('#sync-tabs').addEventListener('click', () => runSyncAction('同步标签页', () => window.ops.tabAction(selectedSessionIds(2), 'sync', {})));
$('#clear-logs').addEventListener('click', () => { ui.logs = []; save(); renderLogs(); });
$('#choose-profile-storage').addEventListener('click', chooseProfileStorage);
$('#reset-profile-storage').addEventListener('click', resetProfileStorage);
$('#open-profile-storage').addEventListener('click', async () => { try { await window.ops.openProfileStorage(); } catch (error) { toast(error.message); log('Error', error.message); } });

const externalProfileEventVersions = new Map();
window.ops.onEvent(async (value) => {
  if (value?.type === 'app-update-progress') {
    appUpdateState.progress = value;
    renderAppUpdateState();
  }
  if (value?.type === 'app-update-status') {
    applyVersionTrafficLight(value);
  }
  if (value?.type === 'proxy-speed-progress') handleProxySpeedProgress(value);
  if (value?.type === 'profile-start-progress' && value.id) {
    if (value.error) {
      clearStartingProgress(value.id);
      // Covers starts the UI did not trigger (Local API, MCP, RPA, restarts) as well.
      notifyStartFailure(value.id, value.message, value.stage);
    } else if (value.starting === false) {
      clearStartingProgress(value.id);
    } else {
      setStartingProgress(value.id, value);
    }
    // ~8 progress events fire per launch; coalesce to one render per frame.
    scheduleRenderProfiles();
  }
  if (value.type === 'status') {
    // Only terminal status clears the start bar. Intermediate emits (e.g. extensions-reconcile-skipped)
    // also set running:true and must not wipe progress mid-launch.
    if (value.id && value.running === false) clearStartingProgress(value.id);
    if (value.id && value.running === true && !value.action) clearStartingProgress(value.id);
    if (value.id && value.running === true) startFailures.delete(value.id);
    // Coalesce fetch+render: a batch start/stop fires many status events; without this each
    // one did 2 IPC round-trips + 2 full table rebuilds. The log() below only reads `value`.
    scheduleStatusRefresh();
    scheduleSessionRefresh();
    if (value.action === 'extensions-reconcile-skipped' && value.message) {
      // Informative only — openbrowser-148 lacks Extensions CDP; --load-extension still works.
      log('Browser', value.message);
    } else if (value.running === false && value.id) {
      const profile = ui.profiles.find((item) => item.id === value.id);
      const num = profile ? displayProfileNumber(profile) : value.id;
      if (value.reason && value.reason !== 'stop') {
        log('Browser', `环境 ${num} 已关闭（窗口退出）`);
      }
    } else if (value.message && value.action) {
      log('Browser', value.message);
    }
  }
  if (value.type === 'profile-closed' && value.profile?.id) {
    // Keep renderer UI state aligned with engine cookie snapshot after close
    const idx = ui.profiles.findIndex((p) => p.id === value.profile.id);
    if (idx >= 0) {
      const next = { ...ui.profiles[idx], ...value.profile };
      if (value.profile.cookies != null) next.cookies = value.profile.cookies;
      next.updatedAt = value.profile.updatedAt || new Date().toISOString();
      ui.profiles[idx] = normalizeProfileSettings(next);
      save();
      if (editingProfileId === value.profile.id) {
        editorSet('#editor-cookies', (() => {
          try { return next.cookies ? JSON.stringify(JSON.parse(next.cookies), null, 2) : ''; }
          catch (_) { return next.cookies || ''; }
        })());
      }
    }
  }
  if (value.type === 'profiles' && value.action === 'api-upsert' && Array.isArray(value.ids)) {
    for (const id of value.ids) {
      const version = (externalProfileEventVersions.get(id) || 0) + 1;
      externalProfileEventVersions.set(id, version);
      try {
        const profile = await window.ops.getProfile(id);
        if (!profile || externalProfileEventVersions.get(id) !== version) continue;
        const index = ui.profiles.findIndex((item) => item.id === id);
        const normalized = normalizeProfileSettings(profile);
        if (index < 0) ui.profiles.push(normalized);
        else ui.profiles[index] = normalized;
      } catch (error) {
        console.warn('[ProfileSync] Failed to refresh profile:', error.message);
      }
    }
    save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    invalidateAndRefreshProfiles();
    scheduleStatusRefresh();
  }
  if (value.type === 'profiles' && value.action === 'delete' && Array.isArray(value.ids) && value.ids.length) {
    const deletedSet = new Set(value.ids);
    const prevLen = ui.profiles.length;
    ui.profiles = ui.profiles.filter((item) => !deletedSet.has(item.id));
    for (const id of value.ids) {
      externalProfileEventVersions.set(id, (externalProfileEventVersions.get(id) || 0) + 1);
      selectedProfiles.delete(id);
      selectedSessions.delete(id);
    }
    if (!ui.profiles.length) ui.nextProfileNumber = 1;
    if (ui.profiles.length !== prevLen) save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    invalidateAndRefreshProfiles();
    scheduleStatusRefresh();
    scheduleSessionRefresh();
  }
  if (value.type === 'extensions') await refreshExtensions();
  if (value.type === 'platform-preflight' && Array.isArray(value.warnings)) {
    for (const w of value.warnings) {
      log(w.level === 'error' ? 'Error' : 'Platform', `${w.message}${w.hint ? ' — ' + w.hint : ''}`);
    }
    const blocker = value.warnings.find((w) => w.level === 'error');
    if (blocker) toast(blocker.message);
  }
  if (value.type === 'storage-settings') updateProfileStorageDisplay(value.profileRoot);
  if (value.type === 'sync-settings' && value.settings) { syncSettings = normalizeSyncSettings(value.settings); fillSyncSettingsForm(); }
  if (value.type === 'text-shortcut') {
    if (value.action === 'random-number') sendRandomNumbers();
    else if (value.action === 'same-text') sendSameText();
    else if (value.action === 'specified-text' && specifiedTextGroups[0]) sendSpecifiedTextGroup(specifiedTextGroups[0].id);
  }
  if (value.type === 'sync-state') {
    const wasActive = syncState.active;
    const selected = value.selected || [];
    // An idle selection echo can arrive after the next click. It is already applied locally.
    if (!wasActive && !value.active && value.reason === 'selection') return;
    if (!syncHealth.recovering && wasActive === value.active && syncState.master === value.master &&
        selected.length === syncState.selected.length && selected.every((id, i) => id === syncState.selected[i])) return;
    syncState = { active: value.active, master: value.master, selected };
    selectedSessions = new Set(selected);
    preferredMasterId = value.master || selected[0] || null;
    if (value.active) syncHealth.recovering = false;
    else syncHealth = { queueDepth: 0, coalesced: 0, dropped: 0, lastLatencyMs: 0, recovering: false };
    renderSessionSelection();
    if (wasActive !== value.active) log('Sync', value.active ? '同步已启动' : '同步已停止');
  }
  if (value.type === 'sync-health') {
    syncHealth = { ...syncHealth, ...value, recovering: false };
    // Throttle status paints — health events can fire ~1Hz while syncing.
    if (!window.__syncHealthPaintTimer) {
      window.__syncHealthPaintTimer = setTimeout(() => {
        window.__syncHealthPaintTimer = null;
        renderSyncState();
      }, 400);
    }
  }
  if (value.type === 'sync-recovering') { syncHealth.recovering = true; renderSyncState(); log('Sync', `输入桥自动恢复，第 ${value.attempt} 次`); }
  if (value.type === 'native-input' && value.active) { syncHealth.recovering = false; renderSyncState(); }
  if (value.type === 'sync-error') { toast(value.message); log('Error', value.message); }
  if (value.type === 'sync-disconnected') { toast(value.message); log('Sync', value.message); }
});

const _uaMismatchToastAt = new Map();
window.ops.onEvent((value) => {
  if (value?.type === 'ua-kernel-version-mismatch') {
    const profileId = value.id || value.profileId || 'default';
    const now = Date.now();
    const last = _uaMismatchToastAt.get(profileId) || 0;
    const msg = tx(`环境 ${profileId} 的 UA Chrome 主版本 (${value.uaMajor}) 与内核主版本 (${value.kernelMajor}) 不一致`);
    log('SecurityWarn', msg);
    if (now - last > 5000) {
      _uaMismatchToastAt.set(profileId, now);
      toast(msg);
    }
  }
  if (value.type === 'proxy-error' || value.type === 'proxy-warn') {
    const profile = ui.profiles.find((item) => item.id === value.id);
    const msg = String(value.message || '');
    const message = '环境 ' + displayProfileNumber(profile || { id: value.id }) + '：' + msg;
    if (/出口信息检测失败（语言\/时区可能回退）|本地出口信息暂不可用|Direct exit lookup|本地出口查询失败/.test(msg)) {
      log('ProxyWarn', message);
      return;
    }
    if (value.type === 'proxy-error') toast(message);
    log(value.type === 'proxy-error' ? 'Proxy' : 'ProxyWarn', message);
  }
});

function updateProfileStorageDisplay(profileRoot) {
  const value = String(profileRoot || '');
  const current = $('#profile-storage-path'); if (current) current.textContent = value;
  const runtimeValue = document.querySelector('[data-runtime-key="Profile root"]'); if (runtimeValue) runtimeValue.textContent = value;
}

function updateLocalApiEndpointDisplay(info) {
  const endpointEl = document.getElementById('local-api-status-endpoint');
  if (!endpointEl) return;
  const port = info?.apiPort || info?.localApiPort || info?.port;
  if (port) {
    endpointEl.textContent = `127.0.0.1:${port}`;
  } else if (!window.__uiAuditCalls && typeof window.ops?.localApiInfo === 'function') {
    window.ops.localApiInfo().then((apiInfo) => {
      if (apiInfo?.port) endpointEl.textContent = `127.0.0.1:${apiInfo.port}`;
    }).catch(() => {});
  }
}

function renderRuntimeInfo(info) {
  const runtime = $('#runtime-info'); runtime.replaceChildren();
  const rows = [
    [t('system.runtime'), info.appVersion],
    [t('system.cdp'), info.chrome],
    [t('system.storage.current'), info.profileRoot],
  ];
  for (const [key, value] of rows) {
    const row = document.createElement('div'); const output = element('dd', '', value); output.dataset.runtimeKey = key;
    row.append(element('dt', '', key), output); runtime.append(row);
  }
  updateProfileStorageDisplay(info.profileRoot);
  updateLocalApiEndpointDisplay(info);
}

async function chooseProfileStorage() {
  const button = $('#choose-profile-storage'); button.disabled = true;
  try {
    const result = await window.ops.chooseProfileStorage(); if (result.canceled) return;
    updateProfileStorageDisplay(result.profileRoot); log('System', '\u73af\u5883\u6570\u636e\u4f4d\u7f6e\u5df2\u66f4\u6539\u4e3a ' + result.profileRoot); toast('\u73af\u5883\u6570\u636e\u4f4d\u7f6e\u5df2\u66f4\u6539\uff0c\u4e0b\u6b21\u542f\u52a8\u73af\u5883\u65f6\u751f\u6548');
  } catch (error) { toast(error.message); log('Error', error.message); } finally { button.disabled = false; }
}

async function resetProfileStorage() {
  const button = $('#reset-profile-storage'); button.disabled = true;
  try {
    const result = await window.ops.resetProfileStorage(); updateProfileStorageDisplay(result.profileRoot); log('System', '\u73af\u5883\u6570\u636e\u4f4d\u7f6e\u5df2\u6062\u590d\u9ed8\u8ba4'); toast('\u5df2\u6062\u590d\u9ed8\u8ba4\u6570\u636e\u4f4d\u7f6e');
  } catch (error) { toast(error.message); log('Error', error.message); } finally { button.disabled = false; }
}
function updateEngineBadge(info) {
  const badge = $('#engine-badge');
  if (!badge) return;
  const browsers = Array.isArray(info?.browsers) ? info.browsers : [];
  const ready = browsers.length > 0;
  const names = browsers.map((item) => item.name || item.path || '').filter(Boolean);
  badge.classList.remove('engine-badge-checking', 'engine-badge-ok', 'engine-badge-missing');
  badge.classList.add(ready ? 'engine-badge-ok' : 'engine-badge-missing');
  const text = badge.querySelector('.engine-badge-text');
  if (text) text.textContent = ready ? t('header.browserReady') : t('header.browserMissing');
  badge.title = ready
    ? (names.length ? names.join(' · ') : t('header.browserReadyTitle'))
    : t('header.browserMissingTitle');
  badge.setAttribute('aria-label', badge.title);
}

async function loadInstalledKernelVersion() {
  if (typeof window.ops?.kernelStatus !== 'function') return;
  try {
    const status = await window.ops.kernelStatus();
    const version = String(status?.kernel?.version || '');
    if (version && version !== installedKernelVersion) {
      installedKernelVersion = version;
      scheduleRenderProfiles();
    }
  } catch (_) {}
}

async function initialize() {
  refreshLocaleChrome();
  loadInstalledKernelVersion();
  const info = await window.ops.getInfo();
  const appVersion = document.getElementById('app-version');
  if (appVersion && info?.appVersion) appVersion.textContent = `v${info.appVersion}`;
  applyVersionTrafficLight({ light: 'checking', currentVersion: info?.appVersion });
  // Backend also pushes app-update-status after startup delay; this primes the light immediately.
  updateEngineBadge(info);
  renderRuntimeInfo(info);
  const closeActionCard = document.getElementById('close-action-card');
  if (closeActionCard) {
    if (info?.platform === 'darwin') {
      closeActionCard.hidden = true;
    }
    const currentAction = info?.closeAction || 'tray';
    const radio = closeActionCard.querySelector(`input[name="close-action-radio"][value="${currentAction}"]`);
    if (radio) radio.checked = true;
    closeActionCard.querySelectorAll('input[name="close-action-radio"]').forEach((input) => {
      input.addEventListener('change', async () => {
        try {
          await window.ops.setCloseAction(input.value);
          toast(tx('关闭窗口设置已更新'));
        } catch (e) {
          toast('设置失败：' + e.message);
        }
      });
    });
  }
  syncState = await window.ops.getSyncState();
  preferredMasterId = syncState.master || syncState.selected?.[0] || null;
  selectedSessions = new Set(syncState.selected || []);
  await applySyncSettings(syncSettings); fillSyncSettingsForm();
  ui.profiles = ui.profiles.map((item) => ({ ...item, browser: 'Google Chrome' }));
  await refreshProxies().catch(() => {});
  const hasRealBackend = typeof window.ops?.queryProfiles === 'function' && !window.__uiAuditCalls;
  let engineStatus = [];
  // Merge secrets already loaded in main process (not stored in localStorage).
  try {
    engineStatus = await window.ops.profileStatus();
    if (Array.isArray(engineStatus) && engineStatus.length) {
      const byId = new Map(engineStatus.map((item) => [item.id, item]));
      // Authoritative base is remote from main-process SQLite; never overwrite privacy/advanced/userAgent/os/width/height/title/platform with trimmed local!
      ui.profiles = ui.profiles.filter((local) => byId.has(local.id)).map((local) => {
        const remote = byId.get(local.id);
        if (!remote) return local;
        let mergedProxy = mergeRemoteProxy(local.proxy, remote.proxy);
        const resolvedProxyId = remote.proxyId || local.proxyId;
        if (resolvedProxyId && !proxyHasCredentials(mergedProxy)) {
          const libItem = proxyLibraryItem(resolvedProxyId);
          if (libItem) {
            const fullProxy = parseProxyInputForUi(libItem, libItem.protocol || 'socks5')?.raw;
            if (fullProxy && proxyHasCredentials(fullProxy)) mergedProxy = fullProxy;
          }
        }
        return normalizeProfileSettings({
          ...remote,
          proxyId: resolvedProxyId || null,
          cookies: remote.cookies || local.cookies || '',
          proxy: mergedProxy,
          platform: {
            ...(remote.platform || {}),
            password: remote.platform?.password || local.platform?.password || '',
            totpSecret: remote.platform?.totpSecret || local.platform?.totpSecret || '',
          },
        });
      });
      // Engine-only profiles (restored from disk) not yet in UI list
      for (const remote of engineStatus) {
        if (!ui.profiles.some((item) => item.id === remote.id)) {
          ui.profiles.push(normalizeProfileSettings(remote));
        }
      }
    }
  } catch (_) {}
  save();
  if (hasRealBackend) {
    engineProfiles = Array.isArray(engineStatus) ? engineStatus : [];
  } else {
    engineProfiles = await window.ops.syncProfiles(ui.profiles);
  }
  await refreshExtensions();
  refreshSessions();
  invalidateAndRefreshProfiles({ resetScroll: true });
  log('System', readyBrowserLog(info));
  switchView(document.querySelector('.view.active')?.id?.replace(/^view-/, '') || 'profiles');
}
function readyBrowserLog(info) {
  const n = Array.isArray(info?.browsers) ? info.browsers.length : 0;
  return n > 0 ? `引擎启动 · ${n} 个浏览器可用` : '引擎启动 · 未找到浏览器';
}
initialize().catch((error) => {
  updateEngineBadge({ browsers: [] });
  log('Error', error.message);
  toast(error.message);
});


function parseCsvLine(line) {
  const values = []; let current = ''; let quoted = false;
  for (let index = 0; index < line.length; index += 1) { const char = line[index]; if (char === '"' && line[index + 1] === '"') { current += '"'; index += 1; } else if (char === '"') quoted = !quoted; else if (char === ',' && !quoted) { values.push(current.trim()); current = ''; } else current += char; }
  values.push(current.trim()); return values;
}

function parseImportedProfiles(text, extension) {
  if (extension === 'json') { const values = JSON.parse(text); if (!Array.isArray(values)) throw new Error('\u5bfc\u5165 JSON \u5fc5\u987b\u662f\u6570\u7ec4'); return values; }
  const lines = text.split(/\r?\n/).filter((line) => line.trim()); if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((item) => item.toLowerCase());
  return lines.slice(1).map((line, row) => { const values = parseCsvLine(line); const item = Object.fromEntries(headers.map((key, index) => [key, values[index] || ''])); return { id: item.id || 'env-import-' + Date.now().toString(36) + '-' + row, name: item.name || item.id || 'Imported ' + (row + 1), browser: item.browser || 'Google Chrome', language: item.language || 'en-US', proxy: item.proxy || item.ip || 'Direct', proxyType: item.proxytype || '', exitIp: item.ip || '', exitCountryCode: item.countrycode || '', tag: item.tag || item.group || 'Imported', os: 'Windows', location: item.location || 'Local' }; });
}

$('#batch-import').addEventListener('click', () => $('#batch-import-file').click());
$('#batch-import-file').addEventListener('change', async (event) => {
  const file = event.target.files[0]; if (!file) return;
  const previousLength = ui.profiles.length; const previousNext = ui.nextProfileNumber;
  try {
    const extension = file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv'; const imported = parseImportedProfiles(await file.text(), extension);
    const start = await resolveNextProfileNumber(); const used = new Set(ui.profiles.map((item) => item.id));
    const normalized = imported.map((item, index) => { const number = start + index; const id = createInternalProfileId(number, used); used.add(id); return { id, number, name: String(number), browser: 'Google Chrome', language: String(item.language || 'en-US'), proxy: String(item.proxy || item.ip || 'Direct'), proxyType: String(item.proxyType || item.proxytype || ''), exitIp: String(item.exitIp || item.ip || ''), exitCountryCode: String(item.exitCountryCode || item.countrycode || ''), tag: String(item.tag || item.group || 'Imported'), os: 'Windows', location: String(item.location || 'Local') }; });
    const useIncrementalSave = typeof window.ops?.saveProfile === 'function' && !window.__uiAuditCalls;
    if (useIncrementalSave) {
      for (const p of normalized) await window.ops.saveProfile(p);
    } else {
      ui.profiles.push(...normalized);
      engineProfiles = await window.ops.syncProfiles(ui.profiles);
    }
    ui.nextProfileNumber = start + normalized.length; save(); invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']); invalidateAndRefreshProfiles(); log('Import', '\u6279\u91cf\u5bfc\u5165 ' + normalized.length + ' \u4e2a\u73af\u5883'); toast('\u5df2\u5bfc\u5165 ' + normalized.length + ' \u4e2a\u73af\u5883');
  } catch (error) { ui.profiles = ui.profiles.slice(0, previousLength); ui.nextProfileNumber = previousNext; save(); toast('\u5bfc\u5165\u5931\u8d25\uff1a' + error.message); }
  event.target.value = '';
});

async function applySelectedNetworkMode(mode, { proxies = null, restart = true } = {}) {
  const ids = [...selectedProfiles];
  if (!ids.length) throw new Error(tx('请先选择环境'));
  const direct = mode === 'direct';
  if (!direct && (!proxies || proxies.length !== ids.length)) throw new Error(tx('代理数量必须与所选环境数量一致'));

  const status = await window.ops.profileStatus();
  const runningBefore = new Set(status.filter((item) => item.running && ids.includes(item.id)).map((item) => item.id));
  if (restart) for (const id of runningBefore) await window.ops.stopProfile(id);

  if (typeof window.ops?.batchPatchProfiles === 'function' && !window.__uiAuditCalls) {
    if (direct) {
      await window.ops.batchPatchProfiles({ ids, networkMode: 'direct', proxy: 'Direct', proxyId: null });
    } else {
      for (let i = 0; i < ids.length; i += 1) {
        await window.ops.batchPatchProfiles({ ids: [ids[i]], networkMode: 'proxy', proxy: proxies[i] });
      }
    }
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    if (restart) for (const id of runningBefore) {
      let profile = ui.profiles.find((item) => item.id === id);
      if (!profile && typeof window.ops?.getProfile === 'function') {
        try { profile = await window.ops.getProfile(id); } catch (_) {}
      }
      if (profile) await restartAfterNetworkChange(profile);
    }
    await refreshStatus(); await refreshSessions(); invalidateAndRefreshProfiles();
    return { count: ids.length, direct };
  }

  const profiles = ids.map((id) => ui.profiles.find((profile) => profile.id === id)).filter(Boolean);
  let list; let verified;
  if (direct) {
    list = profiles.map(() => 'Direct');
    verified = profiles.map(() => null);
  } else {
    list = proxies;
    verified = await verifyProxyAssignments(profiles, list);
  }
  profiles.forEach((profile, index) => {
    profile.proxy = list[index];
    const result = verified[index];
    if (result) {
      profile.exitIp = result.ip; profile.exitCountryCode = result.countryCode; profile.exitTimezone = result.timezone || '';
      profile.exitLatitude = result.latitude; profile.exitLongitude = result.longitude; profile.exitCheckedAt = result.checkedAt;
    } else {
      delete profile.exitIp; delete profile.exitCountryCode; delete profile.exitTimezone;
      delete profile.exitLatitude; delete profile.exitLongitude; delete profile.exitCheckedAt;
    }
  });
  save();
  invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
  engineProfiles = await window.ops.syncProfiles(ui.profiles);
  if (restart) for (const id of runningBefore) {
    const profile = ui.profiles.find((item) => item.id === id);
    if (profile) await restartAfterNetworkChange(profile);
  }
  await refreshStatus(); await refreshSessions(); invalidateAndRefreshProfiles();
  return { count: ids.length, direct };
}

// A failed restart must not abort the loop: the remaining profiles were already stopped.
async function restartAfterNetworkChange(profile) {
  try {
    await window.ops.startProfile(profile);
    startFailures.delete(profile.id);
  } catch (error) {
    notifyStartFailure(profile.id, error, error?.stage);
  }
}

$('#batch-set-direct')?.addEventListener('click', async () => {
  if (!selectedProfiles.size) return toast(tx('请先选择环境'));
  try {
    const result = await applySelectedNetworkMode('direct', { restart: true });
    log('Batch', '批量设为本地直连 · ' + result.count);
    toast('已将 ' + result.count + ' 个环境设为本地直连');
  } catch (error) {
    toast(error.message);
  }
});

$('#batch-update').addEventListener('click', () => {
  if (!selectedProfiles.size) return toast(tx('请先选择环境'));
  const proxyRadio = document.querySelector('input[name="batch-update-network"][value="proxy"]');
  if (proxyRadio) proxyRadio.checked = true;
  const hidden = $('#batch-update-network-mode'); if (hidden) hidden.value = 'proxy';
  const fields = $('#batch-update-proxy-fields'); if (fields) fields.hidden = false;
  const submit = $('#batch-update-submit'); if (submit) submit.textContent = tx('检测并应用代理');
  $('#batch-update-dialog').showModal();
});
$('#batch-update-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#batch-update-dialog').close();
  const mode = document.querySelector('input[name="batch-update-network"]:checked')?.value
    || $('#batch-update-network-mode')?.value
    || 'proxy';
  const restart = !!$('#restart-running')?.checked;
  try {
    let proxies = null;
    if (mode !== 'direct') {
      try { proxies = proxyLines('#batch-proxy-list', '#batch-update-proxy-type'); }
      catch (error) { return toast('代理格式错误：' + error.message); }
    }
    const result = await applySelectedNetworkMode(mode === 'direct' ? 'direct' : 'proxy', { proxies, restart });
    $('#batch-update-dialog').close();
    $('#batch-proxy-list').value = '';
    const modeText = result.direct ? '本地直连' : '已验证代理';
    log('Batch', '批量更新 ' + result.count + ' 个环境 · ' + modeText);
    toast('已将 ' + result.count + ' 个环境更新为' + modeText);
  } catch (error) {
    log('Proxy', '批量更新失败 · ' + error.message);
    toast(error.message);
  }
});


// Expose core app utilities and state to UI submodules
window.OpenBrowserApp = {
  get ui() { return ui; },
  get engineProfiles() { return engineProfiles; },
  get editingProfileId() { return editingProfileId; },
  get loadedViews() { return loadedViews; },
  invalidateViewCache,
  save,
  toast,
  tx,
  t,
  log,
  $,
  $$,
  element,
  buildSquareMark,
  displayProfileNumber,
  updateEngineBadge,
  afterUiRender,
  syncThemedSelects,
  editorDraft,
  openProfileEditor,
  renderProfiles,
  invalidateAndRefreshProfiles,
};
window.ui = ui;
window.save = save;
window.toast = toast;
window.tx = tx;
window.t = t;
window.log = log;
window.$ = $;
window.loadedViews = loadedViews;
window.invalidateViewCache = invalidateViewCache;
window.$$ = $$;
window.element = element;
window.buildSquareMark = buildSquareMark;
window.displayProfileNumber = displayProfileNumber;
window.updateEngineBadge = updateEngineBadge;
window.afterUiRender = afterUiRender;
window.syncThemedSelects = syncThemedSelects;

// Submodules extracted to ui/:
// - ui/ui-rpa.js (RPA flow execution & template catalog)
// - ui/ui-api-mcp.js (Local API & MCP config UI)
// - ui/ui-kernel.js (Browser kernel manager UI)
// - ui/ui-cloud.js (Cloud backup & WebDAV sync UI)

// hook system view
const _switchViewKernel = switchView;
switchView = function(view) {
  _switchViewKernel.apply(this, arguments);
  // Static labels are translated at startup and on locale changes. Both large tables
  // translate new cells as they render; don't walk every SVG and tab on a cache hit.
  if (view !== 'profiles' && view !== 'sync') afterUiRender(document.getElementById('view-' + view));
  if (view === 'system') {
    refreshLocaleChrome();
    try { refreshKernelPanel?.(); } catch (_) {}
    try { refreshApiMcpPage?.().catch(() => setLocalApiStatus?.(false)); } catch (_) {}
    try { refreshCloudPanel?.().catch(() => {}); } catch (_) {}
    updateLocalApiEndpointDisplay();
  }
};

window.ops.onEvent((value) => {
  if (value?.type === 'kernel-progress') {
    const progress = document.getElementById('kernel-progress');
    if (!progress) return;
    if (value.phase === 'download' && value.percent != null) progress.textContent = tx(`下载中 ${value.percent}% (${Math.round((value.received||0)/1048576)}MB) · ${value.version || ''}`);
    else if (value.message) progress.textContent = value.message;
  }
  if (value?.type === 'kernel-error') {
    const progress = document.getElementById('kernel-progress');
    if (progress) progress.textContent = value.message || tx('内核准备失败');
    toast(value.message || tx('内核准备失败'));
    refreshKernelPanel().catch(() => {});
  }
  if (value?.type === 'kernel-ready') { refreshKernelPanel().catch(() => {}); loadInstalledKernelVersion(); }
  if (value?.type === 'local-api-status' && value.port) updateLocalApiEndpointDisplay({ port: value.port });
  if (value?.type === 'cloud-sync') {
    refreshCloudPanel().catch(() => {});
  }
});

$('#batch-edit-preferences')?.addEventListener('click', () => {
  const selectedCount = selectedProfiles.size;
  if (!selectedCount) return toast(tx('请先选择环境'));
  const templateSelect = $('#batch-pref-template');
  if (templateSelect) {
    templateSelect.replaceChildren(new Option('手动指定下方偏好设置', ''));
    const tplSources = ui.profiles.length ? ui.profiles : (pagedProfilesData?.rows || []);
    tplSources.forEach((profile) => templateSelect.append(new Option(
      `环境 ${displayProfileNumber(profile)}${profile.title ? ' · ' + profile.title : ''}`,
      profile.id,
    )));
  }
  $('#batch-pref-start-url').value = '';
  $('#batch-pref-clear-start-url').checked = false;
  $('#batch-pref-os').value = '';
  $('#batch-pref-resolution').value = '';
  ['batch-pref-block-images', 'batch-pref-block-sound', 'batch-pref-clear-cache', 'batch-pref-multi-open']
    .forEach((id) => { const el = $('#' + id); if (el) el.value = 'keep'; });
  const summary = $('#batch-pref-summary');
  if (summary) summary.textContent = `将偏好设置统一应用到已勾选的 ${selectedCount} 个环境`;
  $('#batch-preferences-dialog')?.showModal();
});

$('#batch-preferences-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') return $('#batch-preferences-dialog')?.close();
  const ids = [...selectedProfiles];
  if (!ids.length) return toast(tx('请先选择环境'));

  const templateId = $('#batch-pref-template')?.value;
  let templateProfile = templateId ? ui.profiles.find((item) => item.id === templateId) : null;
  if (templateId && !templateProfile && typeof window.ops?.getProfile === 'function' && !window.__uiAuditCalls) {
    try { templateProfile = await window.ops.getProfile(templateId); } catch (_) {}
  }
  let startUrl = '';
  try { startUrl = normalizeOptionalWebUrl($('#batch-pref-start-url')?.value || ''); } catch (e) { return toast(e.message); }
  const clearStartUrl = Boolean($('#batch-pref-clear-start-url')?.checked);
  const os = $('#batch-pref-os')?.value;
  const resolution = $('#batch-pref-resolution')?.value;
  const preferenceModes = {
    blockImages: $('#batch-pref-block-images')?.value || 'keep',
    blockSound: $('#batch-pref-block-sound')?.value || 'keep',
    clearCacheOnStart: $('#batch-pref-clear-cache')?.value || 'keep',
    multiOpen: $('#batch-pref-multi-open')?.value || 'keep',
  };

  let width, height;
  if (resolution) {
    const [w, h] = resolution.split('x').map(Number);
    if (w && h) { width = w; height = h; }
  }

  const submit = event.submitter;
  if (submit) submit.disabled = true;

  if (typeof window.ops?.batchPatchProfiles === 'function' && !window.__uiAuditCalls) {
    try {
      const payload = { ids };
      if (templateId) payload.templateId = templateId;
      if (clearStartUrl) payload.clearStartUrl = true;
      else if (startUrl) payload.startUrl = startUrl;
      if (os) payload.os = os;
      if (width && height) {
        payload.width = width;
        payload.height = height;
      }
      payload.preferenceModes = preferenceModes;
      if (templateProfile) {
        const prefs = cloneProfilePreferences(templateProfile);
        delete prefs.platform;
        payload.patch = prefs;
      }
      await window.ops.batchPatchProfiles(payload);
      invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
      $('#batch-preferences-dialog')?.close();
      invalidateAndRefreshProfiles();
      log('Batch', `已批量更新 ${ids.length} 个环境的偏好设置`);
      toast(`已批量更新 ${ids.length} 个环境的偏好设置`);
    } catch (error) {
      toast('批量偏好设置失败：' + error.message);
    } finally {
      if (submit) submit.disabled = false;
    }
    return;
  }

  const sources = ui.profiles.filter((profile) => selectedProfiles.has(profile.id));
  if (!sources.length) {
    if (submit) submit.disabled = false;
    return toast(tx('请先选择环境'));
  }
  const before = new Map(sources.map((item) => [item.id, structuredClone(item)]));
  try {
    for (const item of sources) {
      if (templateProfile) {
        const prefs = cloneProfilePreferences(templateProfile);
        const currentPlatform = item.platform || {};
        prefs.platform = {
          ...(prefs.platform || {}),
          username: currentPlatform.username || '',
          password: currentPlatform.password || '',
          totpSecret: currentPlatform.totpSecret || '',
        };
        Object.assign(item, prefs);
      }
      if (clearStartUrl) {
        item.platform = { ...(item.platform || {}), startUrl: '' };
        item.advanced = { ...(item.advanced || {}), startUrls: '' };
      } else if (startUrl) {
        item.platform = { ...(item.platform || {}), startUrl };
        item.advanced = { ...(item.advanced || {}), startUrls: startUrl };
      }
      if (os) item.os = os;
      if (width && height) { item.width = width; item.height = height; }
      for (const [key, mode] of Object.entries(preferenceModes)) {
        if (mode !== 'keep') item.advanced = { ...(item.advanced || {}), [key]: mode === 'on' };
      }
    }

    save();
    invalidateViewCache(['profiles', 'groups', 'sync', 'extensions', 'proxies']);
    engineProfiles = await window.ops.syncProfiles(ui.profiles);
    $('#batch-preferences-dialog')?.close();
    invalidateAndRefreshProfiles();
    log('Batch', `已批量更新 ${sources.length} 个环境的偏好设置`);
    toast(`已批量更新 ${sources.length} 个环境的偏好设置`);
  } catch (error) {
    for (const item of sources) {
      const original = before.get(item.id);
      if (!original) continue;
      const index = ui.profiles.findIndex((profile) => profile.id === item.id);
      if (index >= 0) ui.profiles[index] = original;
    }
    save();
    toast('批量偏好设置失败：' + error.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});

let currentRobotProfileId = null;

function findRobotTargetProfile(id) {
  if (!id) return null;
  return ui.profiles.find((p) => p.id === id)
    || pagedProfilesData?.rows?.find((p) => p.id === id)
    || engineProfiles.find((p) => p.id === id)
    || null;
}

function openCookieRobotModal(profileId) {
  const dialog = $('#cookie-robot-dialog');
  if (!dialog) return;

  const runningEngine = engineProfiles.find((p) => p.running);
  const targetId = profileId
    || [...selectedProfiles][0]
    || runningEngine?.id
    || pagedProfilesData?.rows?.[0]?.id
    || ui.profiles[0]?.id;
  currentRobotProfileId = targetId;

  const profile = findRobotTargetProfile(targetId);
  const isRunning = Boolean(profileEngine(targetId).running || profile?.running);

  const titleEl = $('#cookie-robot-title');
  if (titleEl) {
    const profNum = profile ? displayProfileNumber(profile) : (targetId || '');
    titleEl.textContent = t('cookieRobot.title') + (profNum ? ` (${profNum})` : '');
  }
  if (!profile && targetId && typeof window.ops?.getProfile === 'function' && !window.__uiAuditCalls) {
    window.ops.getProfile(targetId).then((full) => {
      if (full && full.id && currentRobotProfileId === targetId && titleEl) {
        titleEl.textContent = t('cookieRobot.title') + ` (${displayProfileNumber(full)})`;
      }
    }).catch(() => {});
  }

  const domainsInput = $('#cookie-robot-domains');
  if (domainsInput && !domainsInput.value.trim()) {
    domainsInput.value = 'example.com\nwikipedia.org';
  }

  const statusText = $('#cookie-robot-status-text');
  const statsEl = $('#cookie-robot-stats');
  const progressBar = $('#cookie-robot-progress-bar');
  const logEl = $('#cookie-robot-log');
  const startBtn = $('#cookie-robot-start');
  const stopBtn = $('#cookie-robot-stop');

  if (statusText) statusText.textContent = isRunning ? t('cookieRobot.statusReady') : t('cookieRobot.statusReady') + ' (' + t('status.stopped') + ')';
  if (statsEl) statsEl.textContent = 'Cookie: 0 | Pages: 0';
  if (progressBar) progressBar.style.width = '0%';
  if (logEl) logEl.replaceChildren();

  if (targetId && typeof window.ops?.getCookieRobotStatus === 'function') {
    window.ops.getCookieRobotStatus(targetId).then((status) => {
      if (status?.running) {
        if (startBtn) startBtn.style.display = 'none';
        if (stopBtn) stopBtn.style.display = 'inline-block';
        if (statusText) statusText.textContent = t('cookieRobot.running');
        if (progressBar && status.totalSteps > 0) {
          const pct = Math.round((status.currentStep / status.totalSteps) * 100);
          progressBar.style.width = `${pct}%`;
        }
      } else {
        if (startBtn) startBtn.style.display = 'inline-block';
        if (stopBtn) stopBtn.style.display = 'none';
      }
    }).catch(() => {});
  }

  if (typeof dialog.showModal === 'function') dialog.showModal();
}

$('#toolbar-cookie-robot')?.addEventListener('click', () => {
  openCookieRobotModal();
});

$('#batch-cookie-robot')?.addEventListener('click', () => {
  openCookieRobotModal();
});

$('#cookie-robot-close')?.addEventListener('click', () => {
  $('#cookie-robot-dialog')?.close();
});

$('#cookie-robot-cancel')?.addEventListener('click', () => {
  $('#cookie-robot-dialog')?.close();
});

$('#cookie-robot-start')?.addEventListener('click', async () => {
  const profileId = currentRobotProfileId;
  if (!profileId) return toast(tx('请先选择环境'));

  let profile = findRobotTargetProfile(profileId);
  if (!profile && typeof window.ops?.getProfile === 'function' && !window.__uiAuditCalls) {
    try { profile = await window.ops.getProfile(profileId); } catch (_) {}
  }
  const running = Boolean(profileEngine(profileId).running || profile?.running);
  if (!running) {
    return toast(t('cookieRobot.failed') + ': ' + tx('环境未启动，请先启动环境'));
  }

  const rawDomains = $('#cookie-robot-domains')?.value || '';
  const domains = rawDomains.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  if (!domains.length) return toast(tx('请输入目标域名'));

  const parseFiniteNum = (val, fallback) => {
    const str = String(val ?? '').trim();
    if (!str) return fallback;
    const n = Number(str);
    return Number.isFinite(n) ? n : fallback;
  };
  const stayMin = parseFiniteNum($('#cookie-robot-duration-min')?.value, 5);
  const stayMax = parseFiniteNum($('#cookie-robot-duration-max')?.value, 15);
  const depth = parseFiniteNum($('#cookie-robot-depth')?.value, 2);
  const scrollProb = parseFiniteNum($('#cookie-robot-scroll-prob')?.value, 0.8);
  const clickProb = parseFiniteNum($('#cookie-robot-click-prob')?.value, 0.7);

  const startBtn = $('#cookie-robot-start');
  const stopBtn = $('#cookie-robot-stop');
  const statusText = $('#cookie-robot-status-text');

  if (startBtn) startBtn.style.display = 'none';
  if (stopBtn) stopBtn.style.display = 'inline-block';
  if (statusText) statusText.textContent = t('cookieRobot.running') + '...';

  try {
    await window.ops.startCookieRobot(profileId, {
      domains,
      stayDurationMin: stayMin,
      stayDurationMax: stayMax,
      walkDepth: depth,
      scrollProbability: scrollProb,
      clickProbability: clickProb,
    });
    toast(t('cookieRobot.running'));
  } catch (err) {
    if (startBtn) startBtn.style.display = 'inline-block';
    if (stopBtn) stopBtn.style.display = 'none';
    if (statusText) statusText.textContent = t('cookieRobot.failed');
    toast(t('cookieRobot.failed') + ': ' + err.message);
  }
});

$('#cookie-robot-stop')?.addEventListener('click', async () => {
  const profileId = currentRobotProfileId;
  if (!profileId) return;

  const stopBtn = $('#cookie-robot-stop');
  const statusText = $('#cookie-robot-status-text');
  if (stopBtn) stopBtn.disabled = true;
  if (statusText) statusText.textContent = tx('停止中...');

  try {
    await window.ops.stopCookieRobot(profileId);
    toast(t('cookieRobot.stopped'));
  } catch (err) {
    toast('Stop error: ' + err.message);
  } finally {
    if (stopBtn) stopBtn.disabled = false;
  }
});

window.ops.onEvent((value) => {
  if (!value || typeof value !== 'object') return;
  const isRobotEvent = value.type === 'robot-started' || value.type === 'robot-progress' ||
    value.type === 'robot-finished' || value.type === 'robot-failed' ||
    value.type === 'robot-disconnected';
  if (!isRobotEvent) return;

  if (currentRobotProfileId && value.profileId && value.profileId !== currentRobotProfileId) return;

  const statusText = $('#cookie-robot-status-text');
  const statsEl = $('#cookie-robot-stats');
  const progressBar = $('#cookie-robot-progress-bar');
  const logEl = $('#cookie-robot-log');
  const startBtn = $('#cookie-robot-start');
  const stopBtn = $('#cookie-robot-stop');

  const addLog = (msg) => {
    if (!logEl) return;
    const item = document.createElement('div');
    item.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
    logEl.append(item);
    logEl.scrollTop = logEl.scrollHeight;
  };

  if (value.type === 'robot-started') {
    if (startBtn) startBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = 'inline-block';
    if (statusText) statusText.textContent = t('cookieRobot.running');
    addLog(`Task started: ${value.totalSites} sites planned`);
  } else if (value.type === 'robot-progress') {
    if (value.totalSteps > 0 && progressBar) {
      const pct = Math.round((value.step / value.totalSteps) * 100);
      progressBar.style.width = `${pct}%`;
    }
    if (statusText) {
      statusText.textContent = `${t('cookieRobot.running')} (${value.step}/${value.totalSteps}): ${value.domain || ''}`;
    }
    if (statsEl) {
      statsEl.textContent = `Cookie: +${value.cookiesAdded ?? 0} (${value.totalCookies ?? 0}) | Pages: ${value.pagesVisited ?? 0}`;
    }
    if (value.phase === 'navigating') {
      addLog(`Navigating to ${value.domain}...`);
    } else if (value.phase === 'random-walk') {
      addLog(`Exploring internal link: ${value.targetLink || ''}`);
    } else if (value.phase === 'retry') {
      addLog(`Retry (${value.attempt}) for ${value.domain}: ${value.error || ''}`);
    } else if (value.phase === 'domain-complete') {
      addLog(`Done ${value.domain}: +${value.cookiesAdded} cookies, ${value.pagesVisited} pages (${value.status})`);
    }
  } else if (value.type === 'robot-finished') {
    if (startBtn) startBtn.style.display = 'inline-block';
    if (stopBtn) stopBtn.style.display = 'none';
    if (progressBar) progressBar.style.width = '100%';
    const doneStatus = value.aborted ? t('cookieRobot.stopped') : t('cookieRobot.completed');
    if (statusText) statusText.textContent = doneStatus;
    if (statsEl) statsEl.textContent = `Cookie: +${value.totalCookiesAdded ?? 0} | Pages: ${value.totalPagesVisited ?? 0}`;
    addLog(`Finished (${value.status}): +${value.totalCookiesAdded ?? 0} cookies, ${value.totalPagesVisited ?? 0} pages`);
    toast(doneStatus);
  } else if (value.type === 'robot-failed') {
    if (startBtn) startBtn.style.display = 'inline-block';
    if (stopBtn) stopBtn.style.display = 'none';
    if (statusText) statusText.textContent = t('cookieRobot.failed');
    addLog(`Failed: ${value.error || 'Unknown error'}`);
    toast(t('cookieRobot.failed') + ': ' + (value.error || ''));
  } else if (value.type === 'robot-disconnected') {
    if (startBtn) startBtn.style.display = 'inline-block';
    if (stopBtn) stopBtn.style.display = 'none';
    if (statusText) statusText.textContent = t('cookieRobot.disconnected') || tx('已断开连接');
    addLog(`Disconnected: ${value.message || 'Browser disconnected'}`);
    toast(t('cookieRobot.disconnected') || tx('已断开连接'));
  }
});
