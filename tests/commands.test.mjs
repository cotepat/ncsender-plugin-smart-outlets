// node --test tests/ : runs commands.js as ncSender does, with fake plugs, a fake cloud and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const source = readFileSync(new URL('../commands.js', import.meta.url), 'utf8').replace(/^export\s*\{[^}]*\}\s*;?\s*$/m, '');
const md5 = (s) => createHash('md5').update(s).digest('hex');
const UUID = '0123456789abcdef0123456789abcdef';
const OTHER = '24052754572800571302c4e7ae045aa1';
const IP = '192.168.1.235';
const KEY = 'the-key';
const MAC = '5ecf7f1632e8';
const HOME = '192.168.1.50';
const PASSWORD = 'pä$$word';

const outlet = (more) => ({ ch: 1, name: 'Filter', use: true, auto: true, on: ['M8'], off: ['M9'], delay: 0, ...more });
const settings = (...outlets) => ({ v: 1, rev: 1, plugs: [{ id: UUID, kind: 'meross', name: 'Smart Plug', model: 'mss120b', ip: IP, outlets }] });
const one = (plug, more) => ({ v: 1, rev: 1, plugs: [{ name: 'Plug', outlets: [outlet(more)], ...plug }] });

function world({ raw = settings(outlet()), key = KEY, outputs = false } = {}) {
  const w = {
    now: 1_800_000_000_000, sent: [], queue: [], notices: [], logs: [], timers: [], job: '', status: 'Idle', at: 0, stored: { key, account: 'p•••@x.com', pending: {} },
    plug: { uuid: UUID, state: { 0: 0, 1: 0, 2: 1 }, up: true, key: KEY }, outputs: {}, cloudAnswer: null, homes: {},   // homes: other devices, by address: (url, request) => [status, body]
  };
  const plugAnswer = (m) => {
    const h = { from: `/appliance/${w.plug.uuid}/publish`, namespace: m.header.namespace };
    if (m.header.sign !== md5(m.header.messageId + w.plug.key + m.header.timestamp)) return { header: { ...h, method: 'ERROR' }, payload: { error: { code: 5001 } } };
    if (m.header.method === 'SET') { w.plug.state[m.payload.togglex.channel] = m.payload.togglex.onoff; return { header: { ...h, method: 'SETACK' }, payload: {} }; }
    return { header: h, payload: { all: { system: { hardware: { type: w.plug.type || 'mss120b' } }, digest: { togglex: Object.entries(w.plug.state).map(([c, onoff]) => ({ channel: +c, onoff })) } } } };
  };
  const answer = (r) => {
    const u = new URL(r.url);
    if (u.hostname.endsWith('meross.com')) {
      const b = JSON.parse(r.body);
      assert.equal(b.sign, md5('23x17ahWarFH6w29' + b.timestamp + b.nonce + b.params));
      const params = JSON.parse(Buffer.from(b.params, 'base64').toString());
      return { ok: true, status: 200, body: JSON.stringify(w.cloudAnswer(u, params, r)) };
    }
    if (w.homes[u.hostname]) { const [status, body] = w.homes[u.hostname](u, r); return { ok: status === 200, status, body: typeof body === 'string' ? body : JSON.stringify(body) }; }
    if (u.hostname !== IP || !w.plug.up) return { ok: false, status: 0, body: '', error: 'Timed out' };
    if (u.pathname !== '/config' || !r.body) return { ok: false, status: 0, body: '', error: 'Timed out' };   // a Meross plug answers nothing else
    return { ok: true, status: 200, body: JSON.stringify(plugAnswer(JSON.parse(r.body))) };
  };
  w.flush = () => { while (w.queue.length) { const { r, cb } = w.queue.shift(); cb(answer(r)); } };
  const ctx = {
    log: (...a) => w.logs.push(a.join(' ')),
    http: { request: (r, cb) => { w.sent.push(r); w.queue.push({ r, cb }); return true; } },
    storage: { get: () => JSON.parse(JSON.stringify(w.stored)), set: (v) => { w.stored = JSON.parse(JSON.stringify(v)); return true; } },
    setInterval: (f, ms) => { w.timers.push({ f, ms }); return w.timers.length; },
    showNotice: (...a) => w.notices.push(a),
    getServerState: () => ({ jobStatus: w.job || null, machineStatus: w.status, line: w.at }),
  };
  if (outputs) ctx.outputs = {
    register: (o) => { w.outputs[o.id] = { on: null, ...w.outputs[o.id], ...o }; return true; },
    setState: (id, on) => { w.outputs[id].on = on; }, command: (id, on) => `(PLUGIN ${id} ${on ? 'ON' : 'OFF'})`,
  };
  const FakeDate = class extends Date { static now() { return w.now; } };
  w.load = (r) => {
    w.timers = [];
    const sandbox = vm.createContext({ pluginContext: ctx, Date: FakeDate });
    vm.runInContext(source, sandbox);
    w.js = sandbox;
    w.cfg = sandbox.buildInitialConfig(r);
    w.flush();
  };
  w.wait = (ms) => { for (let t = 0; t < ms; t += 500) { w.now += 500; w.timers.forEach((x) => x.f()); w.flush(); } };
  w.line = (...c) => { const list = c.map((command) => ({ command })); assert.equal(w.js.onBeforeCommand(list, {}), list); w.flush(); };
  w.program = (lineNumber, command) => { w.js.onBeforeCommand([{ command: `N${lineNumber} ${command}` }], { jobRunning: true, lineNumber }); w.flush(); };
  w.ask = (req) => { const a = w.js.onRequest(req); w.flush(); return a; };
  w.sets = () => w.sent.filter((r) => r.body && r.body.includes('"SET"')).map((r) => JSON.parse(r.body).payload.togglex);
  w.load(raw);
  return w;
}

test('md5 and base64 match the real ones', () => {
  const { js } = world();
  for (const s of ['', 'abc', 'é€😀', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'y'.repeat(1000)]) {
    assert.equal(js.md5(s), md5(s));
    assert.equal(js.base64(s), Buffer.from(s).toString('base64'));
  }
});

test('G-code switches the outlet, however it is written', () => {
  const w = world();
  w.line('M08'); assert.equal(w.plug.state[1], 1);
  w.line('G0 X10 m9 ; done'); w.wait(1500); assert.equal(w.plug.state[1], 0);
  w.line('(M8)', '; M8', 'M80', 'M88 P1', '$M8', 'G1 X8'); assert.equal(w.plug.state[1], 0);
  assert.equal(w.sets().length, 2);
  assert.equal(w.plug.state[2], 1, 'the other outlet is left alone');
});

test('a trigger of two words needs both; the last one in a line wins', () => {
  const w = world({ raw: settings(outlet({ on: ['m64  p1'], off: ['M65 P1'] })) });
  w.line('M64 P2'); assert.equal(w.plug.state[1], 0);
  w.line('M64P1'); assert.equal(w.plug.state[1], 1);
  w.line('M64 P1', 'M65 P1'); w.wait(1500); assert.equal(w.plug.state[1], 0);
});

test('off waits for the run-on time, and on cancels it', () => {
  const w = world({ raw: settings(outlet({ delay: 5 })) });
  w.line('M8'); w.line('M9');
  w.wait(4000); assert.equal(w.plug.state[1], 1);
  w.line('M8'); w.wait(10000); assert.equal(w.plug.state[1], 1);
  w.line('M9'); w.wait(7000); assert.equal(w.plug.state[1], 0);
});

test('a Save while it runs on does not leave the outlet on', () => {
  const w = world({ raw: settings(outlet({ delay: 5 })) });
  w.line('M8'); w.line('M9'); w.wait(3000);
  w.load(settings(outlet({ delay: 5 })));
  assert.equal(w.plug.state[1], 1);
  w.wait(5000); assert.equal(w.plug.state[1], 0);
});

test('loading never switches anything', () => {
  const w = world(); w.wait(60000);
  assert.deepEqual(w.sets(), []);
});

test('pause, resume and job end follow their rules', () => {
  const w = world({ raw: settings(outlet({ pause: 'off', resume: 'on', end: 'off' })) });
  w.line('M8'); w.job = 'running'; w.wait(500);
  w.job = 'paused'; w.wait(500); assert.equal(w.plug.state[1], 0);
  w.job = 'running'; w.wait(500); assert.equal(w.plug.state[1], 1);
  w.js.onAfterJobEnd(); w.job = 'completed'; w.wait(1500); assert.equal(w.plug.state[1], 0);
});

test('automatic off: only a hand switches it', () => {
  const w = world({ raw: settings(outlet({ auto: false, end: 'off' })) });
  w.line('M8'); assert.equal(w.plug.state[1], 0);
  const id = w.ask({ action: 'status' }).plugs[0].outlets[0].id;
  w.ask({ action: 'switch', id, on: true }); assert.equal(w.plug.state[1], 1);
  w.js.onAfterJobEnd(); w.wait(3000); assert.equal(w.plug.state[1], 1);
});

test('quick on and off ends where the last one asked, without a request each', () => {
  const w = world();
  for (let i = 0; i < 50; i++) w.js.onBeforeCommand([{ command: 'M8' }, { command: 'M9' }]);
  w.flush(); w.wait(1500);
  assert.equal(w.plug.state[1], 0);
  assert.ok(w.sets().length <= 2);
});

test('no answer: tried three times, told once, line never held back', () => {
  const w = world(); w.plug.up = false;
  w.line('M8'); w.wait(5000);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0][0], /Filter was not switched on/);
  w.plug.up = true; w.wait(20000);
  assert.equal(w.plug.state[1], 0, 'given up: not switched on later by surprise');
});

test('a plug back within the retries is switched', () => {
  const w = world(); w.plug.up = false; w.line('M8'); w.plug.up = true; w.wait(1500);
  assert.equal(w.plug.state[1], 1); assert.equal(w.notices.length, 0);
});

test('another plug at the address is never switched', () => {
  const w = world(); w.plug.uuid = OTHER; w.load(settings(outlet()));
  w.line('M8'); w.wait(5000);
  assert.deepEqual(w.sets(), []);
  assert.match(w.ask({}).plugs[0].error, /Another plug answers/);
});

test('sign-in keeps the key, never the password, and says neither', () => {
  const w = world({ key: '' });
  const paths = [];
  w.cloudAnswer = (u, params) => {
    paths.push(u.hostname.split('.')[0] + u.pathname);
    if (u.pathname.endsWith('signIn')) {
      assert.equal(params.password, PASSWORD);
      if (u.hostname.startsWith('iotx-us')) return { apiStatus: 1030, data: { domain: 'iotx-eu.meross.com' } };
      return { apiStatus: 0, data: { key: KEY, token: 'tok-1', domain: 'https://iotx-eu.meross.com' } };
    }
    if (u.pathname.endsWith('devList')) return { apiStatus: 0, data: [{ uuid: OTHER, devName: 'New', deviceType: 'mss110', channels: [{}] }, { uuid: UUID, devName: 'Workshop', deviceType: 'mss120b', channels: [{}, { devName: 'Filter' }, { devName: 'Vac' }] }] };
    return { apiStatus: 0 };
  };
  w.ask({ action: 'probe', ip: IP });
  let [locked] = w.ask({}).scan.found; assert.equal(locked.problem.code, 'key'); assert.equal(locked.outlets.length, 0);
  w.ask({ action: 'login', email: 'pat@x.com', password: PASSWORD });
  const s = w.ask({});
  assert.deepEqual(paths, ['iotx-us/v1/Auth/signIn', 'iotx-eu/v1/Auth/signIn', 'iotx-eu/v1/Device/devList', 'iotx-eu/v1/Profile/logout']);
  assert.equal(s.signedIn, true); assert.equal(s.login.error, null);
  const [open] = s.scan.found; assert.equal(open.problem, null); assert.equal(open.name, 'Workshop');
  assert.equal(JSON.stringify(open.outlets.map((o) => [o.ch, o.name, o.use])), '[[1,"Filter",false],[2,"Vac",false]]');
  assert.equal(w.stored.key, KEY);
  const told = JSON.stringify([s, w.logs, w.notices]);
  for (const x of [KEY, PASSWORD, 'tok-1', 'pat@x.com']) assert.ok(!told.includes(x), x);
  assert.ok(!JSON.stringify(w.stored).includes('word'));
  w.wait(500); w.line('M8'); assert.equal(w.plug.state[1], 1);
});

test('a failed sign-in keeps the key it had', () => {
  const w = world(); w.cloudAnswer = () => ({ apiStatus: 1004 });
  w.ask({ action: 'login', email: 'a@x.com', password: 'no' });
  const s = w.ask({}); assert.match(s.login.error, /email and password/); assert.equal(s.signedIn, true); assert.equal(w.stored.key, KEY);
});

test('scan finds plugs by who answers, without a key; only home addresses are called', () => {
  const w = world({ key: '' });
  w.ask({ action: 'scan', network: '192.168.1' }); w.flush();
  const s = w.ask({}); assert.equal(s.scan.running, false); assert.equal(s.scan.done, 254);
  assert.equal(JSON.stringify(s.scan.found.map((f) => [f.ip, f.id, f.problem.code])), JSON.stringify([[IP, UUID, 'key']]));
  assert.equal(w.sent.length, 254 + 1, 'one question to an empty address');
  const n = w.sent.length;
  w.ask({ action: 'scan', network: '8.8.8' }); w.ask({ action: 'probe', ip: '93.184.216.34' });
  assert.equal(w.sent.slice(n).filter((r) => !r.url.includes(IP)).length, 0);
  assert.equal(world({ raw: { v: 1, plugs: [{ id: UUID, kind: 'meross', ip: '1.2.3.4', outlets: [outlet()] }, { id: MAC, kind: 'http', http: { on: 'http://example.com/on', off: 'http://10.0.0.1.evil.com/' }, outlets: [outlet()] }] } }).sent.length, 0);
});

test('main-screen outputs show the real state and switch', () => {
  const w = world({ outputs: true });
  const [id] = Object.keys(w.outputs); assert.equal(w.outputs[id].on, false);
  assert.equal(w.outputs[id].onSet(true), true); w.flush(); assert.equal(w.plug.state[1], 1);
  w.plug.state[1] = 0; w.wait(11000); assert.equal(w.outputs[id].on, false);
  assert.match(w.ask({}).plugs[0].outlets[0].command, /ON/);
});

test('broken settings and input do no harm', () => {
  for (const raw of [null, {}, { v: 1, plugs: 'x' }, { v: 1, plugs: [null, { id: 'zz', kind: 'meross' }, { id: MAC, kind: 'constructor', ip: IP }, { id: MAC, kind: 'http' }, { id: UUID, kind: 'meross', ip: IP, outlets: [null, { ch: 'a', on: 5, delay: 'x', icon: '<b>' }] }] }]) {
    const w = world({ raw }); w.line('M8'); w.wait(1000); w.ask(null); w.ask({ action: 'switch' });
  }
  const w = world(); assert.equal(w.js.onBeforeCommand(null), null);
});

test('a Save keeps the history; plugs with nothing picked are left alone', () => {
  const w = world(); w.line('M8');
  w.ask({ action: 'keep' }); w.load(settings(outlet()));
  const s = w.ask({}); assert.equal(s.journal.length, 1); assert.equal(s.plugs[0].outlets[0].by, 'M8');
  assert.equal(world({ raw: settings(outlet({ use: false })) }).sent.length, 0);
});

test('an M9 sent ahead of the cut waits until the machine gets there', () => {
  const w = world(); w.job = 'running'; w.status = 'Run'; w.at = 5;
  w.program(4, 'M8'); assert.equal(w.plug.state[1], 1);
  w.program(60, 'M9'); w.wait(20000); assert.equal(w.plug.state[1], 1, 'still cutting line 5');
  assert.equal(w.ask({}).plugs[0].outlets[0].offWaits, true);
  w.job = 'paused'; w.status = 'Hold:0'; w.at = 61; w.wait(5000); assert.equal(w.plug.state[1], 1, 'held is not done');
  w.job = 'running'; w.status = 'Run'; w.wait(500); assert.equal(w.plug.state[1], 0);
});

test('at the end of a program, off comes when the machine is still', () => {
  const w = world({ raw: settings(outlet({ end: 'off', delay: 2 })) }); w.job = 'running'; w.status = 'Run'; w.at = 5;
  w.program(4, 'M8'); w.js.onAfterJobEnd(); w.job = 'completed'; w.wait(10000); assert.equal(w.plug.state[1], 1);
  w.status = 'Idle'; w.wait(2000); assert.equal(w.plug.state[1], 1); w.wait(2000); assert.equal(w.plug.state[1], 0);
});

test('a Save while it waits for the machine keeps waiting', () => {
  const w = world(); w.job = 'running'; w.status = 'Run'; w.at = 5; w.program(4, 'M8'); w.program(9, 'M9'); w.wait(500);
  w.load(settings(outlet())); w.wait(5000); assert.equal(w.plug.state[1], 1);
  w.status = 'Idle'; w.wait(2000); assert.equal(w.plug.state[1], 0);
});

/* ---------- the other brands ---------- */

const shelly1 = (state, more) => (u) => {
  if (u.pathname === '/shelly') return [200, { type: 'SHPLG-S', mac: '5ECF7F1632E8', auth: false, fw: 'x', ...more }];
  if (u.pathname === '/settings') return [200, { name: 'Dust', relays: state.map((x, i) => ({ name: i ? 'Vac' : null, ison: x })) }];
  if (u.pathname === '/status') return [200, { mac: '5ECF7F1632E8', relays: state.map((x) => ({ ison: x })) }];
  const m = /^\/relay\/(\d)$/.exec(u.pathname);
  if (m) { state[m[1]] = u.searchParams.get('turn') === 'on'; return [200, { ison: state[m[1]] }]; }
  return [404, 'Not found'];
};
const shelly2 = (state, more) => (u) => {
  const sw = (f) => Object.fromEntries(Object.keys(state).map((k) => ['switch:' + k, f(k)]));
  if (u.pathname === '/shelly') return [200, { id: 'x', mac: '5ECF7F1632E8', gen: 3, app: 'PlugUS', auth_en: false, ...more }];
  if (u.pathname === '/rpc/Shelly.GetConfig') return [200, { sys: { device: { name: null } }, ...sw((k) => ({ id: +k, name: 'S' + k })) }];
  if (u.pathname === '/rpc/Shelly.GetStatus') return [200, { sys: { mac: '5ECF7F1632E8' }, ...sw((k) => ({ id: +k, output: state[k] })) }];
  if (u.pathname === '/rpc/Switch.Set') { const k = u.searchParams.get('id'), was_on = state[k]; state[k] = u.searchParams.get('on') === 'true'; return [200, { was_on }]; }
  return [404, 'Not found'];
};
const tasmota = (state, password) => (u) => {
  if (u.pathname !== '/cm') return [404, 'File Not Found'];
  if (password) return [401, { WARNING: 'Need user=<username>&password=<password>' }];
  const cmnd = u.searchParams.get('cmnd'), key = (i) => 'POWER' + (state.length > 1 ? i + 1 : '');
  if (cmnd === 'Status 0') return [200, { Status: { DeviceName: 'Bench', FriendlyName: ['Light', 'Vac'], Power: '1' }, StatusNET: { Mac: '5E:CF:7F:16:32:E8' }, StatusSTS: Object.fromEntries(state.map((x, i) => [key(i), x ? 'ON' : 'OFF'])) }];
  const m = /^Power(\d) (On|Off)$/.exec(cmnd); state[m[1] - 1] = m[2] === 'On';
  return [200, { [key(m[1] - 1)]: m[2].toUpperCase() }];
};

for (const [name, plug, fake, first, model, names] of [
  ['Shelly gen 1', { kind: 'shelly', gen: 1 }, shelly1, 0, 'SHPLG-S', ['Outlet 0', 'Vac']],
  ['Shelly gen 2 and later', { kind: 'shelly', gen: 2 }, shelly2, 0, 'PlugUS', ['S0', 'S1']],
  ['Tasmota', { kind: 'tasmota' }, tasmota, 1, '', ['Light', 'Vac']],
]) {
  test(`${name}: found, read and switched`, () => {
    const state = [false, true];
    const w = world({ raw: {}, key: '' }); w.homes[HOME] = fake(state);
    w.ask({ action: 'scan', network: '192.168.1' });
    const f = w.ask({}).scan.found.find((x) => x.ip === HOME);
    assert.equal(JSON.stringify([f.kind, f.id, f.model, f.gen, f.problem, f.outlets.map((o) => o.name)]), JSON.stringify([plug.kind, MAC, model, plug.gen, null, names]));
    w.load(one({ ...plug, id: MAC, ip: HOME }, { ch: first }));
    assert.equal(w.ask({}).plugs[0].outlets[0].on, false);
    w.line('M8'); assert.deepEqual(state, [true, true]);
    state[0] = false; w.wait(3000); const s = w.ask({}); assert.equal(s.plugs[0].outlets[0].on, false); assert.equal(s.journal[0].text, 'Outside ncSender');
    w.line('M8', 'M9'); w.wait(1500); assert.deepEqual(state, [false, true]);
    w.homes[HOME] = () => [404, 'x']; w.line('M8'); w.wait(5000); assert.equal(w.notices.length, 1);
  });
}

test('one outlet takes the plug’s name; one with nothing to switch is left out', () => {
  const w = world({ raw: {}, key: '' }); w.homes[HOME] = shelly1([true]);
  w.ask({ action: 'probe', ip: HOME });
  assert.equal(w.ask({}).scan.found[0].outlets[0].name, 'Dust');
  w.homes[HOME] = shelly1([]); w.ask({ action: 'probe', ip: HOME });
  assert.match(w.ask({}).probe.result.text, /no outlet/); assert.equal(w.ask({}).scan.found.length, 0);
});

test('a password is said, not guessed', () => {
  for (const home of [shelly1([true], { auth: true }), shelly2({ 0: true }, { auth_en: true }), tasmota([true], true)]) {
    const w = world({ raw: {}, key: '' }); w.homes[HOME] = home; w.ask({ action: 'probe', ip: HOME });
    const { result } = w.ask({}).probe; assert.equal(result.ok, false); assert.match(result.text, /password/);
  }
});

test('another device at the address is never switched, whatever the brand', () => {
  for (const [plug, fake] of [[{ kind: 'shelly', gen: 1 }, shelly1], [{ kind: 'shelly', gen: 2 }, shelly2], [{ kind: 'tasmota' }, tasmota]]) {
    const state = [false, false]; const w = world({ raw: {}, key: '' }); w.homes[HOME] = fake(state);
    w.load(one({ ...plug, id: '0123456789ab', ip: HOME }, { ch: 1 })); w.line('M8'); w.wait(5000);
    assert.deepEqual(state, [false, false]); assert.match(w.ask({}).plugs[0].error, /Another plug/);
  }
});

test('a printer or a router in the search is passed by', () => {
  const w = world({ raw: {}, key: '' }); w.homes[HOME] = () => [200, '<html>Printer</html>']; w.homes['192.168.1.51'] = () => [200, { mac: 'nope', ok: 1 }];
  w.ask({ action: 'scan', network: '192.168.1' }); assert.equal(w.ask({}).scan.found.length, 1);
  w.ask({ action: 'probe', ip: HOME }); assert.match(w.ask({}).probe.result.text, /not a plug/);
});

test('a web address: switched with its method, its state read if it has one', () => {
  let on = false; const seen = [];
  const http = { on: `http://${HOME}/switch/a/turn_on`, off: `http://${HOME}/switch/a/turn_off`, state: `http://${HOME}/switch/a`, match: '"state":"ON"', post: true };
  const w = world({ raw: {}, key: '' });
  w.homes[HOME] = (u, r) => { seen.push(r.method || 'GET'); if (u.pathname.endsWith('_on')) on = true; if (u.pathname.endsWith('_off')) on = false; return [200, `{ "id": "a", "state": "${on ? 'ON' : 'OFF'}" }`]; };
  w.load(one({ kind: 'http', id: MAC, http })); assert.equal(w.ask({}).plugs[0].outlets[0].on, false);
  w.line('M8'); assert.equal(on, true); assert.ok(seen.includes('POST'));
  on = false; w.wait(3000); assert.equal(w.ask({}).plugs[0].outlets[0].on, false);
});

test('a web address without a state is not asked, and says so', () => {
  const w = world({ raw: {}, key: '' }); let calls = 0; w.homes[HOME] = () => { calls++; return [200, 'ok']; };
  w.load(one({ kind: 'http', id: MAC, http: { on: `http://${HOME}/on`, off: `http://${HOME}/off` } })); w.wait(30000);
  assert.equal(calls, 0); let p = w.ask({}).plugs[0]; assert.equal(p.blind, true); assert.equal(p.outlets[0].on, null);
  w.line('M9'); w.wait(1500); assert.equal(calls, 1, 'off is sent when the state isn’t known'); w.line('M8'); assert.equal(w.ask({}).plugs[0].outlets[0].on, true);
});
