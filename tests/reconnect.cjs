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
  vm.runInContext(source, context);
  return { context, local, calls, data, alarms, chrome };
}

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
