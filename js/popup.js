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
  const copyServerBtn = document.getElementById('copyServer');
  const useLocalProxyCheckbox = document.getElementById('useLocalProxy');
  const sourceSection = document.getElementById('sourceSection');

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const currentTab = tabs[0];
  const currentUrl = currentTab.url;
  const currentDomain = new URL(currentUrl).hostname;
  currentDomainElement.value = currentDomain;

  const data = await chrome.storage.local.get([
    'vlessKey', 'domainMap', 'isConnected', 'startupError',
    'subscriptions', 'manualKeys', 'active', 'useLocalProxy', 'pingCache', 'availabilityCache'
  ]);
  const domainMap = data.domainMap || {};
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

    const isDomainConnected = Object.keys(domainMap).some(mainDomain => shExpMatch(currentDomain, mainDomain));
    if (isDomainConnected) {
      removeDomainButton.classList.remove('hidden');
    } else {
      addDomainButton.classList.remove('hidden');
    }

    updateStatus(
      isConnected ? (
        isDomainConnected ?
        `Подключено к ${currentDomain}`
        : `Прокси активен, но ${currentDomain} не в списке VPN`
      ) : 'Прокси отключен'
    );

    updateUI(isConnected);
  }

  pingBtn.addEventListener('click', () => startCheck('ping', pingBtn));
  availabilityBtn.addEventListener('click', () => startCheck('availability', availabilityBtn));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.pingCache) pingCache = changes.pingCache.newValue || {};
    if (changes.availabilityCache) availabilityCache = changes.availabilityCache.newValue || {};
    if (changes.pingCache || changes.availabilityCache) updateServerLabels();
    if (changes.subscriptions || changes.manualKeys) {
      const selected = resolveSelectedActive();
      if (changes.subscriptions) subscriptions = changes.subscriptions.newValue || [];
      if (changes.manualKeys) manualKeys = changes.manualKeys.newValue || [];
      renderSources(subscriptions, manualKeys, selected);
      applyLocalProxyMode();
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
    renderServerSelect(val, subscriptions, manualKeys);
    if (isConnected) autoReconnect();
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

  addDomainButton.addEventListener('click', async () => {
    const mainDomain = currentDomain
    if (mainDomain) {
      domainMap[mainDomain] = [];
      await chrome.storage.local.set({ domainMap });
      updateStatus(`Добавлен основной домен ${mainDomain} в список VPN`);
      if (shExpMatch(currentDomain, mainDomain)) {
        addDomainButton.classList.add('hidden');
        removeDomainButton.classList.remove('hidden');
      }
    }
  });

  removeDomainButton.addEventListener('click', async () => {
    const matchingMainDomains = Object.keys(domainMap).filter(mainDomain => shExpMatch(currentDomain, mainDomain));
    if (matchingMainDomains.length > 0) {
      const mainDomainToRemove = matchingMainDomains[0];
      const flagData = await chrome.storage.local.get('noAutoRelated');
      let noAutoRelated = flagData.noAutoRelated || {};
      delete noAutoRelated[mainDomainToRemove];
      delete domainMap[mainDomainToRemove];
      await chrome.storage.local.set({ domainMap, noAutoRelated });
      updateStatus(`Удален основной домен ${mainDomainToRemove} из списка VPN`);
      removeDomainButton.classList.add('hidden');
      addDomainButton.classList.remove('hidden');
    }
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
    connectButton.classList.toggle('hidden', connected);
    disconnectButton.classList.toggle('hidden', !connected);
  }

  function updateStatus(message) {
    statusElement.textContent = message;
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

  function renderSources(subs, manuals, active) {
    sourceSelect.innerHTML = '';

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

    // Восстанавливаем активный выбор
    if (active) {
      if (active.type === 'sub') sourceSelect.value = `sub:${active.subId}`;
      else sourceSelect.value = `manual:${active.keyId}`;
    }

    renderServerSelect(sourceSelect.value, subs, manuals, active);
  }

  function updateServerLabels() {
    const labels = [
      [pingCache[displayedSourceId], '', 'timeout'],
      [availabilityCache[displayedSourceId], 'VPN ', 'недоступен']
    ];
    displayedServers.forEach((server, index) => {
      const name = server.name || server.host || `Server ${index + 1}`;
      const measurements = [];
      for (const [entry, prefix, failure] of labels) {
        const results = entry?.results ?
          (entry.version === displayedVersion ? entry.results : {}) : entry || {};
        if (!Object.hasOwn(results, index)) continue;
        const result = results[index];
        const text = typeof result === 'number' ? `${result} ms` : result ?? failure;
        measurements.push(`[${prefix}${text}]`);
      }
      serverSelect.options[index].textContent = measurements.length ?
        name + ' - ' + measurements.join('  ') : name;
    });
  }

  function renderServerSelect(srcValue, subs, manuals, active) {
    const [type, id] = srcValue.split(':');
    const sub = type === 'sub' && subs.find(s => s.id === id);
    const manual = type === 'manual' && manuals.find(k => k.id === id);
    displayedSourceId = id;
    displayedVersion = sub?.updatedAt ?? null;
    displayedServers = sub?.servers || (manual ? [manual] : []);
    serverSelectContainer.classList.toggle('hidden', !displayedServers.length);
    pingBtn.classList.toggle('hidden', !displayedServers.length);
    serverSelect.innerHTML = '';
    displayedServers.forEach((server, index) => {
      const option = document.createElement('option');
      option.value = index;
      if (sub && active?.subId === id && active.serverIdx === index) option.selected = true;
      serverSelect.appendChild(option);
    });
    updateServerLabels();
    renderCheckProgress();

    const u = sub?.info?.userinfo || {};
    const used = (u.upload || 0) + (u.download || 0);
    const parts = [];
    if (u.total) parts.push(`Трафик: ${formatBytes(used)} / ${formatBytes(u.total)}`);
    if (u.expire) parts.push(`До: ${formatExpire(u.expire)}`);
    if (sub?.updatedAt) parts.push(`Обновлено: ${new Date(sub.updatedAt).toLocaleString()}`);
    subscriptionInfo.textContent = parts.join(' • ');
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

  function shExpMatch(str, pattern) {
    const escapedPattern = pattern.replace(/([.+^$[\]\\(){}|-])/g, '\\$1');
    const regexPattern = escapedPattern.replace(/\*/g, '.*').replace(/\?/g, '.');
    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(str);
  }
});
