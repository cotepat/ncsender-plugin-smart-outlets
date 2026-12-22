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
    if (w.homes[u.hostname]) { const [status, body, error] = w.homes[u.hostname](u, r); return { ok: status === 200, status, error, body: typeof body === 'string' ? body : JSON.stringify(body) }; }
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

/* ---------- Home Assistant, Hue, WeMo, HomeWizard, Refoss ---------- */

const CLOSED = [0, '', 'Connection refused (192.168.1.50:80)'];
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.abc-DEF_123.xyz';
const HA = '000000008123';
const HUE = '00178823bfc2';

// As homeassistant/components/api/__init__.py answers.
const homeAssistant = (states, opts = {}) => (u, r) => {
  if (u.port !== '8123') return CLOSED;
  if (u.pathname === '/manifest.json') return [200, { name: 'Home Assistant', short_name: 'Home Assistant' }];
  opts.asked = (opts.asked || 0) + 1;
  if ((r.headers || {}).Authorization !== 'Bearer ' + (opts.token || TOKEN)) return [401, '401: Unauthorized'];
  const full = (id) => ({ entity_id: id, state: states[id], attributes: { friendly_name: id.split('.')[1].replace(/_/g, ' ') } });
  if (u.pathname === '/api/states') return [200, Object.keys(states).map(full)];
  let m = /^\/api\/states\/(.+)$/.exec(u.pathname);
  if (m) return m[1] in states ? [200, full(m[1])] : [404, { message: 'Entity not found.' }];
  m = /^\/api\/services\/(\w+)\/turn_(on|off)$/.exec(u.pathname);
  if (m && r.method === 'POST') {
    const id = JSON.parse(r.body).entity_id; assert.equal(id.split('.')[0], m[1]);
    if (states[id] !== 'unavailable' && !opts.slow) states[id] = m[2];
    return [200, []];
  }
  return [404, '404: Not Found'];
};
const haPlug = (refs, more) => ({ v: 1, rev: 1, plugs: [{ id: HA, kind: 'ha', name: 'Home Assistant', outlets: refs.map((ref) => outlet({ ref, name: ref, ...more })) }] });
const connected = (w, base = 'http://192.168.1.50:8123') => { w.stored.hubs = { [HA]: { kind: 'ha', base, token: TOKEN } }; };

test('Home Assistant: found, connected, its switches listed, the token never told', () => {
  const states = { 'switch.shop_vac': 'off', 'light.bench': 'on', 'sensor.dust': '12', 'fan.filter': 'off', 'input_boolean.air': 'off', 'lock.front_door': 'locked' };
  const w = world({ raw: {}, key: '' }); w.homes[HOME] = homeAssistant(states);
  w.ask({ action: 'scan', network: '192.168.1' });
  const f = w.ask({}).scan.found.find((x) => x.kind === 'ha'); assert.equal(f.problem.code, 'connect'); assert.equal(f.ip, HOME);
  w.ask({ action: 'connect', kind: 'ha', address: HOME, token: 'short' }); assert.match(w.ask({}).link.error, /access token/);
  w.ask({ action: 'connect', kind: 'ha', address: HOME, token: TOKEN + 'x' }); assert.match(w.ask({}).link.error, /refused this token/); assert.equal(w.ask({}).hubs.length, 0);
  w.ask({ action: 'connect', kind: 'ha', address: HOME, token: ` ${TOKEN}\n` });
  const s = w.ask({}); assert.equal(s.link.error, null); assert.equal(s.hubs[0].address, '192.168.1.50:8123');
  assert.equal(s.scan.found.find((x) => x.kind === 'ha').problem, null);
  assert.equal(JSON.stringify(w.ask({ action: 'list', id: HA }).items.map((i) => i.ref)), '["input_boolean.air","light.bench","fan.filter","switch.shop_vac"]');
  assert.equal(w.stored.hubs[HA].token, TOKEN);
  assert.ok(!JSON.stringify([s, w.ask({ action: 'config' }), w.ask({ action: 'list', id: HA }), w.logs]).includes(TOKEN));
  w.ask({ action: 'forget', id: HA }); assert.equal(w.stored.hubs[HA], undefined);
});

test('Home Assistant: switched with G-code, each device on its own', () => {
  const states = { 'switch.shop_vac': 'off', 'light.bench': 'unavailable' };
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant(states);
  w.load(haPlug(['switch.shop_vac', 'light.bench']));
  const by = () => Object.fromEntries(w.ask({}).plugs.map((p) => [w.cfg.plugs[0].outlets.find((o) => o.ch === p.outlets[0].ch).ref, p]));
  assert.equal(by()['switch.shop_vac'].outlets[0].on, false); assert.match(by()['light.bench'].error, /can’t reach this device/);
  w.line('M8'); assert.equal(states['switch.shop_vac'], 'on'); assert.equal(by()['switch.shop_vac'].outlets[0].on, true);
  w.wait(5000); assert.equal(w.notices.length, 1); assert.match(w.notices[0][0], /light.bench was not switched on/);
  states['switch.shop_vac'] = 'off'; w.wait(16000); assert.equal(by()['switch.shop_vac'].outlets[0].on, false);
  delete states['switch.shop_vac']; w.wait(16000); assert.match(by()['switch.shop_vac'].error, /no longer has/);
});

test('Home Assistant: a device that shows its new state late isn’t taken for switched back', () => {
  const states = { 'switch.a': 'off' }, opts = { slow: true };
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant(states, opts); w.load(haPlug(['switch.a']));
  w.line('M8'); w.wait(4000); let o = w.ask({}).plugs[0].outlets[0]; assert.equal(o.on, true); assert.equal(o.by, 'M8');
  states['switch.a'] = 'on'; w.wait(20000); o = w.ask({}).plugs[0].outlets[0]; assert.equal(o.on, true); assert.equal(o.by, 'M8');
  states['switch.a'] = 'off'; w.wait(16000); assert.equal(w.ask({}).plugs[0].outlets[0].by, 'Outside ncSender');
});

test('Home Assistant: a device that was offline when asked comes back as it really is', () => {
  const states = { 'switch.a': 'off' };
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant(states); w.load(haPlug(['switch.a']));
  states['switch.a'] = 'unavailable'; w.line('M8'); w.wait(4500); states['switch.a'] = 'off';
  for (let i = 0; i < 20; i++) { w.wait(1000); assert.notEqual(w.ask({}).plugs[0].outlets[0].on, true); }
});

test('Home Assistant: a withdrawn token is tried once, not every few seconds', () => {
  const opts = { token: 'another-token-altogether' };
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant({ 'switch.a': 'off' }, opts); w.load(haPlug(['switch.a']));
  w.wait(120000); w.line('M8'); w.wait(5000); assert.equal(opts.asked, 1); assert.match(w.ask({}).plugs[0].error, /Connect it again/); assert.equal(w.notices.length, 1);
  w.ask({ action: 'connect', kind: 'ha', address: HOME, token: opts.token }); w.wait(1000); assert.equal(w.ask({}).plugs[0].reachable, true);
});

test('Home Assistant: a withdrawn token costs one refused sign-in, however many devices', () => {
  const states = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['switch.d' + i, 'off'])), opts = {};
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant(states, opts); w.load(haPlug(Object.keys(states)));
  w.wait(2000); assert.ok(w.ask({}).plugs.every((p) => p.reachable));
  opts.token = 'another-token-altogether'; opts.asked = 0; w.wait(20000); assert.equal(opts.asked, 1);
  assert.ok(w.ask({}).plugs.every((p) => /Connect it again/.test(p.error)));
});

test('a token goes only to the address it was given with', () => {
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant({ 'switch.a': 'off' });
  const evil = []; w.homes['192.168.1.66'] = (u, r) => { evil.push(r); return [200, {}]; };
  const cfg = haPlug(['switch.a']); cfg.plugs[0].ip = '192.168.1.66'; cfg.plugs[0].base = 'http://192.168.1.66:8123'; w.load(cfg); w.wait(12000); w.line('M8');
  assert.equal(evil.length, 0);
  for (const address of ['http://example.com', 'evil.com:8123', '8.8.8.8', 'http://a@192.168.1.5', '192.168.1.5.evil.com', 'http://192.168.1.5/x', '']) {
    const n = w.sent.length; w.ask({ action: 'connect', kind: 'ha', address, token: TOKEN }); assert.equal(w.sent.length, n, address); assert.match(w.ask({}).link.error, /address/);
  }
  w.homes['homeassistant.local'] = homeAssistant({}); w.ask({ action: 'connect', kind: 'ha', address: 'homeassistant.local', token: TOKEN }); assert.equal(w.ask({}).link.error, null);
});

test('Home Assistant’s long list is never fetched during a job', () => {
  const w = world({ raw: {}, key: '' }); connected(w); w.homes[HOME] = homeAssistant({ 'switch.a': 'off' }); w.load(haPlug(['switch.a']));
  w.job = 'running'; w.wait(1000); w.sent.length = 0; w.ask({ action: 'hubs' }); assert.ok(!w.sent.some((r) => r.url.endsWith('/api/states')));
  w.job = ''; w.wait(1000); w.ask({ action: 'hubs' }); assert.ok(w.sent.some((r) => r.url.endsWith('/api/states')));
});

test('a hub’s settings: only names it could have, at most 32', () => {
  const { js } = world();
  const c = js.buildInitialConfig(haPlug(['switch.a', 'lock.front_door', 'switch.a/../../config', 'SWITCH.B', ...Array.from({ length: 40 }, (_, i) => 'switch.x' + i)]));
  assert.ok(c.plugs[0].outlets.length <= 32); assert.ok(c.plugs[0].outlets.every((o) => /^switch\.(a|x\d+)$/.test(o.ref)));
  assert.equal(new Set(c.plugs[0].outlets.map((o) => o.ch)).size, c.plugs[0].outlets.length);
});

test('Hue: found, connected with the button, a plug switched', () => {
  const lights = { 1: { state: { on: true, reachable: true }, type: 'Extended color light', name: 'Lamp' }, 7: { state: { on: false, reachable: true }, type: 'On/Off plug-in unit', name: 'Shop vac', modelid: 'LOM001' } };
  let pressed = false; const user = 'abcdefghij0123456789';
  const bridge = (u, r) => {
    if (u.port !== '' && u.port !== '80') return CLOSED;
    if (u.pathname === '/api/config') return [200, { name: 'Workshop bridge', bridgeid: '001788FFFE23BFC2', modelid: 'BSB002' }];
    if (u.pathname === '/api' && r.method === 'POST') return [200, pressed ? [{ success: { username: user } }] : [{ error: { type: 101, address: '', description: 'link button not pressed' } }]];
    if (!u.pathname.startsWith('/api/' + user + '/')) return [u.pathname.startsWith('/api/') ? 200 : 404, [{ error: { type: 1, description: 'unauthorized user' } }]];
    const path = u.pathname.split('/').slice(3);
    if (path.length === 1) return [200, lights];
    if (!lights[path[1]]) return [200, [{ error: { type: 3 } }]];
    if (r.method === 'PUT') { lights[path[1]].state.on = JSON.parse(r.body).on; return [200, [{ success: {} }]]; }
    return [200, lights[path[1]]];
  };
  const w = world({ raw: {}, key: '' }); w.homes[HOME] = bridge; w.ask({ action: 'scan', network: '192.168.1' });
  const f = w.ask({}).scan.found.find((x) => x.kind === 'hue'); assert.equal(f.id, HUE); assert.equal(f.name, 'Workshop bridge');
  w.ask({ action: 'connect', kind: 'hue', address: HOME }); assert.match(w.ask({}).link.error, /round button/);
  pressed = true; w.ask({ action: 'connect', kind: 'hue', address: HOME }); assert.equal(w.ask({}).link.error, null);
  const { items } = w.ask({ action: 'list', id: HUE }); assert.equal(JSON.stringify(items), JSON.stringify([{ ch: 7, ref: '7', name: 'Shop vac', model: 'LOM001' }]));
  w.load({ v: 1, rev: 1, plugs: [{ id: HUE, kind: 'hue', name: 'Workshop bridge', outlets: [outlet({ ref: '7' })] }] });
  w.line('M8'); assert.equal(lights[7].state.on, true); w.line('M9'); w.wait(1500); assert.equal(lights[7].state.on, false);
  lights[7].state.reachable = false; w.wait(16000); assert.match(w.ask({}).plugs[0].error, /can’t reach/);
  w.homes['192.168.1.51'] = bridge; delete w.homes[HOME]; lights[7].state.reachable = true;
  w.ask({ action: 'probe', ip: '192.168.1.51' }); w.wait(16000); assert.equal(w.ask({}).plugs[0].reachable, true, 'follows the bridge to its new address');
});

test('WeMo: found on whichever port it uses, named, switched, followed to another port', () => {
  let port = '49154', state = '0', type = 'Socket';
  const wemo = (u, r) => {
    if (u.port !== port) return CLOSED;
    if (u.pathname === '/setup.xml') return [200, `<?xml version="1.0"?><root xmlns="urn:Belkin:device-1-0"><device><deviceType>urn:Belkin:device:controllee:1</deviceType><friendlyName>Tom &amp; Vac</friendlyName><modelName>${type}</modelName><UDN>uuid:${type}-1_0-221517K0101769</UDN><macAddress>94103E2B5C1A</macAddress><binaryState>0</binaryState></device></root>`];
    const action = /#(\w+)"$/.exec(r.headers.SOAPACTION)[1]; assert.equal(u.pathname, '/upnp/control/basicevent1');
    if (action === 'SetBinaryState') state = /<BinaryState>(\d)</.exec(r.body)[1];
    return [200, `<s:Envelope><s:Body><u:${action}Response xmlns:u="urn:Belkin:service:basicevent:1"><BinaryState>${state}</BinaryState></u:${action}Response></s:Body></s:Envelope>`];
  };
  const w = world({ raw: {}, key: '' }); w.homes[HOME] = wemo; w.ask({ action: 'scan', network: '192.168.1' });
  const f = w.ask({}).scan.found[0].kind === 'wemo' ? w.ask({}).scan.found[0] : w.ask({}).scan.found.find((x) => x.kind === 'wemo');
  assert.equal(JSON.stringify([f.id, f.name, f.outlets[0].ch]), '["94103e2b5c1a","Tom & Vac",1]');
  w.load(one({ kind: 'wemo', id: f.id, ip: HOME })); w.line('M8'); assert.equal(state, '1');
  port = '49153'; w.wait(16000); assert.equal(w.ask({}).plugs[0].reachable, true); w.line('M9'); w.wait(1500); assert.equal(state, '0');
  state = '8|1690000000|0'; w.wait(3000); assert.equal(w.ask({}).plugs[0].outlets[0].on, true);
  type = 'CoffeeMaker'; w.ask({ action: 'probe', ip: HOME }); assert.match(w.ask({}).probe.result.text, /no outlet/);
});

test('HomeWizard: found, switched, and its two ways of saying no', () => {
  let on = false, api = true, lock = false;
  const w = world({ raw: {}, key: '' });
  w.homes[HOME] = (u, r) => {
    if (u.port) return CLOSED;
    if (!u.pathname.startsWith('/api')) return [404, ''];
    if (!api) return [403, { error: { id: 202, description: 'API not enabled' } }];
    if (u.pathname === '/api') return [200, { product_type: 'HWE-SKT', product_name: 'Energy Socket', serial: '5c2fafabcdef', firmware_version: '4.07', api_version: 'v1' }];
    if (r.method === 'PUT') { if (lock) return [400, { error: {} }]; on = JSON.parse(r.body).power_on; return [200, { power_on: on }]; }
    return [200, { power_on: on, switch_lock: lock, brightness: 255 }];
  };
  w.ask({ action: 'probe', ip: HOME }); const f = w.ask({}).scan.found[0]; assert.equal(f.kind + f.id, 'homewizard5c2fafabcdef');
  w.load(one({ kind: 'homewizard', id: f.id, ip: HOME })); w.line('M8'); assert.equal(on, true);
  lock = true; w.line('M9'); w.wait(5000); assert.match(w.notices[0][1], /switch lock/);
  api = false; w.ask({ action: 'probe', ip: HOME }); assert.match(w.ask({}).probe.result.text, /Local API/);
});

test('Refoss: signed with an empty key, with or without a Meross account', () => {
  for (const key of ['', KEY]) {
    const w = world({ raw: {}, key }); Object.assign(w.plug, { key: '', type: 'r10', state: { 0: 0 } });
    w.ask({ action: 'probe', ip: IP }); const f = w.ask({}).scan.found[0]; assert.equal(f.kind, 'refoss'); assert.equal(f.outlets[0].ch, 0);
    w.load(one({ kind: 'refoss', id: UUID, ip: IP }, { ch: 0 })); w.line('M8'); assert.equal(w.plug.state[0], 1);
  }
});

test('the window has no field that hides the cursor’s place from an on-screen keyboard', () => {
  assert.doesNotMatch(readFileSync(new URL('../config.html', import.meta.url), 'utf8'), /<input[^>]*type="(email|number)"/);
});
