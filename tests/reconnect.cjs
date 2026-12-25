const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync('js/background.js', 'utf8');
const ok = { success: true, port: 10808, country: 'FI' };
const down = { success: false, unreachable: true };
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(overrides = {}, replies = []) {
  const calls = [];
  const alarms = {};
  const data = {
    autoReconnect: true, isConnected: true, proxyPort: 10808, vlessKey: 'a',
    active: { type: 'sub', subId: 's', serverIdx: 0 },
    subscriptions: [{ id: 's', updatedAt: 12, servers: ['a','b','c','d'].map(key => ({ key })) }],
    manualKeys: [{ id: 'm', key: 'other' }],
    availabilityCache: { s: { version: 12, results: { 0: 1, 1: 31, 2: 12, 3: null } } },
    ...overrides
  };
  function event() {
    const listeners = [];
    return {
      addListener(fn) { listeners.push(fn); },
      emit(...args) { for (const fn of listeners) fn(...args); }
    };
  }
  const onChanged = event();
  const local = {
    async get(keys, cb) {
      const result = structuredClone(Object.fromEntries([keys].flat().map(k => [k, data[k]])));
      cb?.(result);
      return result;
    },
    async set(values, cb) {
      const changes = {};
      for (const [k,v] of Object.entries(values)) {
        if (JSON.stringify(data[k]) === JSON.stringify(v)) continue;
        data[k] = structuredClone(v);
        changes[k] = { newValue: data[k] };
      }
      if (Object.keys(changes).length) onChanged.emit(changes, 'local');
      cb?.();
    },
    async remove(key) { delete data[key]; }
  };
  const chrome = {
    storage: { local, onChanged },
    alarms: { onAlarm: event(), async get(key) { return alarms[key]; },
      async create(key, opts) { alarms[key] = opts; }, async clear(key) { delete alarms[key]; } },
    webRequest: { onBeforeRequest: event() },
    proxy: { settings: { set: (_, done) => done(), clear: (_, done) => done() } },
    runtime: {
      onStartup: event(), onInstalled: event(), onMessage: event(), async sendMessage() {},
      sendNativeMessage(_, request, cb) {
        calls.push(request.stop ? 'stop' : 'manual');
        cb(ok);
      },
      connectNative() {
        return { onMessage: event(), onDisconnect: event(), disconnect() {},
          postMessage(request) {
            calls.push(request.verifyExit ? 'exit' : request.healthCheck ? 'health' : (request.availability ? 'probe:' :
              request.forceRestart ? 'restart:' : 'connect:') + request.vlessKey);
            const next = replies.shift();
            Promise.resolve(next ?? { success: true, ms: 10 }).then(result => this.onMessage.emit(result));
          }
        };
      }
    }
  };
  const context = vm.createContext({ chrome, URL, console, clearTimeout, setTimeout: () => 1, setInterval() {} });
  context.importScripts = path => vm.runInContext(fs.readFileSync('js/' + path, 'utf8'), context);
  vm.runInContext(source, context);
  return { context, local, calls, data, alarms, chrome };
}

function captureRoute({chrome, context}) {
  let route;
  chrome.proxy.settings.set = ({value}, done) => {
    assert.equal(value.mode, 'pac_script');
    assert.doesNotMatch(value.pacScript.data, /[^\x00-\x7f]/);
    route = vm.runInNewContext(value.pacScript.data + '\nFindProxyForURL', {
      shExpMatch: context.shExpMatch
    });
    done();
  };
  return host => route?.('https://' + host + '/', host);
}

test('IP bypass takes precedence in both modes and follows port changes', async () => {
  for (const flags of [{globalProxy:true}, {invertedProxy:true}, {globalProxy:false}]) {
    const env = setup({
      ...flags, domainMap: {'*':[]}, excludedDomainMap: {'*.рф':[]}
    });
    const {context, local, calls, data} = env;
    const route = captureRoute(env);
    context.applyProxySettings(10808);
    assert.equal(route('192.168.3.32'), 'SOCKS5 127.0.0.1:10808');
    await local.set({excludeIPs:true});
    for (const host of ['192.168.3.32', '203.0.113.1', '8.8.8.8', '2001:db8::1', '[::1]', '[::ffff:192.0.2.1]']) {
      assert.equal(route(host), 'DIRECT');
    }
    await context.savePort(1080);
    assert.equal(route('192.168.3.32'), 'DIRECT');
    for (const host of ['192.168.3.32.example.org', '1.2.3', '999.1.1.1', 'api.example.org']) {
      assert.equal(route(host), 'SOCKS5 127.0.0.1:1080');
    }
    assert.equal(route('test.xn--p1ai'), flags.globalProxy || flags.invertedProxy ? 'DIRECT' : 'SOCKS5 127.0.0.1:1080');
    await local.set({excludeIPs:false});
    assert.equal(route('192.168.3.32'), 'SOCKS5 127.0.0.1:1080');
    assert.deepEqual(data.domainMap, {'*':[]});
    assert.deepEqual(data.excludedDomainMap, {'*.рф':[]});
    assert.deepEqual(calls, []);
  }
});

test('excluded addresses do not alter automatic domain lists', () => {
  const {chrome, data} = setup({excludeIPs:true, domainMap:{'example.org':[], '192.168.3.32':[]}});
  const request = (main, host) => chrome.webRequest.onBeforeRequest.emit({
    initiator:'https://' + main, url:'https://' + host
  });
  request('example.org', '[2001:db8::2]');
  request('192.168.3.32', 'cdn.example.org');
  request('example.org', 'cdn.example.org');
  assert.deepEqual(data.domainMap, {'example.org':['cdn.example.org'], '192.168.3.32':[]});
});

test('IP setting persists while disconnected and applies at startup', async () => {
  const env = setup({isConnected:false,globalProxy:true});
  const {chrome, calls, local, context} = env;
  chrome.runtime.getManifest = () => ({version:'3.4.0'});
  const route = captureRoute(env);
  function openSettings() {
    const controls = {};
    const document = {
      addEventListener(_, init) { init(); },
      getElementById(id) {
        return controls[id] ||= {addEventListener(key, callback) { this[key] = callback; }};
      }
    };
    vm.runInNewContext(fs.readFileSync('js/domains.js','utf8'), {document, chrome, clearTimeout});
    return controls.excludeIPs;
  }
  assert.match(fs.readFileSync('html/domains.html','utf8'), /type="checkbox" id="excludeIPs"/);
  const control = openSettings();
  assert.equal(control.checked, false);
  control.checked = true;
  control.change();
  await flush();
  assert.equal(openSettings().checked, true);
  assert.equal(route('192.168.3.32'), undefined);
  assert.deepEqual(calls, []);
  await local.set({isConnected:true});
  context.startupConnect();
  assert.equal(route('192.168.3.32'), 'DIRECT');
  assert.equal(route('example.org'), 'SOCKS5 127.0.0.1:10808');
});

function helpDocument(buttons = []) {
  function createElement() {
    return {
      children: [],
      append(...nodes) { this.children.push(...nodes); },
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, fn) { this[name] = fn; },
      showModal() { this.open = true; },
      close() { this.open = false; }
    };
  }
  return {
    createElement, body: createElement(),
    querySelectorAll(selector) {
      assert.equal(selector, 'button[data-help]');
      return buttons;
    }
  };
}

test('help sheet shows the current description each time it opens', () => {
  const buttons = [];
  const document = helpDocument(buttons);
  const trigger = document.createElement('button');
  trigger.dataset = {help:'routingHint', title:'Режим VPN'};
  buttons.push(trigger);
  const hint = {textContent:'Весь браузер'};
  document.getElementById = id => id === 'routingHint' && hint;
  vm.runInNewContext(fs.readFileSync('js/help.js', 'utf8'), {document});
  const [dialog] = document.body.children;
  const [header, description] = dialog.children;
  const [title, close] = header.children;
  trigger.click();
  assert.equal(dialog.open, true);
  assert.equal(title.textContent, 'Режим VPN');
  assert.equal(description.textContent, hint.textContent);
  close.click();
  assert.equal(dialog.open, false);
  hint.textContent = 'Только домены из списка';
  trigger.click();
  assert.equal(description.textContent, hint.textContent);
  dialog.getBoundingClientRect = () => ({top:300, left:0, right:336});
  dialog.click({target:dialog, clientX:20, clientY:350});
  assert.equal(dialog.open, true);
  dialog.click({target:dialog, clientX:20, clientY:250});
  assert.equal(dialog.open, false);
});

async function openPopup(chrome) {
  chrome.tabs = {async query() { return [{url:'https://192.168.3.32:443/'}]; }};
  chrome.runtime.sendNativeMessage = (_, msg, cb) => cb({running:true});
  const elements = {};
  let ready;
  const document = {
    ...helpDocument(),
    createElement(tag) {
      if (tag === 'optgroup') return {appendChild() {}};
      if (tag === 'span') return {};
      if (tag !== 'option') return helpDocument().createElement(tag);
      return {
        replaceChildren(...nodes) { this.childNodes = nodes; },
        append(...nodes) { this.childNodes.push(...nodes); },
        cloneNode() { return {childNodes:structuredClone(this.childNodes)}; }
      };
    },
    addEventListener(_, init) { ready = init(); },
    getElementById(id) {
      return elements[id] ||= {
        value:'', addEventListener() {},
        set innerHTML(_) { this.options = []; this.current = []; },
        appendChild(node) { this.options.push(node); },
        querySelector(selector) {
          assert.equal(selector, 'selectedcontent');
          return {replaceChildren:(...nodes) => { this.current = nodes; }};
        },
        classList:{add(){this.hidden = true;}, toggle(_, value){this.hidden = value;}}
      };
    }
  };
  const page = vm.createContext({document, chrome, URL});
  const html = fs.readFileSync('html/popup.html', 'utf8');
  for (const [,file] of html.matchAll(/<script src="\.\.\/(js\/\w+\.js)"/g)) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), page);
  }
  await ready;
  return elements;
}

test('selected server label is visible at startup and follows cached check results', async () => {
  const {chrome, local, calls} = setup({
    subscriptions:[{id:'s', name:'Demo', updatedAt:12, servers:[{name:'One'}, {name:'Two'}]}],
    active:{type:'sub',subId:'s',serverIdx:1}
  });
  const {serverSelect, connectionState} = await openPopup(chrome);
  assert.equal(connectionState.textContent, 'VPN подключён');
  assert.equal(serverSelect.current[0].textContent, 'Two');
  assert.equal(serverSelect.current.at(-1).textContent, 'VPN 31 мс');
  await local.set({availabilityCache:{s:{version:12,results:{1:'ошибка'}}}});
  assert.equal(serverSelect.current.at(-1).textContent, 'VPN ошибка');
  assert.match(serverSelect.current.at(-1).className, /failed/);
  await local.set({availabilityCache:{s:{version:11,results:{1:99}}}});
  assert.equal(serverSelect.current.length, 1);
  assert.equal(serverSelect.current[0].textContent, 'Two');
  assert.deepEqual(calls, []);
});

test('popup reports direct IP access and preserves matching rules', async () => {
  const {chrome, local} = setup({
    excludeIPs:true, subscriptions:[], manualKeys:[], active:null, domainMap:{'*':[]}
  });
  const elements = await openPopup(chrome);
  assert.equal(elements.sourceSelect.disabled, true);
  assert.match(elements.status.textContent, /напрямую/);
  assert.equal(elements.removeDomain.classList.hidden, true);
  await local.set({excludeIPs:false});
  assert.match(elements.status.textContent, /через VPN/);
  assert.equal(elements.removeDomain.classList.hidden, false);
});

test('disabled, disconnected and managed elsewhere', async () => {
  for (const options of [{autoReconnect: false}, {autoReconnect: undefined}, {isConnected: false}, {useLocalProxy: true}]) {
    const { context, calls, alarms } = setup(options);
    await context.monitorVPN();
    await context.scanAvailability();
    assert.deepEqual(calls, []);
    assert.equal(alarms.vpnHealth, undefined);
  }
});

test('one minute alarm, healthy tunnel, no duplicate work, disable', async () => {
  const { local, chrome, calls, alarms } = setup({ availabilityTarget: 'telegram', availabilityDue: Date.now() + 60000 }, [ok]);
  await flush();
  assert.equal(alarms.vpnHealth.periodInMinutes, 1);
  assert.equal(alarms.refreshSubscription.periodInMinutes, 1440);
  chrome.alarms.onAlarm.emit({name: 'vpnHealth'});
  chrome.alarms.onAlarm.emit({name: 'vpnHealth'});
  await flush();
  assert.deepEqual(calls, ['health']);
  await local.set({autoReconnect: false});
  await flush();
  assert.equal(alarms.vpnHealth, undefined);
});

test('restart same key before switching, stop if restored', async () => {
  const { context, calls, data } = setup({}, [down, ok, ok]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health', 'restart:a', 'health']);
  assert.equal(data.vlessKey, 'a');
});

test('check fastest alternative before and after switching', async () => {
  const { context, calls, data } = setup({}, [down, ok, down, ok, {success:true, port:1080}, {success:true, country:'FI'}]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health','probe:c','connect:c','exit']);
  assert.equal(data.vlessKey, 'c');
  assert.equal(data.proxyPort, 1080);
  assert.deepEqual(data.active, { type: 'sub', subId: 's', serverIdx: 2 });
});

test('failed restart, skip unresponsive key and restore original on failed post-check', async () => {
  const { context, calls, data } = setup({}, [down, down, down, ok, ok, down, ok]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','probe:c','probe:b','connect:b','exit','connect:a']);
  assert.equal(data.vlessKey, 'a');
  assert.equal(data.active.serverIdx, 0);
});

test('ignore stale results without leaving the current subscription', async () => {
  const { context, data, calls } = setup({pingCache: {s:{results:{1:1}}},
    availabilityCache:{s:{version:11,results:{1:5}},m:{version:null,results:{0:14}}}
  }, [down, ok, down, ok, ok, ok]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health']);
  assert.equal(data.active.subId, 's');
});

test('daily checks reuse saved results, include all sources and refresh after expiry', async () => {
  const { context, data, calls, local } = setup();
  await Promise.all([context.scanAvailability(), context.scanAvailability()]);
  assert.deepEqual(calls, ['probe:a','probe:b','probe:c','probe:d','probe:other']);
  assert.equal(data.availabilityCache.s.results[2], 10);
  assert.ok(data.availabilityCache.m.checkedAt);
  await context.scanAvailability();
  assert.equal(calls.length, 5);
  await local.set({ subscriptions:[{ id:'s', updatedAt:13, servers:[{key:'new'}] }] });
  await context.scanAvailability();
  assert.deepEqual(calls.slice(5), ['probe:new']);
  data.availabilityDue = 0;
  data.availabilityCache.m.checkedAt -= 86400001;
  await context.scanAvailability();
  assert.deepEqual(calls.slice(6), ['probe:other']);
});

test('manual disconnect during health check wins', async () => {
  let finish;
  const { context, calls, data, chrome } = setup({}, [new Promise(resolve => { finish = resolve; })]);
  const check = context.monitorVPN();
  await flush();
  await new Promise(resolve => chrome.runtime.onMessage.emit({ action: 'disconnect' }, {}, resolve));
  finish(down);
  await check;
  assert.equal(data.isConnected, false);
  assert.deepEqual(calls, ['health','stop']);
});

test('no restart on native error or missing dependency', async () => {
  const {context, calls} = setup({}, [{success:false,error:'curl'}]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health']);
});


test('three failed alternatives do not block later candidates', async () => {
  const {context, calls, data} = setup({
    subscriptions: [{id:'s',servers:['a','e','f','g','h'].map(key => ({key}))}],
    availabilityCache: {s:{version:null,results:[0,1,2,3,4]}}
  }, [down,ok,down,down,down,down,down,ok,down,ok,ok,ok]);
  await context.monitorVPN();
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health','probe:e','probe:f','probe:g',
    'health','restart:a','health','probe:h','connect:h','exit']);
  assert.equal(data.vlessKey, 'h');
});

test('disable in the middle of switching rolls back without committing a new key', async () => {
  let finish;
  const {context, local, calls, data} = setup({}, [down,ok,down,ok,new Promise(r => {finish = r;}),ok]);
  const check = context.monitorVPN();
  await flush();
  await local.set({autoReconnect:false});
  finish(ok);
  await check;
  assert.equal(data.vlessKey, 'a');
  assert.deepEqual(calls, ['health','restart:a','health','probe:c','connect:c','connect:a']);
});

test('settings checkbox stores the choice and restores it on reopen', async () => {
  const {data, chrome, alarms} = setup({autoReconnect:undefined});
  chrome.runtime.getManifest = () => ({version:'3.2.0'});
  function open() {
    const elements = {};
    const document = {
      addEventListener(_, init) { init(); },
      getElementById(id) {
        return elements[id] ||= {addEventListener(key, callback) { this[key] = callback; }};
      }
    };
    vm.runInNewContext(fs.readFileSync('js/domains.js','utf8'), {document, chrome, clearTimeout});
    return elements.autoReconnect;
  }
  assert.match(fs.readFileSync('html/domains.html','utf8'), /type="checkbox" id="autoReconnect"/);
  const control = open();
  assert.equal(control.checked, false);
  control.checked = true;
  control.change();
  await flush();
  assert.equal(data.autoReconnect, true);
  assert.equal(open().checked, true);
  assert.equal(alarms.vpnHealth.periodInMinutes, 1);
});

test('the Freedom filter checks the primary outbound and ignores the Freedom label', async () => {
  const direct = JSON.stringify({ outbounds: [{ protocol: 'freedom' }, { protocol: 'vless' }] });
  const vpn = JSON.stringify({ remarks: 'FREEDOM', outbounds: [{ protocol: 'hysteria' }, { protocol: 'freedom' }] });
  const link = 'vless://example.org#%46reedom%20US';
  const manual = JSON.stringify({ id: 'Freedom', outbounds: [{ protocol: 'vless' }] });
  const { context, calls, data } = setup({
    subscriptions: [{ id: 's', updatedAt: 12, servers: [
      { key: 'a' }, { key: direct, name: 'DE' }, { key: vpn, name: 'DE | Freedom 01' },
      { key: link }, { key: manual }
    ] }],
    manualKeys: [{ id: 'm', name: 'My key', key: link }, { id: 'n', name: 'Other', key: manual }],
    availabilityCache: {
      s: { version: 12, results: { 0: 1, 1: 2, 2: 3, 3: 4, 4: 5 } },
      m: { version: null, results: { 0: 4 } }, n: { version: null, results: { 0: 5 } }
    }
  }, [down, ok, down, ok, ok, ok]);
  assert.deepEqual(Array.from(context.alternatives(data, 'a'), item => item.key), [vpn, link, manual]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health','probe:' + vpn,'connect:' + vpn,'exit']);
  assert.equal(data.active.serverIdx, 2);
  assert.equal(data.vlessKey, vpn);
});

test('a direct manual key is still checked but never selected as fallback', async () => {
  const direct = JSON.stringify({ outbounds: [{ protocol: 'freedom' }] });
  const { context, calls, data } = setup({
    subscriptions: [{ id: 's', updatedAt: 12, servers: [{ key: 'a' }] }],
    manualKeys: [{ id: 'm', key: direct, name: 'Fast' }],
    availabilityCache: { m: { version: null, results: { 0: 1 } } }
  }, [down, ok, down]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health']);
  assert.equal(data.vlessKey, 'a');
  await context.startServerCheck('availability', 'manual:m');
  assert.deepEqual(calls.slice(3), ['probe:' + direct]);
  assert.equal(context.alternatives(data, 'a').length, 0);
});

test('faster keys outside this subscription and Russian labels never reach the probe', async () => {
  const hidden = JSON.stringify({ remarks: 'Россия', outbounds: [{ protocol: 'vless' }] });
  const servers = [{key:'a'}, {key:'r1', name:'Россия 1'}, {key:'r2', name:'🇷🇺 Fast'},
    {key:'r3', name:'[RU] #2'}, {key:'r4', name:'Russia Moscow'}, {key:'r5', countryCode:'RU'},
    {key:'vless://example.org#%D0%A0%D0%A4'}, {key:hidden}, {key:'r6', name:'Санкт-Петербург'},
    {key:'b', name:'Frankfurt', host:'de.provider.ru'}, {key:'c', name:'Brussels'}];
  const {context, calls, data} = setup({
    subscriptions: [{id:'other', servers:[{key:'outside'}]}, {id:'s', updatedAt:12, servers}],
    availabilityCache: {
      s:{version:12,results:servers.map((_, i) => i + 2)},
      other:{version:null,results:[0]}, m:{version:null,results:[1]}
    }
  }, [down,ok,down,ok,ok,ok]);
  assert.deepEqual(Array.from(context.alternatives(data,'a'), item => item.key), ['b','c']);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health','probe:b','connect:b','exit']);
  assert.equal(data.active.subId, 's');
  assert.equal(data.vlessKey, 'b');
});

test('reject RU or unknown exit before connecting, including old native responses', async () => {
  for (const country of ['RU','XX','ZZ','',undefined]) {
    const {context, calls, data} = setup({}, [down,ok,down,{success:true,country},ok,ok,ok]);
    await context.monitorVPN();
    assert.deepEqual(calls, ['health','restart:a','health','probe:c','probe:b','connect:b','exit']);
    assert.equal(data.vlessKey, 'b');
  }
});

test('reject a changed exit after switching and restore the old key', async () => {
  const {context, calls, data} = setup({}, [down,ok,down,ok,ok,{success:true,country:'RU'},ok,down]);
  await context.monitorVPN();
  assert.deepEqual(calls, ['health','restart:a','health','probe:c','connect:c','exit','connect:a','probe:b']);
  assert.equal(data.vlessKey,'a');
  assert.deepEqual(data.active,{type:'sub',subId:'s',serverIdx:0});
});

test('manual, missing and deleted sources never move to a subscription', async () => {
  for (const active of [{type:'manual',keyId:'m'}, null, {type:'sub',subId:'deleted',serverIdx:0}]) {
    const {context, calls, data} = setup({active,vlessKey:'other'}, [down,ok,down]);
    await context.monitorVPN();
    assert.deepEqual(calls, ['health','restart:other','health']);
    assert.deepEqual(data.active,active);
  }
});

test('subscription refresh never adopts a new server at the previous index', async () => {
  const {context, data, chrome, calls} = setup({autoReconnect:false,deviceId:'test'});
  let servers = [{key:'r',name:'Россия'}];
  chrome.runtime.sendNativeMessage = (_, request, cb) => {
    if (request.subscription) cb({success:true,servers});
    else {calls.push(request.vlessKey); cb(ok);}
  };
  data.subscriptions[0].url = 'https://example.org/';
  await context.refreshSubscription();
  assert.deepEqual(calls, []);
  assert.equal(data.active.serverIdx, -1);
  assert.equal(context.resolveActiveKey(data), 'a');
  const response = await new Promise(resolve => chrome.runtime.onMessage.emit({action:'getActiveKey'}, {}, resolve));
  assert.equal(response.key,'a');
  servers = [...servers, {key:'a'}];
  await context.refreshSavedSubscription('s');
  assert.equal(data.active.serverIdx,1);
});

test('manual server selection cancels the pending automatic choice', async () => {
  let finish;
  const {context, local, calls, data} = setup({}, [down,ok,down,new Promise(r => {finish = r;})]);
  const check = context.monitorVPN();
  await flush();
  await local.set({active:{type:'sub',subId:'new',serverIdx:0},vlessKey:'chosen'});
  finish(ok);
  await check;
  assert.equal(data.vlessKey,'chosen');
  assert.deepEqual(calls,['health','restart:a','health','probe:c']);
});

test('a saved Google check cannot suppress a new Telegram scan', async () => {
  const {context, calls, data} = setup({
    availabilityDue: Date.now() + 86400000,
    availabilityCache: {s:{version:12,checkedAt:Date.now(),results:[1,2,3,4]}}
  });
  await context.scanAvailability();
  assert.deepEqual(calls, ['probe:a','probe:b','probe:c','probe:d','probe:other']);
  assert.equal(data.availabilityCache.s.target, 'telegram');
  await context.scanAvailability();
  assert.equal(calls.length, 5);
});
