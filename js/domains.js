document.addEventListener('DOMContentLoaded', () => {
  const domainListElement = document.getElementById('domainList');
  const newDomainInput = document.getElementById('newDomain');
  const addDomainButton = document.getElementById('addDomain');

  let inverted = false;
  let mapKey = 'domainMap';
  let flagsKey = 'noAutoRelated';

  function loadDomains() {
    chrome.storage.local.get([mapKey, flagsKey], (data) => {
      const domainMap = data[mapKey] || {};
      const noAutoRelated = data[flagsKey] || {};
      domainListElement.innerHTML = '';
      Object.keys(domainMap).forEach((mainDomain) => {
        const tr = document.createElement('tr');
        tr.className = 'line';

        const pattern = document.createElement('td');
        pattern.textContent = mainDomain
        pattern.className = 'domain-btn button';

        const patternButtons = document.createElement('div');
        patternButtons.className = 'buttons-window';

        const isNoAuto = !!noAutoRelated[mainDomain];

        const removeButton = document.createElement('div');
        removeButton.className = 'btn-recycl btn-';
        removeButton.title = 'Удалить'
        removeButton.addEventListener('click', () => {
          chrome.storage.local.get([mapKey, flagsKey], (ddata) => {
            const ddomainMap = ddata[mapKey] || {};
            const dnoAutoRelated = ddata[flagsKey] || {};
            delete ddomainMap[mainDomain];
            delete dnoAutoRelated[mainDomain];
            chrome.storage.local.set({ [mapKey]: ddomainMap, [flagsKey]: dnoAutoRelated }, loadDomains);
          });
        });

        const copyButton = document.createElement('div');
        copyButton.className = 'btn-copy btn-';
        copyButton.title = 'Копировать'
        copyButton.addEventListener('click', (e) => {
          navigator.clipboard.writeText(mainDomain);
          e.target.remove();
          removeButton.style.width = "100%";
        });

        const excludeButton = document.createElement('div');
        excludeButton.className = (isNoAuto ? 'btn-join' : 'btn-exclude') + ' btn-'
        excludeButton.title = isNoAuto 
          ? 'Исключать связанные домены по ссылкам (активно)' 
          : 'Добавлять связанные домены автоматически';
        excludeButton.addEventListener('click', () => {
          chrome.storage.local.get(flagsKey, (fdata) => {
            let noAuto = fdata[flagsKey] || {};
            const currently = !!noAuto[mainDomain];
            noAuto[mainDomain] = !currently;
            if (!noAuto[mainDomain]) {
              delete noAuto[mainDomain];
            }
            chrome.storage.local.set({ [flagsKey]: noAuto });
            excludeButton.className = (!currently ? 'btn-join' : 'btn-exclude') + ' btn-';
            excludeButton.title = !currently
              ? 'Исключать связанные домены по ссылкам (активно)'
              : 'Добавлять связанные домены автоматически';
          });
        });

        patternButtons.appendChild(copyButton);
        if (!inverted) patternButtons.appendChild(excludeButton);
        patternButtons.appendChild(removeButton);

        pattern.appendChild(patternButtons);

        const associated = document.createElement('td');

        associated.className = 'nowrap';
        associated.textContent = domainMap[mainDomain].join(', ');

        tr.appendChild(pattern);
        tr.appendChild(associated);

        domainListElement.appendChild(tr);
      });
    });
  }

  addDomainButton.addEventListener('click', () => {
    const newDomain = newDomainInput.value.trim();
    if (newDomain) {
      chrome.storage.local.get(mapKey, (data) => {
        const domainMap = data[mapKey] || {};
        if (!domainMap[newDomain]) {
          domainMap[newDomain] = [];
          chrome.storage.local.set({ [mapKey]: domainMap }, () => {
            newDomainInput.value = '';
            loadDomains();
          });
        }
      });
    }
  });

  const globalProxyCheckbox = document.getElementById('globalProxy');
  const obfuscationCheckbox = document.getElementById('obfuscation');

  const excludeIPs = document.getElementById('excludeIPs');
  chrome.storage.local.get('excludeIPs', data => {
    excludeIPs.checked = !!data.excludeIPs;
  });
  excludeIPs.addEventListener('change', () => {
    chrome.storage.local.set({ excludeIPs: excludeIPs.checked });
  });

  const reconnect = document.getElementById('autoReconnect');
  chrome.storage.local.get('autoReconnect', data => {
    reconnect.checked = !!data.autoReconnect;
  });
  reconnect.addEventListener('change', () => {
    chrome.storage.local.set({ autoReconnect: reconnect.checked });
  });

  function loadGlobalProxy() {
    chrome.storage.local.get(['globalProxy', 'obfuscation', 'invertedProxy'], (data) => {
      inverted = !!(data.globalProxy || data.invertedProxy);
      mapKey = inverted ? 'excludedDomainMap' : 'domainMap';
      flagsKey = inverted ? 'excludedNoAutoRelated' : 'noAutoRelated';
      document.getElementById('domainHeading').textContent = inverted ? 'Исключение из VPN' : 'Паттерн VPN';
      document.getElementById('routingHint').textContent = inverted
        ? 'Домены из списка открываются напрямую, остальные через VPN. Связанные домены автоматически не добавляются.'
        : 'Только домены из списка открываются через VPN. Остальные сайты открываются напрямую.';
      addDomainButton.textContent = inverted ? 'Добавить исключение' : 'Добавить домен VPN';
      loadDomains();
      globalProxyCheckbox.checked = inverted;
      obfuscationCheckbox.checked = !!data.obfuscation;
    });
  }

  globalProxyCheckbox.addEventListener('change', () => {
    chrome.storage.local.set({ globalProxy: globalProxyCheckbox.checked, invertedProxy: false }, loadGlobalProxy);
  });

  obfuscationCheckbox.addEventListener('change', () => {
    chrome.storage.local.set({ obfuscation: obfuscationCheckbox.checked });
  });

  const updateButton = document.getElementById('updateExtension');
  const updateStatus = document.getElementById('extensionUpdateStatus');
  document.getElementById('extensionVersion').textContent = 'Версия ' + chrome.runtime.getManifest().version;
  let reloadReady = false;
  let updateTimer;

  function renderUpdate(status = {}) {
    clearTimeout(updateTimer);
    if (status.phase === 'checking') {
      const remaining = status.deadline - Date.now();
      if (!(remaining > 0)) {
        renderUpdate({ phase: 'error', error: 'Проверка прервана. Повторите попытку.' });
        return;
      }
      updateTimer = setTimeout(() => {
        renderUpdate({ phase: 'error', error: 'Истекло время проверки. Повторите попытку.' });
      }, remaining);
    }
    reloadReady = status.phase === 'updated';
    updateButton.disabled = status.phase === 'checking';
    updateButton.textContent = reloadReady ? 'Перезагрузить расширение' :
      status.phase === 'checking' ? 'Обновление…' : 'Обновить расширение';
    updateStatus.textContent = reloadReady
      ? `Версия ${status.version} скачана. Перезагрузите расширение.`
      : status.phase === 'checking' ? 'Проверяем и скачиваем обновление…'
      : status.phase === 'current' ? 'Обновлений не было.'
      : status.phase === 'error' ? 'Ошибка: ' + status.error : '';
  }

  chrome.storage.local.get('extensionUpdateStatus', data => renderUpdate(data.extensionUpdateStatus));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.excludeIPs) excludeIPs.checked = !!changes.excludeIPs.newValue;
    if (changes.extensionUpdateStatus) renderUpdate(changes.extensionUpdateStatus.newValue);
  });

  updateButton.addEventListener('click', async () => {
    if (reloadReady) {
      await chrome.storage.local.remove('extensionUpdateStatus');
      chrome.runtime.reload();
      return;
    }
    renderUpdate({ phase: 'checking', deadline: Date.now() + 70000 });
    try {
      const result = await chrome.runtime.sendMessage({ action: 'updateExtension' });
      renderUpdate(result?.success
        ? { phase: result.updated ? 'updated' : 'current', version: result.version }
        : { phase: 'error', error: result?.error || 'Нет ответа от расширения' });
    } catch (error) {
      renderUpdate({ phase: 'error', error: error.message });
    }
  });

  loadGlobalProxy();
});
