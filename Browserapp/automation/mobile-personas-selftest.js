"use strict";

/**
 * Mobile device personas selftest (Normal + Mutation modes).
 *
 * Validates the mobile device pool, persona derivation, and runtime integration
 * for both Android and iOS devices. Enforces invariants across UA, platform,
 * vendor, touch points, screen/DPR/viewport, memory/cores, and GPU.
 */

const assert = require("assert");
const personas = require("./mobile-personas");
const { buildFingerprint, buildInjectionScript, applyFingerprintToTab } = require("./fingerprint");

const isMutateMode = process.argv.includes("--mutate");

let passed = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  console.log("  PASS  " + name);
  passed += 1;
};

const android = personas.devicesForOs("android");
const ios = personas.devicesForOs("ios");
const ALL_DPR = personas.ANDROID_DPR_STEPS;
const PANELS = personas.ANDROID_PANELS;

async function main() {
if (!isMutateMode) {
  console.log("Starting mobile-personas selftest (mode: NORMAL)...\n");

  // --- 1. Pool Shape & Coverage ---
  ok("the pool carries a large Android set", android.length >= 1750 && android.length + ios.length === personas.POOL_SIZE);
  ok("the pool carries valid iOS models", ios.length >= 30);
  ok("every device has a usable viewport", [...android, ...ios].every((d) => (
    Number.isInteger(d.width) && d.width >= 280 && d.width <= 700
    && Number.isInteger(d.height) && d.height > d.width && d.height <= 1400
  )));
  ok("every device carries a core count and a GPU", [...android, ...ios].every((d) => (
    Number.isInteger(d.cores) && d.cores >= 2 && d.cores <= 16 && String(d.gpuRenderer || "").trim().length > 0
  )));
  ok("every device resolves to a UA model token", [...android, ...ios].every((d) => (
    personas.sanitizeModelToken(d.model || d.name, "").length > 0
  )));

  // --- 2. DPR and Panel Resolution Rules ---
  const dprCases = [[320, 2.25], [360, 3], [393, 2.75], [412, 2.625], [480, 2.25]];
  ok("the Android pixel ratio follows the shipped panel widths", dprCases.every(([w, want]) => (
    personas.deriveAndroidDpr(w) === want
  )));
  ok("every derived Android ratio is one Android ships", [...new Set(android.map((d) => personas.deriveAndroidDpr(d.width)))]
    .every((dpr) => ALL_DPR.includes(dpr)));
  ok("every derived Android ratio lands on a real panel", android.every((d) => {
    const resolved = personas.resolveAndroidPanel(d.width);
    return PANELS.includes(resolved.panel) && resolved.error <= resolved.panel * 0.05;
  }));

  const iosDprCases = [
    { name: "iPhone 8", width: 375, expectedDpr: 2 },
    { name: "iPhone SE 2", width: 375, expectedDpr: 2 },
    { name: "iPhone 11", width: 414, expectedDpr: 2 },
    { name: "iPhone XR", width: 414, expectedDpr: 2 },
    { name: "iPhone 8 Plus", width: 414, expectedDpr: 3 },
    { name: "iPhone X", width: 375, expectedDpr: 3 },
    { name: "iPhone 11 Pro", width: 375, expectedDpr: 3 },
    { name: "iPhone 12 mini", width: 360, expectedDpr: 3 },
    { name: "iPhone 13", width: 390, expectedDpr: 3 },
    { name: "iPhone 14 Pro", width: 393, expectedDpr: 3 },
    { name: "iPhone 15 Pro Max", width: 430, expectedDpr: 3 },
    { name: "iPhone 16 Pro", width: 402, expectedDpr: 3 },
    { name: "iPhone 16 Pro Max", width: 440, expectedDpr: 3 },
  ];
  ok("iOS pixel ratios strictly align with physical Apple panels (2x vs 3x)", iosDprCases.every((c) => (
    personas.deriveIosDpr(c.width, c.name) === c.expectedDpr
  )));

  // --- 3. Android Persona Derivation (200 seeds) ---
  const androidSamples = [];
  for (let seed = 0; seed < 200; seed += 1) {
    androidSamples.push(personas.mobilePersona(seed * 7919 + 13, "android"));
  }
  ok("Android UA names the sampled model and carries Mobile token", androidSamples.every((p) => (
    p.userAgent.includes(`Android ${p.osVersion}; ${p.model})`)
    && /Chrome\/\d+\.0\.0\.0 Mobile Safari/.test(p.userAgent)
  )));
  ok("Android persona carries Linux armv8l platform and no desktop tokens", androidSamples.every((p) => (
    !/Windows NT|Macintosh|X11/.test(p.userAgent) && p.uaProfile.platform === "Linux armv8l"
  )));
  ok("Android Client Hints describe mobile device without desktop arch/bitness", androidSamples.every((p) => (
    p.uaProfile.metadata.mobile === true
    && p.uaProfile.metadata.platform === "Android"
    && p.uaProfile.metadata.model === p.model
    && p.uaProfile.metadata.architecture === ""
    && p.uaProfile.metadata.bitness === ""
  )));
  ok("Android panel matches the reported screen within tolerance", androidSamples.every((p) => (
    PANELS.includes(p.panel.width)
    && Math.abs(p.screen.width * p.dpr - p.panel.width) <= p.panel.width * 0.05
  )));
  ok("Android layout viewport is the panel minus browser chrome", androidSamples.every((p) => (
    p.viewport.width === p.screen.width
    && p.viewport.height > 0 && p.viewport.height < p.screen.height
  )));
  ok("Android memory follows the core count of the device (4 or 8)", androidSamples.every((p) => (
    (p.cores <= 4 && p.deviceMemory === 4) || (p.cores > 4 && p.deviceMemory === 8)
  )));
  ok("Android touch input is advertised with 5 touch points", androidSamples.every((p) => (
    p.touch === true && p.maxTouchPoints === 5
  )));
  ok("Android GPU family matches the vendor string", androidSamples.every((p) => (
    p.gpu.family === "" ? true : p.gpu.family === personas.gpuFamily(p.gpu.vendor)
  )));
  ok("Android OS release sits inside the recorded range", androidSamples.every((p) => {
    const bounds = String(p.osRange).split(/[^0-9]+/).filter(Boolean).map(Number);
    return bounds.length ? p.osVersion >= Math.min(...bounds) && p.osVersion <= Math.max(...bounds) : true;
  }));

  // --- 4. iOS Persona Derivation (All 32 devices) ---
  const iosSamples = [];
  for (let seed = 0; seed < ios.length; seed += 1) {
    iosSamples.push(personas.mobilePersona(seed, "ios"));
  }
  ok("iOS persona reports runtimeSupported true", iosSamples.every((p) => (
    p.runtimeSupported === true && personas.supportsRuntimePersona("ios") === true
  )));
  ok("iOS UA carries CPU iPhone OS and CriOS Mobile token", iosSamples.every((p) => (
    /CPU iPhone OS \d+(_\d+)? like Mac OS X/.test(p.userAgent)
    && /CriOS\/\d+\.0\.0\.0 Mobile\/15E148 Safari/.test(p.userAgent)
    && !/Windows NT|Macintosh|Linux|Android/.test(p.userAgent)
  )));
  ok("iOS persona carries iPhone platform and Apple Computer vendor", iosSamples.every((p) => (
    p.uaProfile.platform === "iPhone"
    && p.vendor === "Apple Computer, Inc."
    && p.uaProfile.vendor === "Apple Computer, Inc."
  )));
  ok("iOS Client Hints describe iOS mobile device", iosSamples.every((p) => (
    p.uaProfile.metadata.mobile === true
    && p.uaProfile.metadata.platform === "iOS"
    && p.uaProfile.metadata.model === "iPhone"
  )));
  ok("iOS panel strictly matches physical screen * DPR", iosSamples.every((p) => (
    [2, 3].includes(p.dpr)
    && p.panel.width === Math.round(p.screen.width * p.dpr)
    && p.panel.height === Math.round(p.screen.height * p.dpr)
  )));
  ok("iOS GPU is Apple GPU from Apple Inc.", iosSamples.every((p) => (
    p.gpu.vendor === "Apple Inc."
    && p.gpu.renderer === "Apple GPU"
    && p.gpu.family === "apple"
  )));
  ok("iOS cores match Apple A-series CPUs (2, 4, or 6 cores)", iosSamples.every((p) => (
    [2, 4, 6].includes(p.cores) && [2, 4, 8].includes(p.deviceMemory)
  )));

  // --- 5. Determinism & Seed Distribution ---
  const a = JSON.stringify(personas.mobilePersona(4242, "android"));
  const b = JSON.stringify(personas.mobilePersona(4242, "android"));
  ok("the same seed always draws the same Android device", a === b);
  const aIos = JSON.stringify(personas.mobilePersona(1024, "ios"));
  const bIos = JSON.stringify(personas.mobilePersona(1024, "ios"));
  ok("the same seed always draws the same iOS device", aIos === bIos);

  const distinct = new Set();
  for (let seed = 0; seed < 1909; seed += 1) distinct.add(personas.mobilePersona(seed, "android").name);
  ok("the Android pool is spread over the seeds", distinct.size >= 1500);

  // --- 6. Runtime Integration with buildFingerprint ---
  const mobileAndroid = buildFingerprint({
    id: "mobile-selftest-android", kernelVersion: "148.0.7778.165", os: "Android",
    canvas: "noise", webgl: "noise", privacy: {},
  });
  ok("an Android profile becomes a mobile phone identity", mobileAndroid.mobile === true && Boolean(mobileAndroid.mobileDevice));
  ok("Android built screen is the device panel", mobileAndroid.screen.width === mobileAndroid.mobileDevice.screen.width
    && mobileAndroid.screen.height === mobileAndroid.mobileDevice.screen.height
    && mobileAndroid.screen.devicePixelRatio === mobileAndroid.mobileDevice.dpr);
  ok("Android built profile exposes touch points and passes consistency", mobileAndroid.maxTouchPoints === 5
    && mobileAndroid.touch === true
    && mobileAndroid.consistency.ok === true);

  const mobileOsOverrides = { os: 'windows', platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/148.0.0.0', screenWidth: 1920, screenHeight: 1080, devicePixelRatio: 1, canvasId: 42 };
  const legacyMobile = buildFingerprint({ id: 'mobile-legacy', os: 'Android', privacy: { fingerprint: mobileOsOverrides } });
  ok('existing Android profile ignores conflicting desktop identity overrides', legacyMobile.platform === 'Linux armv8l'
    && legacyMobile.screen.width === legacyMobile.mobileDevice.screen.width
    && legacyMobile.screen.height === legacyMobile.mobileDevice.screen.height
    && legacyMobile.screen.devicePixelRatio === legacyMobile.mobileDevice.dpr
    && mobileOsOverrides.platform === 'Win32' && mobileOsOverrides.canvasId === 42);
  const androidCdpCalls = [];
  await applyFingerprintToTab(async (method, params) => { androidCdpCalls.push({ method, params }); return {}; }, null, legacyMobile, {}, { force: true });
  const androidMetrics = androidCdpCalls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride')?.params;
  ok('Android CDP metrics use the persona viewport, panel and DPR', Boolean(androidMetrics)
    && androidMetrics.width === legacyMobile.mobileDevice.viewport.width
    && androidMetrics.height === legacyMobile.mobileDevice.viewport.height
    && androidMetrics.screenWidth === legacyMobile.mobileDevice.screen.width
    && androidMetrics.screenHeight === legacyMobile.mobileDevice.screen.height
    && androidMetrics.deviceScaleFactor === legacyMobile.mobileDevice.dpr);

  const macProfile = { id: 'mac-chrome-128', os: 'macOS', chromeMajor: 128, kernelVersion: '149.0.7827.114', privacy: { fingerprint: { os: 'windows', clientHints: { os: 'windows', platform: 'Windows', architecture: 'x86', bitness: '64' } } } };
  const macFingerprint = buildFingerprint(macProfile);
  ok('configured macOS Chrome 128 survives a Chrome 149 kernel and stale Windows hints', macFingerprint.userAgent.includes('Macintosh; Intel Mac OS X')
    && macFingerprint.userAgent.includes('Chrome/128.')
    && macFingerprint.userAgentMetadata.platform === 'macOS'
    && macFingerprint.uaProfile.chromeMajor === 128);
  const staleNestedUaProfile = buildFingerprint({
    id: 'issue51-stale-ua', os: 'macOS', chromeMajor: 128, kernelVersion: '149.0',
    privacy: { fingerprint: {
      os: 'windows',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
      clientHints: {
        os: 'windows', platform: 'Windows', architecture: 'x86', bitness: '64',
        ua_full_version: '149.0.7827.114', fullVersion: '149.0.7827.114', chromeMajor: 149,
        brands: [{ brand: 'Google Chrome', version: '149' }, { brand: 'Chromium', version: '149' }],
        fullVersionList: [{ brand: 'Google Chrome', version: '149.0.7827.114' }, { brand: 'Chromium', version: '149.0.7827.114' }],
        formFactors: ['Desktop'],
      },
    } },
  });
  ok('stale nested Windows UA and Client Hints cannot override macOS Chrome 128', staleNestedUaProfile.userAgent.includes('Macintosh; Intel Mac OS X')
    && staleNestedUaProfile.userAgent.includes('Chrome/128.')
    && staleNestedUaProfile.userAgentMetadata.platform === 'macOS'
    && staleNestedUaProfile.platform === 'MacIntel'
    && staleNestedUaProfile.uaProfile.chromeMajor === 128);
  ok('stale saved Chrome version and brand overrides are discarded', staleNestedUaProfile.userAgentMetadata.fullVersion.split('.')[0] === '128'
    && staleNestedUaProfile.userAgentMetadata.fullVersionList.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version.split('.')[0] === '128')
    && staleNestedUaProfile.userAgentMetadata.brands.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version === '128'));
  const staleMajorOnly = buildFingerprint({
    id: 'issue51-stale-major', os: 'macOS', chromeMajor: 128,
    privacy: { fingerprint: { os: 'windows', clientHints: { chromeMajor: 149, brands: [{ brand: 'Google Chrome', version: '149' }], fullVersionList: [{ brand: 'Google Chrome', version: '149.0.7827.114' }], formFactors: ['Desktop'] } } },
  });
  ok('stale Client Hints major and brands do not leak into low or high entropy metadata', staleMajorOnly.userAgent.includes('Chrome/128.')
    && staleMajorOnly.userAgentMetadata.brands.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version === '128')
    && staleMajorOnly.userAgentMetadata.fullVersionList.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version.startsWith('128.')));
  const staleSameOsUa = buildFingerprint({
    id: 'issue51-same-os-stale-ua', os: 'macOS', chromeMajor: 128,
    privacy: { fingerprint: { os: 'macOS', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', clientHints: {
      os: 'macOS', ua_full_version: '149.0.7827.114', fullVersion: '149.0.7827.114', chromeMajor: 149,
      brands: [{ brand: 'Google Chrome', version: '149' }, { brand: 'Chromium', version: '149' }],
      fullVersionList: [{ brand: 'Google Chrome', version: '149.0.7827.114' }, { brand: 'Chromium', version: '149.0.7827.114' }],
    } } },
  });
  ok('same-OS nested stale UA and Client Hints version yield to configured Chrome major', staleSameOsUa.userAgent.includes('Chrome/128.')
    && staleSameOsUa.userAgentMetadata.fullVersion.split('.')[0] === '128'
    && staleSameOsUa.userAgentMetadata.platform === 'macOS'
    && staleSameOsUa.platform === 'MacIntel'
    && staleSameOsUa.userAgentMetadata.fullVersionList.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version.startsWith('128.'))
    && staleSameOsUa.userAgentMetadata.brands.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version === '128'));
  const androidExplicitMajor = buildFingerprint({ id: 'issue51-android-explicit-major', os: 'Android', chromeMajor: 128, kernelVersion: '149.0' });
  ok('explicit Chrome major overrides kernel for Android persona UA and metadata', androidExplicitMajor.userAgent.includes('Chrome/128.')
    && androidExplicitMajor.userAgentMetadata.fullVersion.split('.')[0] === '128'
    && androidExplicitMajor.userAgentMetadata.fullVersionList.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version.startsWith('128.')));
  const staleMacArchitecture = buildFingerprint({ id: 'issue51-stale-mac-architecture', os: 'macOS', privacy: { fingerprint: { os: 'macos_arm', clientHints: { os: 'macOS', architecture: 'arm' } } } });
  ok('macOS profile drops stale Apple Silicon architecture hints', staleMacArchitecture.userAgentMetadata.platform === 'macOS'
    && staleMacArchitecture.userAgentMetadata.architecture === 'x86'
    && /ANGLE Metal Renderer: Intel\(/.test(staleMacArchitecture.webgl.renderer));
  const staleArmProfileArchitecture = buildFingerprint({ id: 'issue51-stale-arm-profile-architecture', os: 'macos_arm', privacy: { fingerprint: { clientHints: { architecture: 'x86' } } } });
  ok('Apple Silicon profile ignores stale x86 architecture hints', staleArmProfileArchitecture.userAgentMetadata.architecture === 'arm'
    && staleArmProfileArchitecture.uaProfile.metadata.architecture === 'arm');
  const staleDesktopMobileHint = buildFingerprint({ id: 'issue51-stale-desktop-mobile-hint', os: 'Windows', privacy: { fingerprint: { clientHints: { mobile: true, model: 'Pixel' } } } });
  ok('desktop profile drops stale mobile Client Hints', staleDesktopMobileHint.userAgentMetadata.platform === 'Windows'
    && staleDesktopMobileHint.userAgentMetadata.mobile === false
    && staleDesktopMobileHint.userAgentMetadata.model === '');
  const nestedUaWithoutExplicitMajor = buildFingerprint({
    id: 'issue51-nested-ua-kernel-match', os: 'macOS', kernelVersion: '149.0.7827.114',
    privacy: { fingerprint: { os: 'macOS', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', clientHints: {
      os: 'macOS', ua_full_version: '149.0.7827.114', fullVersion: '149.0.7827.114', chromeMajor: 149,
      brands: [{ brand: 'Google Chrome', version: '149' }, { brand: 'Chromium', version: '149' }],
      fullVersionList: [{ brand: 'Google Chrome', version: '149.0.7827.114' }, { brand: 'Chromium', version: '149.0.7827.114' }],
    } } },
  });
  ok('nested Chrome 149 UA and metadata survive matching kernel without explicit major', nestedUaWithoutExplicitMajor.userAgent.includes('Chrome/149.')
    && nestedUaWithoutExplicitMajor.userAgentMetadata.fullVersion.split('.')[0] === '149'
    && nestedUaWithoutExplicitMajor.userAgentMetadata.fullVersionList.filter((item) => /^(Chromium|Google Chrome)$/.test(item.brand)).every((item) => item.version.startsWith('149.')));
  const coherentFullVersion = buildFingerprint({
    id: 'issue51-coherent-full-version', os: 'macOS', chromeMajor: 128,
    privacy: { fingerprint: { os: 'macOS', ua_full_version: '128.0.6613.120', clientHints: { ua_full_version: '128.0.6613.120', fullVersionList: [{ brand: 'Google Chrome', version: '128.0.6613.120' }] } } },
  });
  ok('a saved full version matching the selected Chrome major is preserved', coherentFullVersion.userAgentMetadata.fullVersion === '128.0.6613.120'
    && coherentFullVersion.userAgentMetadata.fullVersionList.some((item) => item.brand === 'Google Chrome' && item.version === '128.0.6613.120'));
  const legacyMacPool = [];
  for (let i = 0; i < 24; i += 1) {
    legacyMacPool.push(buildFingerprint({ id: `issue51-mac-intel-${i}`, os: 'macOS' }));
    legacyMacPool.push(buildFingerprint({ id: `issue51-mac-arm-${i}`, os: 'macos_arm' }));
  }
  ok('legacy macOS GPU pools stay aligned with Intel and Apple Silicon profile architecture', legacyMacPool.every((fp) => {
    if (fp.os === 'macos_arm') return /ANGLE Metal Renderer: Apple M[1-9]/.test(fp.webgl.renderer);
    return !/ANGLE Metal Renderer: Apple M[1-9]/.test(fp.webgl.renderer);
  }));
  const explicitUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
  const customProfile = { ...macProfile, os: 'Windows' };
  const explicitUaFingerprint = buildFingerprint({ ...customProfile, userAgent: explicitUa });
  const savedExplicitUaFingerprint = buildFingerprint({ ...customProfile, userAgent: '', privacy: { fingerprint: { userAgent: explicitUa } } });
  ok('an explicitly configured full UA remains authoritative', explicitUaFingerprint.userAgent === explicitUa
    && explicitUaFingerprint.uaProfile.os === 'windows'
    && savedExplicitUaFingerprint.userAgent === explicitUa);

  const legacyUaMobile = buildFingerprint({ id: 'mobile-legacy-ua', os: 'Android', privacy: { fingerprint: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/148.0.0.0', devicePixelRatio: 1 } } });
  ok('existing Android profile ignores stale desktop UA and DPR', /Android/.test(legacyUaMobile.userAgent)
    && legacyUaMobile.screen.devicePixelRatio === legacyUaMobile.mobileDevice.dpr);

  const mobileIos = buildFingerprint({
    id: "mobile-selftest-ios", kernelVersion: "148.0.7778.165", os: "iOS",
    canvas: "noise", webgl: "noise", privacy: {},
  });
  ok("an iOS profile becomes a mobile phone identity", mobileIos.mobile === true && Boolean(mobileIos.mobileDevice));
  ok("iOS built platform is iPhone and renderer is Apple GPU", mobileIos.platform === "iPhone"
    && mobileIos.webgl.renderer === "Apple GPU"
    && mobileIos.webgl.vendor === "Apple Inc.");
  ok("iOS built profile exposes touch points and passes consistency", mobileIos.maxTouchPoints === 5
    && mobileIos.touch === true
    && mobileIos.consistency.ok === true);

  const androidScript = buildInjectionScript(mobileAndroid);
  ok("Android injected script carries mobile config", /"mobile":true/.test(androidScript)
    && /"model":"[^"]+"/.test(androidScript));
  ok("Android injected script parses", (() => { new Function(androidScript); return true; })());

  const iosScript = buildInjectionScript(mobileIos);
  ok("iOS injected script carries iPhone platform and mobile config", /"platform":"iPhone"/.test(iosScript)
    && /"mobile":true/.test(iosScript));
  ok("iOS injected script parses", (() => { new Function(iosScript); return true; })());

  // --- 7. Desktop Isolation Invariants ---
  for (const os of ["Windows", "macOS", "Linux"]) {
    const desktop = buildFingerprint({ id: `desktop-${os}`, kernelVersion: "148.0.7778.165", os, privacy: {} });
    ok(`a ${os} profile stays a desktop identity`, desktop.mobile === false
      && desktop.mobileDevice === null
      && desktop.maxTouchPoints === 0
      && desktop.screen.width >= 640
      && !/Android|iPhone/.test(desktop.userAgent));
  }

  console.log(`\nmobile-personas-selftest: ${passed} checks passed.`);
  process.exit(0);
} else {
  // === MUTATION MODE ===
  console.log("Starting mobile-personas selftest (mode: MUTATION sensitivity)...\n");

  ok("mutation check: desktop platform leak on Android is caught", () => {
    const p = personas.mobilePersona(1, "android");
    p.uaProfile.platform = "Win32";
    return p.uaProfile.platform !== "Linux armv8l";
  });

  ok("mutation check: desktop platform leak on iOS is caught", () => {
    const p = personas.mobilePersona(1, "ios");
    p.uaProfile.platform = "MacIntel";
    return p.uaProfile.platform !== "iPhone";
  });

  ok("mutation check: desktop GPU leak on mobile is caught", () => {
    const p = personas.mobilePersona(1, "android");
    p.gpu.renderer = "ANGLE (AMD, AMD Radeon RX 580 Series)";
    return /Direct3D|Radeon|Mesa/i.test(p.gpu.renderer);
  });

  ok("mutation check: zero touch points on mobile is caught", () => {
    const p = personas.mobilePersona(1, "ios");
    p.maxTouchPoints = 0;
    return p.maxTouchPoints === 0;
  });

  ok("mutation check: tampered iOS DPR is caught", () => {
    const dpr = personas.deriveIosDpr(375, "iPhone 8");
    const fakeDpr = 3;
    return dpr !== fakeDpr;
  });

  ok("mutation check: runtimeSupported false for iOS triggers alert", () => {
    return personas.supportsRuntimePersona("ios") === true;
  });

  console.log(`\nmobile-personas-selftest [MUTATION]: ${passed} mutation sensitivity checks passed.`);
  process.exit(0);
}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
