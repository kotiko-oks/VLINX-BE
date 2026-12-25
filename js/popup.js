document.addEventListener('DOMContentLoaded', async () => {
  const resetButton = document.getElementById('reset');
  const addDomainButton = document.getElementById('addDomain');
  const removeDomainButton = document.getElementById('removeDomain');
  const currentDomainElement = document.getElementById('currentDomain');
  const statusElement = document.getElementById('status');
  const connectButton = document.getElementById('connect');
  const disconnectButton = document.getElementById('disconnect');

  const sourceSelect = document.getElementById('sourceSelect');
  const serverSelect = document.getElementById('serverSelect');
  const serverSelectContainer = document.getElementById('serverSelectContainer');
  const subscriptionInfo = document.getElementById('subscriptionInfo');
  const pingBtn = document.getElementById('pingBtn');
  const availabilityBtn = document.getElementById('availabilityBtn');
  const checkProgress = document.getElementById('checkProgress');
  const copySourceBtn = document.getElementById('copySource');
  const refreshSourceBtn = document.getElementById('refreshSource');
  const sourceRefreshStatus = document.getElementById('sourceRefreshStatus');
  const copyServerBtn = document.getElementById('copyServer');
  const useLocalProxyCheckbox = document.getElementById('useLocalProxy');
  const sourceSection = document.getElementById('sourceSection');

  let currentDomain = '';
  try {
    const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const currentUrl = new URL(currentTab?.url || currentTab?.pendingUrl || '');
    if (['http:', 'https:'].includes(currentUrl.protocol)) {
      currentDomain = currentUrl.hostname;
    }
  } catch {
    currentDomain = '';
  }
  currentDomainElement.value = currentDomain;
  currentDomainElement.placeholder = currentDomain ? '' : 'Нет доступного домена';

  const data = await chrome.storage.local.get([
    'vlessKey', 'domainMap', 'isConnected', 'startupError', 'invertedProxy', 'excludedDomainMap', 'globalProxy', 'excludeIPs',
    'subscriptions', 'manualKeys', 'active', 'useLocalProxy', 'pingCache', 'availabilityCache'
  ]);
  let excludeIPs = !!data.excludeIPs;
  const inverted = !!(data.globalProxy || data.invertedProxy);
  const mapKey = inverted ? 'excludedDomainMap' : 'domainMap';
  const flagsKey = inverted ? 'excludedNoAutoRelated' : 'noAutoRelated';
  const domainMap = data[mapKey] || {};
  addDomainButton.title = inverted ? 'Исключить домен из VPN' : 'Добавить домен в VPN';
  removeDomainButton.title = inverted ? 'Убрать совпадающие исключения, вернуть VPN' : 'Удалить совпадающие правила VPN';
  let isConnected = data.isConnected || false;
  const startupError = data.startupError || null;
  let subscriptions = data.subscriptions || [];
  let manualKeys = data.manualKeys || [];
  let active = data.active || null;
  let useLocalProxy = !!data.useLocalProxy;

  let pingCache = data.pingCache || {};
  let availabilityCache = data.availabilityCache || {};
  let displayedServers = [];
  let displayedSourceId;
  let displayedVersion;
  let checkRuns = {};

  useLocalProxyCheckbox.checked = useLocalProxy;
  renderSources(subscriptions, manualKeys, active);
  applyLocalProxyMode();

  if (startupError) {
    chrome.storage.local.set({ startupError: null });
    updateStatus('Ошибка запуска');
    updateUI(false);
  } else {
    const realStatus = await checkProxyStatus();
    if (isConnected && !realStatus && useLocalProxy) {
      updateStatus('Локальный прокси не запущен');
    } else if (isConnected && !realStatus) {
      updateStatus('Прокси не работает, перезапускается...');
      const key = await getActiveKey();
      if (key) {
        chrome.runtime.sendMessage({ action: 'connect', vlessKey: key }, (response) => {
          if (response && response.status === 'Connected') {
            updateStatus('Прокси перезапущен');
          } else {
            updateStatus('Ошибка при перезапуске прокси');
            isConnected = false;
          }
          updateUI(isConnected);
        });
      }
    }

    updateDomainStatus();

    updateUI(isConnected);
  }

  pingBtn.addEventListener('click', () => startCheck('ping', pingBtn));
  availabilityBtn.addEventListener('click', () => startCheck('availability', availabilityBtn));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.excludeIPs) {
      excludeIPs = !!changes.excludeIPs.newValue;
      updateDomainStatus();
    }
    if (changes.active) {
      active = changes.active.newValue || null;
      if (isConnected && !useLocalProxy && active && !changes.subscriptions) {
        renderSources(subscriptions, manualKeys, active);
      }
    }
    if (changes.pingCache) pingCache = changes.pingCache.newValue || {};
    if (changes.availabilityCache) availabilityCache = changes.availabilityCache.newValue || {};
    if (changes.pingCache || changes.availabilityCache) updateServerLabels();
    if (changes.subscriptions || changes.manualKeys) {
      const selected = resolveSelectedActive();
      const key = resolveSelectedKey();
      if (changes.subscriptions) subscriptions = changes.subscriptions.newValue || [];
      if (changes.manualKeys) manualKeys = changes.manualKeys.newValue || [];
      if (changes.subscriptions && selected?.type === 'sub') {
        const servers = subscriptions.find((sub) => sub.id === selected.subId)?.servers || [];
        const index = servers.findIndex((server) => server.key === key);
        selected.serverIdx = index;
      }
      renderSources(subscriptions, manualKeys, selected);
      if (useLocalProxy) serverSelectContainer.classList.add('hidden');
    }
  });

  chrome.runtime.onMessage.addListener((request) => {
    if (request.action !== 'serverCheckProgress') return;
    checkRuns[request.kind] = request.progress;
    renderCheckProgress();
  });
  chrome.runtime.sendMessage({ action: 'getServerChecks' }).then((runs) => {
    checkRuns = runs || {};
    renderCheckProgress();
  }).catch(() => {});

  async function startCheck(kind, button) {
    const source = sourceSelect.value;
    button.disabled = true;
    checkProgress.textContent = 'Проверка…';
    try {
      const result = await chrome.runtime.sendMessage({ action: 'startServerCheck', kind, source });
      renderCheckProgress();
      if (result?.error && source === sourceSelect.value) checkProgress.textContent = result.error;
    } catch (_) {
      renderCheckProgress();
      if (source === sourceSelect.value) checkProgress.textContent = 'Ошибка проверки';
    }
  }

  function renderCheckProgress() {
    pingBtn.disabled = !!checkRuns.ping;
    availabilityBtn.disabled = !!checkRuns.availability;
    checkProgress.textContent = [
      ['Ping', checkRuns.ping], ['VPN', checkRuns.availability]
    ].flatMap(([label, run]) => {
      if (!run || run.source !== sourceSelect.value) return [];
      return [run.total ? `${label} ${run.done}/${run.total}` : `${label}…`];
    }).join(' · ');
  }

  sourceSelect.addEventListener('change', () => {
    const val = sourceSelect.value;
    sourceRefreshStatus.textContent = '';
    renderServerSelect(val, subscriptions, manualKeys);
    if (isConnected) autoReconnect();
  });

  refreshSourceBtn.addEventListener('click', async () => {
    const source = sourceSelect.value;
    const [type, id] = source.split(':');
    if (type !== 'sub') return;
    refreshSourceBtn.disabled = true;
    refreshSourceBtn.textContent = 'Загрузка…';
    sourceRefreshStatus.textContent = '';
    let result;
    try {
      result = await chrome.runtime.sendMessage({ action: 'refreshSavedSubscription', id });
    } catch (_) {
      result = null;
    } finally {
      refreshSourceBtn.disabled = false;
      refreshSourceBtn.textContent = 'Обновить';
    }
    if (source === sourceSelect.value) {
      sourceRefreshStatus.textContent = result?.success ?
        `Обновлено · серверов: ${result.count}` : result?.error || 'Не удалось обновить подписку';
    }
  });

  copySourceBtn.addEventListener('click', () => {
    const src = sourceSelect.value;
    if (!src) return;
    const [type, id] = src.split(':');
    let text = '';
    if (type === 'sub') {
      const sub = subscriptions.find(s => s.id === id);
      text = sub ? sub.url : '';
    } else {
      const mk = manualKeys.find(k => k.id === id);
      text = mk ? mk.key : '';
    }
    if (text) navigator.clipboard.writeText(text);
  });

  copyServerBtn.addEventListener('click', () => {
    const key = resolveSelectedKey();
    if (key) navigator.clipboard.writeText(key);
  });

  serverSelect.addEventListener('change', () => {
    sourceRefreshStatus.textContent = '';
    if (isConnected) autoReconnect(); 
  });

  useLocalProxyCheckbox.addEventListener('change', async () => {
    useLocalProxy = useLocalProxyCheckbox.checked;
    await chrome.storage.local.set({ useLocalProxy });
    applyLocalProxyMode();
    if (!isConnected) return;
    if (useLocalProxy) connectWithKey(null);
    else autoReconnect();
  });

  function applyLocalProxyMode() {
    sourceSection.classList.toggle('hidden', useLocalProxy);
    if (useLocalProxy) serverSelectContainer.classList.add('hidden');
    else renderServerSelect(sourceSelect.value, subscriptions, manualKeys, active);
  }

  function autoReconnect() {
    if (useLocalProxy) return;
    const key = resolveSelectedKey();
    if (!key) return;
    const newActive = resolveSelectedActive();
    chrome.storage.local.set({ active: newActive, vlessKey: key });
    active = newActive;
    connectWithKey(key);
  }

  function matchesCurrentDomain(pattern) {
    return shExpMatch(currentDomain, pattern) || domainMap[pattern].some(domain => shExpMatch(currentDomain, domain));
  }

  function updateDomainStatus() {
    if (excludeIPs && isIPHost(currentDomain)) {
      addDomainButton.classList.add('hidden');
      removeDomainButton.classList.add('hidden');
      updateStatus(isConnected ? `${currentDomain}: напрямую (IP исключены)` : 'Прокси отключен');
      return;
    }
    const listed = Object.keys(domainMap).some(matchesCurrentDomain);
    addDomainButton.classList.toggle('hidden', listed || !currentDomain);
    removeDomainButton.classList.toggle('hidden', !listed || !currentDomain);
    if (!currentDomain) {
      updateStatus(isConnected ? 'Прокси активен. Откройте сайт для настройки домена.' : 'Прокси отключен');
      return;
    }
    const usesVPN = inverted ? !listed : listed;
    updateStatus(isConnected
      ? `${currentDomain}: ${usesVPN ? 'через VPN' : 'напрямую'}`
      : 'Прокси отключен');
  }

  addDomainButton.addEventListener('click', async () => {
    if (!currentDomain) return;
    domainMap[currentDomain] = [];
    await chrome.storage.local.set({ [mapKey]: domainMap });
    updateDomainStatus();
  });

  removeDomainButton.addEventListener('click', async () => {
    if (!currentDomain) return;
    const matchingPatterns = Object.keys(domainMap).filter(matchesCurrentDomain);
    const flagData = await chrome.storage.local.get(flagsKey);
    const flags = flagData[flagsKey] || {};
    for (const pattern of matchingPatterns) {
      delete domainMap[pattern];
      delete flags[pattern];
    }
    await chrome.storage.local.set({ [mapKey]: domainMap, [flagsKey]: flags });
    updateDomainStatus();
  });

  connectButton.addEventListener('click', async () => {
    if (useLocalProxy) { connectWithKey(null); return; }
    const key = resolveSelectedKey();
    if (!key) { updateStatus('Выберите сервер или добавьте ключи в разделе "Ключи и подписки"'); return; }
    const newActive = resolveSelectedActive();
    await chrome.storage.local.set({ active: newActive, vlessKey: key });
    active = newActive;
    connectWithKey(key);
  });

  function resolveSelectedKey() {
    const src = sourceSelect.value;
    if (!src) return null;
    const [type, id] = src.split(':');
    if (type === 'sub') {
      const sub = subscriptions.find(s => s.id === id);
      if (!sub || !sub.servers.length) return null;
      if (serverSelect.selectedIndex < 0) return null;
      const idx = parseInt(serverSelect.value, 10) || 0;
      return sub.servers[idx] ? sub.servers[idx].key : null;
    } else {
      const mk = manualKeys.find(k => k.id === id);
      return mk ? mk.key : null;
    }
  }

  function resolveSelectedActive() {
    const src = sourceSelect.value;
    if (!src) return null;
    const [type, id] = src.split(':');
    if (type === 'sub') {
      return { type: 'sub', subId: id, serverIdx: parseInt(serverSelect.value, 10) || 0 };
    } else {
      return { type: 'manual', keyId: id };
    }
  }

  function connectWithKey(vlessKey) {
    updateStatus('Подключение...');
    chrome.runtime.sendMessage({ action: 'connect', vlessKey }, (response) => {
      if (response && response.status) {
        updateStatus(response.status);
        if (response.status === 'Connected') {
          isConnected = true;
          chrome.storage.local.set({ isConnected: true });
          updateUI(true);
          updateDomainStatus();
        }
      } else {
        updateStatus('Ошибка соединения');
      }
    });
  }

  disconnectButton.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'disconnect' }, (response) => {
      if (response && response.status) {
        updateStatus(response.status);
        if (response.status === 'Disconnected') {
          isConnected = false;
          chrome.storage.local.set({ isConnected: false });
          updateUI(false);
        }
      } else {
        updateStatus('Ошибка отключения');
      }
    });
  });

  resetButton.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'disconnect' }, () => {
      chrome.runtime.sendMessage({ action: 'clearServerChecks' }, () => { void chrome.runtime.lastError; });
      chrome.storage.local.set({
        isConnected: false,
        vlessKey: '',
        active: null,
      }, () => {
        isConnected = false;
        active = null;
        updateUI(false);
        updateStatus('Сброс завершен');
      });
    });
  });

  function updateUI(connected) {
    document.getElementById('connectionState').textContent = connected ? 'VPN подключён' : 'VPN отключён';
    connectButton.classList.toggle('hidden', connected);
    disconnectButton.classList.toggle('hidden', !connected);
  }

  function updateStatus(message) {
    statusElement.textContent = ['Прокси отключен', 'Disconnected'].includes(message) ? '' : message;
  }

  async function getActiveKey() {
    return new Promise(resolve => {
      chrome.runtime.sendMessage({ action: 'getActiveKey' }, r => resolve(r ? r.key : null));
    });
  }

  function formatBytes(n) {
    if (!n || isNaN(n)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return n.toFixed(2) + ' ' + units[i];
  }

  function formatExpire(ts) {
    if (!ts || isNaN(ts)) return '—';
    return new Date(ts * 1000).toLocaleDateString();
  }

  function resetSelect(select) {
    select.innerHTML = '<button type="button"><selectedcontent></selectedcontent></button>';
  }

  function renderSources(subs, manuals, active) {
    resetSelect(sourceSelect);
    sourceSelect.disabled = !subs.length && !manuals.length;
    copySourceBtn.disabled = sourceSelect.disabled;
    const addOpt = (value, label, group) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      group.appendChild(opt);
    };

    if (subs.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Подписки';
      subs.forEach(s => addOpt(`sub:${s.id}`, s.name || s.url, grp));
      sourceSelect.appendChild(grp);
    }

    if (manuals.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Мои ключи';
      manuals.forEach(k => addOpt(`manual:${k.id}`, k.name || k.key.slice(0, 40) + '…', grp));
      sourceSelect.appendChild(grp);
    }

    sourceRefreshStatus.textContent = sourceSelect.disabled
      ? 'Добавьте подписку или ключ в разделе «Ключи и подписки».' : '';

    // Восстанавливаем активный выбор
    if (active && !sourceSelect.disabled) {
      if (active.type === 'sub') sourceSelect.value = `sub:${active.subId}`;
      else sourceSelect.value = `manual:${active.keyId}`;
    }

    renderServerSelect(sourceSelect.value, subs, manuals, active);
  }

  function updateServerLabels() {
    const labels = [
      [pingCache[displayedSourceId], '', 'таймаут'],
      [availabilityCache[displayedSourceId], 'VPN ', 'недоступен']
    ];
    displayedServers.forEach((server, index) => {
      const name = server.name || server.host || `Сервер ${index + 1}`;
      const option = serverSelect.options[index];
      const label = document.createElement('span');
      label.className = 'server-name';
      label.textContent = name;
      option.replaceChildren(label);
      for (const [entry, prefix, failure] of labels) {
        const results = entry?.results ?
          (entry.version === displayedVersion ? entry.results : {}) : entry || {};
        if (!Object.hasOwn(results, index)) continue;
        const result = results[index];
        const text = typeof result === 'number' ? `${result} мс` : result ?? failure;
        const badge = document.createElement('span');
        badge.className = 'measurement' + (typeof result !== 'number' ? ' failed' : '');
        badge.textContent = prefix + text;
        option.append(' ', badge);
      }
      option.title = option.textContent;
      if (option.selected) {
        const current = serverSelect.querySelector('selectedcontent');
        current?.replaceChildren(...option.cloneNode(true).childNodes);
      }
    });
  }

  function renderServerSelect(srcValue, subs, manuals, active) {
    const [type, id] = srcValue.split(':');
    const sub = type === 'sub' && subs.find(s => s.id === id);
    const manual = type === 'manual' && manuals.find(k => k.id === id);
    refreshSourceBtn.classList.toggle('hidden', !sub);
    displayedSourceId = id;
    displayedVersion = sub?.updatedAt ?? null;
    displayedServers = sub?.servers || (manual ? [manual] : []);
    serverSelectContainer.classList.toggle('hidden', !displayedServers.length);
    pingBtn.classList.toggle('hidden', !displayedServers.length);
    resetSelect(serverSelect);
    displayedServers.forEach((server, index) => {
      const option = document.createElement('option');
      option.value = index;
      if (sub && active?.subId === id && active.serverIdx === index) option.selected = true;
      serverSelect.appendChild(option);
    });
    if (sub && active?.subId === id && active.serverIdx === -1) {
      serverSelect.selectedIndex = -1;
      sourceRefreshStatus.textContent = 'Прежнего ключа больше нет в подписке. Выберите сервер.';
    }
    updateServerLabels();
    renderCheckProgress();

    const u = sub?.info?.userinfo || {};
    const used = (u.upload || 0) + (u.download || 0);
    const parts = [];
    if (u.total) parts.push(`Трафик: ${formatBytes(used)} / ${formatBytes(u.total)}`);
    if (u.expire) parts.push(`до ${formatExpire(u.expire)}`);
    const updated = sub?.updatedAt ? new Date(sub.updatedAt).toLocaleString('ru-RU', {
      dateStyle: 'short', timeStyle: 'short'
    }) : '';
    subscriptionInfo.textContent = [parts.join(' · '), updated && 'Обновлено ' + updated].filter(Boolean).join('\n');
  }

  async function checkProxyStatus() {
    return new Promise((resolve) => {
      chrome.runtime.sendNativeMessage('com.example.vless_vpn', { status: true }, (response) => {
        if (chrome.runtime.lastError || !response) {
          resolve(false);
        } else {
          resolve(response.running);
        }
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

  function shExpMatch(str, pattern) {
    pattern = normalizeDomainPattern(pattern);
    const escapedPattern = pattern.replace(/([.+^$[\]\\(){}|-])/g, '\\$1');
    const regexPattern = escapedPattern.replace(/\*/g, '.*').replace(/\?/g, '.');
    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(str);
  }
});
