importScripts('ip.js');

const NATIVE_HOST = 'com.example.vless_vpn';
const MAX_SERVER_CHECKS = 50;
const serverCheckQueue = [];
const serverCheckRuns = {};
let activeServerChecks = 0;

function runNativeServerCheck(request, timeout = 12000) {
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    const timer = setTimeout(() => {
      resolve(null);
      port.disconnect();
    }, timeout);
    port.onMessage.addListener((result) => {
      clearTimeout(timer);
      resolve(result);
      port.disconnect();
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      const failed = !!chrome.runtime.lastError;
      resolve(failed ? { success: false, error: 'Ошибка проверки' } : null);
    });
    try {
      port.postMessage(request);
    } catch (_) {
      clearTimeout(timer);
      port.disconnect();
      resolve({ success: false, error: 'Ошибка проверки' });
    }
  });
}

function drainServerChecks() {
  while (activeServerChecks < MAX_SERVER_CHECKS && serverCheckQueue.length) {
    const { request, run, resolve } = serverCheckQueue.shift();
    if (run.cancelled) {
      resolve(null);
      continue;
    }
    activeServerChecks++;
    runNativeServerCheck(request, request.verifyCandidate ? 24000 : 12000).catch(() => ({ success: false, error: 'Ошибка проверки' })).then((result) => {
      activeServerChecks--;
      resolve(result);
      drainServerChecks();
    });
  }
}

function queueServerCheck(request, run) {
  return new Promise((resolve) => {
    serverCheckQueue.push({ request, run, resolve });
    drainServerChecks();
  });
}

function getPingRequest(server) {
  try {
    if (server.key.trimStart().startsWith('{')) {
      const config = JSON.parse(server.key);
      for (const outbound of config.outbounds || []) {
        if (['freedom', 'blackhole', 'dns', 'loopback'].includes(outbound.protocol)) continue;
        const settings = outbound.settings;
        const endpoint = settings?.vnext?.[0] || settings?.servers?.[0] || settings;
        if (endpoint?.address) {
          return { ping: true, host: endpoint.address, port: endpoint.port || 443 };
        }
      }
    } else {
      const url = new URL(server.key);
      const host = (server.host || url.hostname).replace(/^\[|\]$/g, '');
      if (host) return { ping: true, host, port: Number(url.port) || 443 };
    }
  } catch (_) {}
  return server.host ? { ping: true, host: server.host, port: 443 } : null;
}

function publishServerCheck(kind, progress) {
  chrome.runtime.sendMessage({ action: 'serverCheckProgress', kind, progress }).catch(() => {});
}

async function startServerCheck(kind, source, snapshot = null) {
  if (serverCheckRuns[kind]) return { error: 'Проверка уже идёт' };
  const run = { progress: { source, done: 0, total: 0 }, cancelled: false, automatic: !!snapshot };
  serverCheckRuns[kind] = run;
  try {
    const [type, id] = source.split(':');
    const data = snapshot || await chrome.storage.local.get(['subscriptions', 'manualKeys', 'obfuscation']);
    const sub = type === 'sub' && (data.subscriptions || []).find((item) => item.id === id);
    const manual = type === 'manual' && (data.manualKeys || []).find((item) => item.id === id);
    const servers = sub?.servers || (manual ? [manual] : []);
    const version = sub?.updatedAt ?? null;
    if (run.cancelled) return {};

    const checks = [];
    for (const [index, server] of servers.entries()) {
      const request = kind === 'ping' ? getPingRequest(server) :
        { availability: true, vlessKey: server.key, obfuscation: !!data.obfuscation };
      if (request) checks.push({ index, request });
    }
    if (!checks.length) return { error: 'Нет серверов для проверки' };

    run.progress.total = checks.length;
    publishServerCheck(kind, run.progress);
    const cacheName = kind === 'ping' ? 'pingCache' : 'availabilityCache';
    let nextCheck = 0;
    let pending = [];
    let writes = Promise.resolve();

    async function saveResults(batch) {
      const cache = (await chrome.storage.local.get(cacheName))[cacheName] || {};
      if (run.cancelled) return;
      const entry = cache[id];
      const previous = entry?.results ? (entry.version === version ? entry.results : {}) : entry || {};
      cache[id] = { version, results: { ...previous, ...Object.fromEntries(batch) } };
      if (kind === 'availability' && run.progress.done + batch.length === checks.length) {
        cache[id].target = 'telegram';
        cache[id].checkedAt = Date.now();
      }
      await chrome.storage.local.set({ [cacheName]: cache });
      run.progress.done += batch.length;
      publishServerCheck(kind, run.progress);
    }

    async function worker() {
      while (nextCheck < checks.length && !run.cancelled) {
        const { index, request } = checks[nextCheck++];
        const result = await queueServerCheck(request, run);
        if (run.cancelled) return;
        const failed = result?.error === 'Ошибка проверки' || (kind === 'availability' &&
          result?.error && !['Недоступен', 'Таймаут проверки'].includes(result.error));
        const value = result?.success && Number.isFinite(result.ms) ? result.ms :
          (failed ? 'ошибка' : null);
        pending.push([index, value]);
        if (pending.length >= MAX_SERVER_CHECKS) {
          const batch = pending;
          pending = [];
          writes = writes.then(() => saveResults(batch));
          await writes;
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(checks.length, snapshot ? 5 : MAX_SERVER_CHECKS) }, worker));
    if (pending.length && !run.cancelled) await saveResults(pending);
    return {};
  } catch (error) {
    run.cancelled = true;
    console.error('Server check failed:', error);
    return { error: 'Ошибка проверки' };
  } finally {
    if (serverCheckRuns[kind] === run) {
      delete serverCheckRuns[kind];
      publishServerCheck(kind, null);
    }
  }
}

function showErrorOnActiveTab(errorMessage) {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    if (!tabs || !tabs[0]) return;
    const tab = tabs[0];
    if (!tab.url || /^(chrome|opera|about|edge|moz-extension|chrome-extension):/.test(tab.url)) return;

    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (msg) => {
        const prev = document.getElementById('vlinx-err');
        if (prev) prev.remove();

        const d = document.createElement('div');
        d.id = 'vlinx-err';
        d.style.cssText = 'position:fixed;bottom:16px;left:16px;background:#1a1a2e;color:#e0e0e0;border:1px solid #c0392b;border-radius:8px;padding:12px 36px 12px 14px;max-width:380px;font-family:monospace;font-size:12px;line-height:1.5;z-index:2147483647;box-shadow:0 4px 20px rgba(0,0,0,.6);word-break:break-word';

        const title = document.createElement('b');
        title.style.cssText = 'display:block;color:#e74c3c;margin-bottom:4px';
        title.textContent = 'VLINX — ошибка запуска';

        const body = document.createElement('span');
        body.textContent = msg;

        const btn = document.createElement('button');
        btn.style.cssText = 'position:absolute;top:8px;right:10px;background:none;border:none;color:#999;cursor:pointer;font-size:18px;line-height:1;padding:0';
        btn.textContent = '×';
        btn.onclick = () => d.remove();

        d.appendChild(title);
        d.appendChild(body);
        d.appendChild(btn);
        document.body.appendChild(d);
      },
      args: [errorMessage]
    });
  });
}

function logPort(where, port) {
  console.log(`[VLINX] ${where}: proxyPort = ${port}`);
}

// Резолвит актуальный ключ по active, с фолбэком на сохранённый vlessKey
function resolveActiveKey(data) {
  if (data.active?.type === 'sub' && data.vlessKey) return data.vlessKey;
  const active = data.active;
  if (active) {
    if (active.type === 'sub') {
      const sub = (data.subscriptions || []).find(s => s.id === active.subId);
      if (sub && sub.servers && sub.servers[active.serverIdx]) return sub.servers[active.serverIdx].key;
    } else if (active.type === 'manual') {
      const mk = (data.manualKeys || []).find(k => k.id === active.keyId);
      if (mk) return mk.key;
    }
  }
  return data.vlessKey || null;
}

// Режим локального прокси: Xray запускает другой браузер, здесь только узнаём его порт
function getLocalProxyPort(callback) {
  chrome.runtime.sendNativeMessage(NATIVE_HOST, { status: true }, (response) => {
    if (chrome.runtime.lastError) {
      callback(null, chrome.runtime.lastError.message);
      return;
    }
    if (response && response.running && response.port) {
      callback(response.port, null);
    } else {
      callback(null, 'Локальный прокси не запущен');
    }
  });
}

function startupConnect() {
  chrome.storage.local.get(['isConnected', 'vlessKey', 'proxyPort', 'subscriptions', 'manualKeys', 'active', 'useLocalProxy'], (data) => {
    if (!data.isConnected) return;

    if (data.useLocalProxy) {
      getLocalProxyPort((port, err) => {
        if (port) {
          logPort('startupConnect/local', port);
          chrome.storage.local.set({ proxyPort: port, startupError: null }, () => applyProxySettings(port));
        } else {
          chrome.storage.local.set({ startupError: err });
        }
      });
      return;
    }

    const vlessKey = resolveActiveKey(data);

    if (!vlessKey) {
      chrome.storage.local.set({ isConnected: false });
      return;
    }

    chrome.storage.local.get('obfuscation', (obfData) => {
      const obfuscation = !!obfData.obfuscation;
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { vlessKey, obfuscation }, (response) => {
        if (chrome.runtime.lastError) {
          const err = chrome.runtime.lastError.message;
          chrome.storage.local.set({ isConnected: false, startupError: err });
          showErrorOnActiveTab('Не удалось запустить Xray: ' + err);
          return;
        }
        if (response && response.success) {
          const port = response.port || 1080;
          logPort('startupConnect', port);
          chrome.storage.local.set({ vlessKey, proxyPort: port, startupError: null }, () => applyProxySettings(port));
        } else {
          const err = (response && response.error) || 'Нет ответа от native host';
          chrome.storage.local.set({ startupError: err });
          showErrorOnActiveTab('Не удалось запустить Xray: ' + err);
        }
      });
    });
  });
}

function normalizeDomainPattern(pattern) {
  return pattern.split('.').map(label => {
    if (!/[^\x00-\x7f]/.test(label)) return label.toLowerCase();
    try {
      return new URL(`http://${label}`).hostname;
    } catch {
      return label;
    }
  }).join('.');
}

function generatePACScript(domainMap, proxyPort = 1080, inverted = false, excludeIPs = false) {
  const patterns = Object.entries(domainMap || {})
    .flatMap(([mainDomain, relatedDomains]) => [mainDomain, ...relatedDomains])
    .map(normalizeDomainPattern);
  const encodedPatterns = JSON.stringify(patterns).replace(/[^\x00-\x7f]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const proxy = `SOCKS5 127.0.0.1:${proxyPort}`;
  return `
    ${excludeIPs ? isIPHost.toString() : ''}
    function FindProxyForURL(url, host) {
      ${excludeIPs ? 'if (isIPHost(host)) return "DIRECT";' : ''}
      const patterns = ${encodedPatterns};
      for (const pattern of patterns) {
        if (shExpMatch(host, pattern)) {
          return ${JSON.stringify(inverted ? 'DIRECT' : proxy)};
        }
      }
      return ${JSON.stringify(inverted ? proxy : 'DIRECT')};
    }
  `;
}

function applyProxySettings(proxyPort = 1080) {
  console.log('[VLINX] applyProxySettings called with port =', proxyPort);
  chrome.storage.local.get(['domainMap', 'globalProxy', 'invertedProxy', 'excludedDomainMap', 'excludeIPs'], (data) => {
    const inverted = !!(data.globalProxy || data.invertedProxy);
    const domainMap = (inverted ? data.excludedDomainMap : data.domainMap) || {};
    const proxySettings = {
      mode: 'pac_script',
      pacScript: { data: generatePACScript(domainMap, proxyPort, inverted, data.excludeIPs) }
    };
    chrome.proxy.settings.set({ value: proxySettings, scope: 'regular' }, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        const message = 'Ошибка настройки прокси: ' + error.message;
        console.error(message);
        chrome.storage.local.set({ startupError: message });
        return;
      }
      chrome.storage.local.get('startupError', data => {
        if (data.startupError?.startsWith('Ошибка настройки прокси: ')) {
          chrome.storage.local.set({ startupError: null });
        }
      });
      console.log('Proxy settings applied with PAC script on port', proxyPort);
    });
  });
}

function trackRequests() {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      const mainUrl = new URL(details.initiator || details.url);
      const relatedUrl = new URL(details.url);
      const mainDomain = mainUrl.hostname;
      const relatedDomain = relatedUrl.hostname;

      if (mainDomain !== relatedDomain) {
        chrome.storage.local.get(['domainMap', 'noAutoRelated', 'invertedProxy', 'globalProxy', 'excludeIPs'], (data) => {
          if (data.globalProxy || data.invertedProxy) return;
          if (data.excludeIPs && (isIPHost(mainDomain) || isIPHost(relatedDomain))) return;
          const domainMap = data.domainMap || {};
          const noAutoRelated = data.noAutoRelated || {};
          let updated = false;

          for (const pattern in domainMap) {
            if (shExpMatch(mainDomain, pattern)) {
              if (!noAutoRelated[pattern]) {
                if (!domainMap[pattern].includes(relatedDomain)) {
                  domainMap[pattern].push(relatedDomain);
                  updated = true;
                }
              }
              break;
            }
          }

          if (updated) {
            chrome.storage.local.set({ domainMap });
          }
        });
      }
    },
    { urls: ["<all_urls>"] },
    []
  );
}

async function checkXrayStatus() {
  if (watching(await chrome.storage.local.get(watchSettings))) return;
  chrome.runtime.sendNativeMessage(NATIVE_HOST, { status: true }, (response) => {
    if (chrome.runtime.lastError) {
      console.error('Native error:', chrome.runtime.lastError.message);
      return;
    }

    const isRunning = response && response.running;
    const actualPort = response && response.port ? response.port : null;

    chrome.storage.local.get(
      ['isConnected', 'proxyPort', 'vlessKey', 'obfuscation', 'subscriptions', 'manualKeys', 'active', 'useLocalProxy', 'autoReconnect'],
      (data) => {
        const isConnected = data.isConnected || false;
        const proxyPort = data.proxyPort || 1080;

        if (data.useLocalProxy) {
          if (isConnected && isRunning && actualPort && actualPort !== proxyPort) {
            console.warn('[VLINX] Local proxy port changed:', proxyPort, '->', actualPort);
            chrome.storage.local.set({ proxyPort: actualPort }, () => applyProxySettings(actualPort));
          }
          return;
        }

        if (watching(data)) return;
        if (isConnected && !isRunning) {
          const vlessKey = resolveActiveKey(data);
          const obfuscation = !!data.obfuscation;
          if (vlessKey) {
            chrome.runtime.sendNativeMessage(NATIVE_HOST, { vlessKey, obfuscation }, (restartResponse) => {
              if (restartResponse && restartResponse.success) {
                const newPort = restartResponse.port || 1080;
                logPort('checkXrayStatus/restart', newPort);
                chrome.storage.local.set({ proxyPort: newPort, startupError: null }, () => applyProxySettings(newPort));
                console.log('Xray restarted successfully');
              } else {
                const err = restartResponse ? restartResponse.error : 'Нет ответа при перезапуске';
                console.error('Failed to restart Xray:', err);
                chrome.storage.local.set({ startupError: err });
                showErrorOnActiveTab('Не удалось перезапустить Xray: ' + err);
              }
            });
          }
        } else if (!isConnected && isRunning) {
          chrome.runtime.sendNativeMessage(NATIVE_HOST, { stop: true }, () => {
            chrome.proxy.settings.clear({ scope: 'regular' });
          });
        } else if (isConnected && isRunning && actualPort && actualPort !== proxyPort) {
          console.warn('[VLINX] Port mismatch: storage =', proxyPort, ', actual =', actualPort);
          chrome.storage.local.set({ proxyPort: actualPort }, () => applyProxySettings(actualPort));
        }
      }
    );
  });
}

function getDeviceId() {
  return new Promise(resolve => {
    chrome.storage.local.get('deviceId', data => {
      if (data.deviceId) { resolve(data.deviceId); return; }
      const id = crypto.randomUUID();
      chrome.storage.local.set({ deviceId: id });
      resolve(id);
    });
  });
}

function fetchSubscription(subUrl) {
  return new Promise((resolve) => {
    getDeviceId().then(deviceId => {
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { subscription: subUrl, deviceId }, async (response) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        try {
          if (response && response.encoding === 'gzip-base64') {
            const bytes = Uint8Array.from(atob(response.data), c => c.charCodeAt(0));
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
            response = JSON.parse(await new Response(stream).text());
          }
          resolve(response || { success: false, error: 'No response' });
        } catch (error) {
          resolve({ success: false, error: 'Subscription decode failed: ' + error.message });
        }
      });
    });
  });
}

const subscriptionRefreshes = new Map();
let subscriptionWrites = Promise.resolve();

function refreshSavedSubscription(id) {
  if (subscriptionRefreshes.has(id)) return subscriptionRefreshes.get(id);

  const refresh = (async () => {
    const data = await chrome.storage.local.get('subscriptions');
    const sub = (data.subscriptions || []).find((item) => item.id === id);
    if (!sub) return { success: false, error: 'Подписка не найдена' };

    const result = await fetchSubscription(sub.url);
    if (!result.success || !Array.isArray(result.servers) || !result.servers.length) {
      return { success: false, error: result.error || 'Не удалось обновить подписку' };
    }

    const write = subscriptionWrites.then(async () => {
      const { subscriptions = [], active, vlessKey } = await chrome.storage.local.get(['subscriptions', 'active', 'vlessKey']);
      const index = subscriptions.findIndex((item) => item.id === id && item.url === sub.url);
      if (index < 0) return { success: false, error: 'Подписка не найдена' };

      const current = subscriptions[index];
      subscriptions[index] = { ...current, servers: result.servers, info: result.info, updatedAt: Date.now() };
      const changes = { subscriptions };
      if (active?.type === 'sub' && active.subId === id) {
        const key = vlessKey || current.servers?.[active.serverIdx]?.key;
        const serverIndex = result.servers.findIndex((server) => server.key === key);
        if (serverIndex !== active.serverIdx) changes.active = { ...active, serverIdx: serverIndex };
      }
      await chrome.storage.local.set(changes);
      return { success: true, count: result.servers.length };
    });
    subscriptionWrites = write.catch(() => {});
    return write;
  })().catch(error => ({
    success: false,
    error: /quota|QUOTA_BYTES/i.test(error?.message || '')
      ? 'Не хватает места в хранилище расширения. Обновите и перезагрузите VLINX.'
      : 'Не удалось обновить подписку: ' + (error?.message || 'неизвестная ошибка')
  }))
    .finally(() => subscriptionRefreshes.delete(id));
  subscriptionRefreshes.set(id, refresh);
  return refresh;
}

async function refreshSubscription() {
  const { subscriptions = [] } = await chrome.storage.local.get('subscriptions');
  const updated = await Promise.all(subscriptions.map((sub) => refreshSavedSubscription(sub.id)));
  const data = await chrome.storage.local.get(['subscriptions', 'active', 'isConnected', 'useLocalProxy', 'autoReconnect']);
  if (watching(data)) return;

  // Если активен сервер из подписки — переподключаем с новым ключом
  const active = data.active;
  if (data.isConnected && !data.useLocalProxy && active && active.type === 'sub') {
    const index = subscriptions.findIndex((sub) => sub.id === active.subId);
    if (!updated[index]?.success) return;
    const sub = (data.subscriptions || []).find((item) => item.id === active.subId);
    if (sub?.servers?.[active.serverIdx]) {
      const key = sub.servers[active.serverIdx].key;
      chrome.storage.local.set({ vlessKey: key });
      chrome.storage.local.get('obfuscation', (obfData) => {
        const obfuscation = !!obfData.obfuscation;
        chrome.runtime.sendNativeMessage(NATIVE_HOST, { vlessKey: key, obfuscation }, (r) => {
          if (r && r.success) {
            const newPort = r.port || 1080;
            logPort('refreshSubscription', newPort);
            chrome.storage.local.set({ proxyPort: newPort }, () => applyProxySettings(newPort));
          }
        });
      });
    }
  }
}

const DAY = 24 * 60 * 60 * 1000;
const WATCH = 'vpnHealth';
const watchSettings = ['autoReconnect', 'isConnected', 'useLocalProxy'];
let revision = 0;
let monitoring = false;
let scanning = false;
let connectionQueue = Promise.resolve();

function manageConnection(task) {
  const operation = connectionQueue.then(task);
  connectionQueue = operation.catch(() => {});
  return operation;
}

function watching(data) {
  return data.autoReconnect && data.isConnected && !data.useLocalProxy;
}

async function ensureAlarm(name, minutes, enabled = true) {
  const alarm = await chrome.alarms.get(name);
  if (!enabled) {
    if (alarm) await chrome.alarms.clear(name);
  } else if (alarm?.periodInMinutes !== minutes) {
    await chrome.alarms.create(name, { periodInMinutes: minutes });
  }
}

async function syncWatch() {
  const settings = await chrome.storage.local.get(watchSettings);
  await ensureAlarm(WATCH, 1, !!watching(settings));
}

function sources(data) {
  return [
    ...(data.subscriptions || []).map(sub => ({
      id: sub.id, source: 'sub:' + sub.id, version: sub.updatedAt ?? null,
      servers: sub.servers || []
    })),
    ...(data.manualKeys || []).map(item => ({
      id: item.id, source: 'manual:' + item.id, version: null,
      servers: [item]
    }))
  ];
}

async function scanAvailability() {
  if (scanning || serverCheckRuns.availability) return;
  scanning = true;
  try {
    const epoch = scanEpoch;
    const settings = await chrome.storage.local.get([...watchSettings, 'availabilityDue', 'availabilityTarget']);
    if (!watching(settings) || (settings.availabilityTarget === 'telegram' && settings.availabilityDue > Date.now())) return;
    const data = await chrome.storage.local.get(['subscriptions', 'manualKeys', 'availabilityCache', 'obfuscation']);
    let due = Date.now() + DAY;
    for (const item of sources(data)) {
      if (!item.servers.length) continue;
      const cached = data.availabilityCache?.[item.id];
      const expires = (cached?.checkedAt || 0) + DAY;
      if (cached?.target === 'telegram' && cached.version === item.version && expires > Date.now()) {
        due = Math.min(due, expires);
        continue;
      }
      if (epoch !== scanEpoch || serverCheckRuns.availability) return;
      const result = await startServerCheck('availability', item.source, data);
      if (result.error || epoch !== scanEpoch) return;
    }
    if (epoch === scanEpoch) await chrome.storage.local.set({ availabilityDue: due, availabilityTarget: 'telegram' });
  } finally {
    scanning = false;
  }
}

function hasRussianLabel(value) {
  const text = String(value || '').normalize('NFKC').toLowerCase();
  return /🇷🇺|росси|russia|москв|петербург|moscow|moskva|petersburg|(?:^|[^\p{L}])(?:ru|rus|рф|ру|рус|msk|мск|spb|спб)(?!\p{L})/u.test(text);
}

function hasRussianHost(host) {
  return typeof host === 'string' && hasRussianLabel(host.split('.')[0]);
}

function excludedServer(server) {
  if ([server.name, server.country, server.countryCode, server.region].some(hasRussianLabel) || hasRussianHost(server.host)) return true;
  const key = server.key.trim();
  try {
    if (key.startsWith('{')) {
      const config = JSON.parse(key);
      const primary = config.outbounds?.[0];
      if (!primary || /^freedom$/i.test(primary.protocol)) return true;
      const settings = primary.settings;
      const endpoint = settings?.vnext?.[0] || settings?.servers?.[0] || settings;
      return [config.remarks, config.country, config.countryCode, config.region, primary.tag].some(hasRussianLabel) ||
        hasRussianHost(endpoint?.address);
    }
    if (/^vless:\/\//i.test(key)) {
      const url = new URL(key);
      return hasRussianHost(url.hostname) || hasRussianLabel(decodeURIComponent(url.hash));
    }
    return false;
  } catch {
    return true;
  }
}

function alternatives(data, current) {
  const active = data.active;
  if (active?.type !== 'sub' || !active.subId) return [];
  const sub = data.subscriptions?.find(item => item.id === active.subId);
  const entry = data.availabilityCache?.[active.subId];
  if (!sub || !entry || entry.version !== (sub.updatedAt ?? null)) return [];
  const candidates = [];
  for (const [serverIdx, server] of (sub.servers || []).entries()) {
    const ms = entry.results?.[serverIdx];
    if (typeof server?.key !== 'string' || !server.key || server.key === current || !Number.isFinite(ms) || ms < 0 || excludedServer(server)) continue;
    candidates.push({ key: server.key, ms, active: { ...active, serverIdx } });
  }
  return candidates.sort((a, b) => a.ms - b.ms);
}

function allowedExit(result) {
  return result?.success && /^[A-Z]{2}$/.test(result.country) && !['RU', 'XX', 'ZZ', 'EU'].includes(result.country);
}

const checkTunnel = () => runNativeServerCheck({ healthCheck: true }, 21000);

async function savePort(port, changes = {}) {
  await chrome.storage.local.set({ ...changes, proxyPort: port, startupError: null });
  applyProxySettings(port);
}

async function recoverVPN(epoch) {
  if (epoch !== revision) return;
  const data = await chrome.storage.local.get([...watchSettings, 'vlessKey', 'obfuscation', 'active',
    'subscriptions', 'manualKeys', 'availabilityCache', 'recoveryOffset']);
  const original = data.vlessKey || resolveActiveKey(data);
  if (!original || !watching(data) || epoch !== revision) return;
  const obfuscation = !!data.obfuscation;
  const connect = (vlessKey, forceRestart = false) =>
    runNativeServerCheck({ vlessKey, obfuscation, forceRestart }, 35000);
  const restarted = await connect(original, true);
  if (epoch !== revision || !restarted) return;
  if (restarted.success) {
    await savePort(restarted.port || 1080);
    const health = await checkTunnel();
    if (epoch !== revision || !health?.unreachable) return;
  }

  const unique = new Map();
  for (const candidate of alternatives(data, original)) {
    if (!unique.has(candidate.key)) unique.set(candidate.key, candidate);
  }
  const candidates = [...unique.values()];
  const offset = data.recoveryOffset || 0;
  const count = Math.min(3, candidates.length);
  for (let i = 0; i < count; i++) {
    if (epoch !== revision) return;
    const { key, active } = candidates[(offset + i) % candidates.length];
    const probe = await queueServerCheck({ availability: true, verifyCandidate: true, vlessKey: key, obfuscation }, {});
    if (epoch !== revision) return;
    if (!allowedExit(probe)) continue;
    let accepted = false;
    try {
      const result = await connect(key);
      if (epoch !== revision) return;
      if (result?.success && allowedExit(await runNativeServerCheck({ verifyExit: true }, 21000)) && epoch === revision) {
        await savePort(result.port || 1080, { active, vlessKey: key, recoveryOffset: 0 });
        accepted = true;
        return;
      }
    } finally {
      if (!accepted) {
        const restored = await connect(original);
        if (restored?.success) await savePort(restored.port || 1080);
      }
    }
  }
  if (epoch === revision && count < candidates.length) {
    await chrome.storage.local.set({ recoveryOffset: (offset + count) % candidates.length });
  }
}

async function monitorVPN() {
  if (monitoring) return;
  monitoring = true;
  try {
    const epoch = revision;
    const data = await chrome.storage.local.get([...watchSettings, 'proxyPort', 'recoveryOffset']);
    if (!watching(data) || epoch !== revision) return;
    const health = await checkTunnel();
    if (epoch !== revision) return;
    if (health?.success) {
      if (data.recoveryOffset) await chrome.storage.local.remove('recoveryOffset');
      if (health.port !== data.proxyPort) await savePort(health.port);
    } else if (health?.unreachable) {
      await manageConnection(() => recoverVPN(epoch));
    } else {
      console.warn('VLINX: проверка VPN не выполнена', health?.error || 'Нет ответа');
    }
  } finally {
    monitoring = false;
  }
}

let scanEpoch = 0;
function invalidateScan() {
  scanEpoch++;
  const run = serverCheckRuns.availability;
  if (run?.automatic) run.cancelled = true;
  return chrome.storage.local.remove('availabilityDue');
}

ensureAlarm('refreshSubscription', 24 * 60).catch(console.error);
syncWatch().catch(console.error);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'refreshSubscription') refreshSubscription().catch(console.error);
  if (alarm.name === WATCH) {
    monitorVPN().catch(console.error);
    scanAvailability().catch(console.error);
  }
});

let extensionUpdate = null;

chrome.storage.local.get('extensionUpdateStatus', data => {
  if (data.extensionUpdateStatus?.phase === 'checking' && !extensionUpdate) {
    chrome.storage.local.set({ extensionUpdateStatus: { phase: 'error', error: 'Обновление прервано. Повторите попытку.' } });
  }
});

function updateExtension() {
  if (extensionUpdate) return extensionUpdate;
  extensionUpdate = (async () => {
    await chrome.storage.local.set({ extensionUpdateStatus: { phase: 'checking', deadline: Date.now() + 70000 } });
    const result = await new Promise(resolve => {
      let settled = false;
      const port = chrome.runtime.connectNative(NATIVE_HOST);
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
        port.disconnect();
      };
      const timer = setTimeout(() => finish({ success: false, error: 'Истекло время обновления' }), 65000);
      port.onMessage.addListener(response => finish(response || { success: false, error: 'Пустой ответ системного обработчика' }));
      port.onDisconnect.addListener(() => {
        const error = chrome.runtime.lastError;
        finish({ success: false, error: error?.message || 'Нет ответа от системного обработчика' });
      });
      port.postMessage({ updateExtension: true });
    });
    const status = result.success
      ? { phase: result.updated ? 'updated' : 'current', version: result.version }
      : { phase: 'error', error: result.error || 'Не удалось обновить расширение' };
    await chrome.storage.local.set({ extensionUpdateStatus: status });
    return result;
  })().catch(async error => {
    const result = { success: false, error: error.message };
    await chrome.storage.local.set({ extensionUpdateStatus: { phase: 'error', error: result.error } });
    return result;
  }).finally(() => { extensionUpdate = null; });
  return extensionUpdate;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove('extensionUpdateStatus');
});

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'updateExtension') {
    updateExtension().then(sendResponse, error => {
      sendResponse({ success: false, error: error.message });
    });
    return true;
  }

  if (request.action === 'refreshSavedSubscription') {
    refreshSavedSubscription(request.id).then(sendResponse);
    return true;
  }

  if (request.action === 'startServerCheck' && ['ping', 'availability'].includes(request.kind)) {
    startServerCheck(request.kind, request.source).then(sendResponse);
    return true;
  }

  if (request.action === 'getServerChecks') {
    sendResponse(Object.fromEntries(Object.entries(serverCheckRuns).map(([kind, run]) => [kind, run.progress])));
    return;
  }

  if (request.action === 'clearServerChecks') {
    revision++;
    invalidateScan().catch(console.error);
    for (const run of Object.values(serverCheckRuns)) run.cancelled = true;
    chrome.storage.local.set({ pingCache: {}, availabilityCache: {} }).then(() => sendResponse());
    return true;
  }

  console.log('Received action:', request.action);

  if (request.action === 'fetchSubscription') {
    fetchSubscription(request.subscriptionUrl).then(sendResponse);
    return true;
  }

  if (request.action === 'ping') {
    chrome.runtime.sendNativeMessage(NATIVE_HOST, { ping: true, host: request.host, port: request.port }, (response) => {
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
        return;
      }
      sendResponse(response || { success: false, error: 'No response' });
    });
    return true;
  }

  if (request.action === 'getActiveKey') {
    chrome.storage.local.get(['subscriptions', 'manualKeys', 'active', 'vlessKey'], data => {
      sendResponse({ key: resolveActiveKey(data) });
    });
    return true;
  }

  if (request.action === 'connect' || request.action === 'disconnect') {
    revision++;
    manageConnection(() => new Promise(resolve => handleConnection(request, resolve)))
      .then(sendResponse, () => sendResponse({ status: 'Error: Ошибка подключения' }));
    return true;
  }
});

function handleConnection(request, sendResponse) {
  if (request.action === 'connect') {
    chrome.storage.local.get(['obfuscation', 'useLocalProxy'], (obfData) => {
      if (obfData.useLocalProxy) {
        getLocalProxyPort((proxyPort, err) => {
          if (!proxyPort) {
            sendResponse({ status: 'Error: ' + err });
            return;
          }
          logPort('connect/local', proxyPort);
          chrome.storage.local.set({ isConnected: true, proxyPort }, () => {
            applyProxySettings(proxyPort);
            sendResponse({ status: 'Connected' });
          });
        });
        return;
      }
      const obfuscation = !!obfData.obfuscation;
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { vlessKey: request.vlessKey, obfuscation }, (response) => {
        console.log('Native response:', response);

        if (chrome.runtime.lastError) {
          console.error('Native error:', chrome.runtime.lastError.message);
          sendResponse({ status: 'Error: Native host not found: ' + chrome.runtime.lastError.message });
          return;
        }

        if (response && response.success) {
          const proxyPort = response.port || 1080;
          logPort('connect', proxyPort);
          chrome.storage.local.set({ isConnected: true, proxyPort }, () => {
            applyProxySettings(proxyPort);
            sendResponse({ status: 'Connected' });
          });
        } else {
          console.error('Native response error:', response ? response.error : 'No response');
          sendResponse({ status: 'Error: ' + (response ? response.error : 'No response from native host') });
        }
      });
    });
  } else if (request.action === 'disconnect') {
    chrome.storage.local.get('useLocalProxy', (localData) => {
      if (localData.useLocalProxy) {
        chrome.proxy.settings.clear({ scope: 'regular' }, () => {
          chrome.storage.local.set({ isConnected: false });
          sendResponse({ status: 'Disconnected' });
        });
        return;
      }
      stopNative(sendResponse);
    });
  }
}

function stopNative(sendResponse) {
  console.log('Sending stop to native');
  chrome.runtime.sendNativeMessage(NATIVE_HOST, { stop: true }, (response) => {
    console.log('Native response:', response);

    if (chrome.runtime.lastError) {
      console.error('Native error:', chrome.runtime.lastError.message);
      sendResponse({ status: 'Error: Native host not found: ' + chrome.runtime.lastError.message });
      return;
    }

    chrome.proxy.settings.clear({ scope: 'regular' }, () => {
      console.log('Proxy settings cleared');
      chrome.storage.local.set({ isConnected: false });
      sendResponse({ status: 'Disconnected' });
    });
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const settingsChanged = watchSettings.some(key => changes[key]);
  const sourcesChanged = changes.subscriptions || changes.manualKeys || changes.obfuscation;
  if (settingsChanged || sourcesChanged || changes.active || changes.vlessKey) revision++;
  if (settingsChanged) syncWatch().catch(console.error);
  if (settingsChanged || sourcesChanged) invalidateScan().catch(console.error);
  if (changes.domainMap || changes.globalProxy || changes.invertedProxy || changes.excludedDomainMap || changes.excludeIPs) {
    chrome.storage.local.get(['isConnected', 'proxyPort'], (data) => {
      if (data.isConnected) {
        const proxyPort = data.proxyPort || 1080;
        applyProxySettings(proxyPort);
      }
    });
  }
});

function shExpMatch(str, pattern) {
  pattern = normalizeDomainPattern(pattern);
  const escapedPattern = pattern.replace(/([.+^$[\]\\(){}|-])/g, '\\$1');
  const regexPattern = escapedPattern.replace(/\*/g, '.*').replace(/\?/g, '.');
  const regex = new RegExp(`^${regexPattern}$`);
  return regex.test(str);
}

chrome.runtime.onStartup.addListener(startupConnect);
chrome.runtime.onInstalled.addListener(startupConnect);

// Даём startupConnect время отработать перед первой проверкой
setTimeout(() => checkXrayStatus().catch(console.error), 10 * 1000);
setInterval(() => checkXrayStatus().catch(console.error), 30 * 1000);
trackRequests();
