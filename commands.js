/**
 * Smart Outlets: background script (ncSender v2).
 *
 * ncSender runs this file itself (Jint), not in a browser: no fetch, no
 * setTimeout, no crypto. Every call into it holds the lock the machine's
 * commands wait on, so nothing here waits: web requests answer in callbacks and
 * a timer does what has to happen later.
 *
 * Every plug is switched over the local network. What differs between brands is
 * in DRIVERS: who are you, what is on, switch. The rest of the file doesn't know
 * which brand it is talking to.
 *
 * Meross plugs obey only requests signed with their account's key, so Meross's
 * cloud is used at sign-in, to get it. The key is kept in pluginContext.storage,
 * which ncSender does not serve to the network; the password is never kept.
 * Home Assistant and a Hue bridge are hubs: one address for many outlets, opened with
 * a token kept in the same storage. A token never goes to an address from the settings,
 * which anyone on the network can write. Home Assistant's goes only where it was given for;
 * a Hue bridge is followed when a search finds it at a new address.
 * Never log a request, an answer from the cloud, the key or a token.
 */
var CLOUD_HOST = 'https://iotx-us.meross.com';
var CLOUD_SECRET = '23x17ahWarFH6w29';   // the same in every copy of the Meross app

var TICK_MS = 500;
var POLL_OPEN_MS = 2000;      // how often a plug is read while the window is open
var POLL_IDLE_MS = 10000;     // and while it isn't
var POLL_LOST_MS = 15000;     // a plug that doesn't answer
var WINDOW_OPEN_MS = 8000;    // the window asked for the status this recently
var LOCAL_TIMEOUT_MS = 2500;
var CLOUD_TIMEOUT_MS = 15000;
var RETRY_MS = 1000;
var MAX_TRIES = 3;
var MAX_JOURNAL = 30;
var ANNOUNCE_MS = 10000;
var SCAN_BATCH = 40;
var MAX_DELAY_S = 600;
var REST_MS = 800;            // the machine must have been still this long to count as done moving
var WAITING = -1;             // pending: off once the machine gets there, not at a set time

var IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
var ID_RE = /^([0-9a-f]{12}|[0-9a-f]{32})$/;   // a MAC address, or Meross's uuid, which ends with one
var HUB_RE = /^(?:(https?):\/\/)?([a-z0-9.-]+)(?::(\d{1,5}))?\/?$/i;
var HA_ID = '000000008123';     // one Home Assistant, whatever its address
var SLOW_TIMEOUT_MS = 10000;   // Home Assistant answers once the device itself has
var SETTLE_MS = 10000;         // a hub may still show the old state this long after switching
var URL_RE = /^http:\/\/([0-9.]+)(:\d{1,5})?(\/\S*)?$/i;

var cfg = { v: 1, rev: 0, plugs: [] };
var secret = { key: '', account: '', names: {}, pending: {}, hubs: {} };   // names: what the Meross account calls its plugs
var plugs = [];
var outlets = [];
var journal = [];
var lastJob = null;
var machine = { job: '', status: '', line: 0, restSince: 0 };
var lastAsked = 0;
var lastAnnounced = 0;
var pendingSaved = '{}';
var RECALL_MS = 60000;           // what the window handed over before a Save is taken up again this soon after
var login = { busy: false, error: null };
var scan = { running: false, prefix: '', done: 0, found: [], error: null, count: 0 };
var probe = { ip: '', busy: false, result: null };
var link = { kind: '', busy: false, error: null };   // connecting a hub
var hubLists = {};                                   // what a hub has to offer: { id: { rev, items } }
var refused = {};                                    // hubs that turned their token down: not asked again until it is replaced
var hubBusy = {};
var wemoPorts = {};

/* ---------- small helpers ---------- */

function host(name) {
  var p = typeof pluginContext !== 'undefined' ? pluginContext : null;
  return p && p[name] ? p[name] : null;
}

function utf8(text) {
  return unescape(encodeURIComponent(String(text)));
}

function base64(text) {
  var abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var s = utf8(text);
  var out = '';
  for (var i = 0; i < s.length; i += 3) {
    var b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
    var n = (s.charCodeAt(i) << 16) | ((b || 0) << 8) | (c || 0);
    out += abc.charAt(n >> 18) + abc.charAt((n >> 12) & 63) +
      (i + 1 < s.length ? abc.charAt((n >> 6) & 63) : '=') + (i + 2 < s.length ? abc.charAt(n & 63) : '=');
  }
  return out;
}

// RFC 1321. Meross signs every message with MD5; nothing here relies on it being strong.
var MD5_SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
var MD5_SINE = [];
for (var sine = 0; sine < 64; sine++) MD5_SINE.push(Math.floor(Math.abs(Math.sin(sine + 1)) * 4294967296) | 0);

function md5(text) {
  var s = utf8(text);
  var words = [];
  var blocks = ((s.length + 8) >> 6) + 1;
  for (var w = 0; w < blocks * 16; w++) words.push(0);
  for (var i = 0; i < s.length; i++) words[i >> 2] |= s.charCodeAt(i) << ((i % 4) * 8);
  words[s.length >> 2] |= 0x80 << ((s.length % 4) * 8);
  words[blocks * 16 - 2] = s.length * 8;
  var h = [1732584193, -271733879, -1732584194, 271733878];
  for (var at = 0; at < words.length; at += 16) {
    var a = h[0], b = h[1], c = h[2], d = h[3];
    for (var k = 0; k < 64; k++) {
      var round = k >> 4;
      var f = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
      var g = round === 0 ? k : round === 1 ? (5 * k + 1) % 16 : round === 2 ? (3 * k + 5) % 16 : (7 * k) % 16;
      var sum = (a + f + MD5_SINE[k] + words[at + g]) | 0;
      var by = MD5_SHIFT[round * 4 + (k % 4)];
      a = d; d = c; c = b;
      b = (b + ((sum << by) | (sum >>> (32 - by)))) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
  }
  var hex = '';
  for (var n = 0; n < 16; n++) hex += ('0' + ((h[n >> 2] >>> ((n % 4) * 8)) & 255).toString(16)).slice(-2);
  return hex;
}

function randomHex(length) {
  var s = '';
  while (s.length < length) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** The address of a home-network web page, or ''. */
function localUrl(text) {
  var url = String(text || '').trim();
  var m = URL_RE.exec(url);
  return m && url.length <= 500 && privateIp(m[1]) ? url : '';
}

/** A home-network address, or ''. The settings can be written by anyone on the network, so nothing else is called. */
function privateIp(text) {
  var m = IP_RE.exec(String(text || '').trim());
  if (!m) return '';
  var p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (p[0] > 255 || p[1] > 255 || p[2] > 255 || p[3] > 255) return '';
  var home = p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31);
  return home ? p.join('.') : '';
}

/** The address of a hub on the home network ("192.168.1.20", "homeassistant.local:8123"), or ''. */
function hubBase(text, port) {
  var m = HUB_RE.exec(String(text || '').trim());
  if (!m) return '';
  var name = m[2].toLowerCase();
  var home = /^[0-9.]+$/.test(name) ? privateIp(name) : /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name) && (name.indexOf('.') < 0 || /\.(local|lan|home|internal|home\.arpa)$/.test(name));
  return home ? (m[1] || 'http').toLowerCase() + '://' + name + ':' + (m[3] || port) : '';
}

/** A number that stands for a name: outlets are numbered. */
function numberOf(text) {
  var h = 2166136261;
  for (var i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return h;
}

function mask(email) {
  var at = String(email).indexOf('@');
  return at < 1 ? '' : email.charAt(0) + '•••' + email.slice(at);
}

/* ---------- G-code ---------- */

/** The words of a line in one spelling: "m03 S1000 (go)" gives ["M3", "S1000"]. */
function words(line) {
  var text = String(line || '').replace(/\([^)]*\)/g, ' ').replace(/;.*$/, '').toUpperCase().trim();
  if (!text || /^[$\[%#O]/.test(text)) return [];
  var out = [];
  text.replace(/([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g, function (_, letter, number) { out.push(letter + Number(number)); return ''; });
  return out;
}

/** Where a trigger is completed in a line, or -1. "M64 P1" needs both words, "M3" only that one. */
function foundAt(trigger, line) {
  var last = -1;
  for (var i = 0; i < trigger.length; i++) {
    var at = line.indexOf(trigger[i]);
    if (at < 0) return -1;
    if (at > last) last = at;
  }
  return last;
}

function latest(triggers, line) {
  var best = { at: -1, text: '' };
  for (var i = 0; i < triggers.length; i++) {
    var at = foundAt(triggers[i].words, line);
    if (at > best.at) best = { at: at, text: triggers[i].text };
  }
  return best;
}

/* ---------- settings ---------- */

function oneOf(value, allowed) { return allowed.indexOf(value) >= 0 ? value : ''; }

function codes(list) {
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function (c) {
    var text = String(c || '').toUpperCase().replace(/\s+/g, ' ').trim().slice(0, 40);
    if (words(text).length && out.indexOf(text) < 0) out.push(text);
  });
  return out.slice(0, 12);
}

function cleanOutlet(o, index, hub) {
  o = o || {};
  var ch = Math.floor(Number(o.ch));
  if (!(ch >= 0 && ch <= 32)) ch = index;
  var ref = hub ? String(o.ref || '') : '';
  if (hub && !hub.ref.test(ref)) return null;
  if (hub) ch = hub.number(ref);
  var clean = {
    ch: ch,
    name: String(o.name || 'Outlet ' + ch).slice(0, 40),
    icon: String(o.icon || '').replace(/[^a-z]/g, '').slice(0, 12),
    use: o.use !== false,
    auto: o.auto !== false,
    on: codes(o.on),
    off: codes(o.off),
    delay: Math.max(0, Math.min(MAX_DELAY_S, Math.round(Number(o.delay) || 0))),
    pause: oneOf(o.pause, ['on', 'off']),
    resume: oneOf(o.resume, ['on', 'off']),
    end: oneOf(o.end, ['on', 'off'])
  };
  if (hub) clean.ref = ref;
  return clean;
}

function cleanPlug(p) {
  p = p || {};
  var id = String(p.id || '').toLowerCase();
  var kind = String(p.kind || '');
  if (!ID_RE.test(id) || !DRIVERS.hasOwnProperty(kind)) return null;
  var hub = DRIVERS[kind].hub;
  var plug = {
    id: id,
    kind: kind,
    name: String(p.name || 'Smart plug').slice(0, 60),
    model: String(p.model || '').slice(0, 30),
    ip: privateIp(p.ip),
    outlets: (Array.isArray(p.outlets) ? p.outlets : []).slice(0, hub ? 32 : 16).map(function (o, i) { return cleanOutlet(o, i, hub); }).filter(Boolean)
  };
  if (kind === 'shelly') plug.gen = Number(p.gen) >= 2 ? 2 : 1;
  if (kind === 'http') {
    var h = p.http || {};
    plug.http = { on: localUrl(h.on), off: localUrl(h.off), state: localUrl(h.state), match: String(h.match || '').slice(0, 100), post: h.post === true };
    if (!plug.http.on || !plug.http.off) return null;
    plug.ip = privateIp(URL_RE.exec(plug.http.on)[1]);
  }
  return plug.ip || hub ? plug : null;
}

function buildInitialConfig(raw) {
  raw = raw || {};
  cfg = { v: 1, rev: Number(raw.rev) || 0, plugs: (Array.isArray(raw.plugs) ? raw.plugs : []).map(cleanPlug).filter(Boolean) };

  var storage = host('storage');
  var kept = null;
  try { kept = storage ? storage.get() : null; } catch (e) {}
  kept = kept || {};
  secret = { key: kept.key || '', account: kept.account || '', names: kept.names || {}, pending: kept.pending || {}, hubs: kept.hubs || {} };
  pendingSaved = JSON.stringify(secret.pending);
  var recall = kept.recall && Date.now() - kept.recall.at < RECALL_MS ? kept.recall : null;
  journal = recall ? recall.journal : [];

  build();
  if (recall) {
    outlets.forEach(function (o) {
      var was = recall.last[o.id];
      if (was) { o.on = was.on; o.by = was.by; o.changedAt = was.at; }
    });
  }
  if (host('setInterval')) {
    pluginContext.setInterval(tick, TICK_MS);
    tick();
  }
  return cfg;
}

function build() {
  var now = Date.now();
  plugs = [];
  outlets = [];
  var add = function (p, list) {
    var plug = { cfg: p, id: p.id, ip: p.ip, driver: DRIVERS[p.kind], blind: p.kind === 'http' && !p.http.state, asked: null,
                 busy: false, verified: false, reachable: null, ms: null, error: null, nextPoll: 0, used: false, outlets: [] };
    list.forEach(function (c) {
      var triggers = function (list) { return list.map(function (t) { return { text: t, words: words(t) }; }); };
      var o = { id: p.id.slice(-12) + '-' + c.ch, plug: plug, cfg: c, ch: c.ch, on: null, want: null, why: '', tries: 0, retryAt: 0,
                offAt: null, offLine: null, offWhy: '', by: '', changedAt: null, error: null, shown: null,
                onWords: triggers(c.on), offWords: triggers(c.off) };
      var due = Number(secret.pending[o.id]);
      if (due) {                          // it was waiting to switch off when the settings were saved
        if (due === WAITING) o.offLine = 0;
        else o.offAt = Math.min(due, now + MAX_DELAY_S * 1000);
        o.offWhy = 'Run-on time over';
      }
      plug.outlets.push(o);
      if (c.use) {
        plug.used = true;
        outlets.push(o);
      }
    });
    plugs.push(plug);
  };
  cfg.plugs.forEach(function (p) {
    // Behind a hub every outlet is a device of its own: a slow or missing one doesn't hold the others back.
    if (DRIVERS[p.kind].hub) p.outlets.forEach(function (c) { if (c.use) add(p, [c]); });
    else add(p, p.outlets);
  });
  announce(now);
}

function saveSecret() {
  var storage = host('storage');
  pendingSaved = JSON.stringify(secret.pending);
  return storage ? storage.set(secret) !== false : false;
}

/* ---------- talking to a plug ---------- */

/** One web request. callback(status, answer as JSON or null, answer as text); status 0: nobody there; -2: somebody is, with nothing at that port. */
function web(request, callback) {
  var http = host('http');
  var sent = http && http.request(request, function (r) {
    var json = null;
    try { json = JSON.parse(r.body); } catch (e) {}
    callback(r.status || (/refused/i.test(r.error || '') ? -2 : 0), json && typeof json === 'object' ? json : null, String(r.body || ''));
  });
  if (!sent) callback(-1, null, '');
}

function get(url, timeoutMs, callback) { web({ url: url, timeoutMs: timeoutMs }, callback); }

/** What went wrong with a request that didn't bring what it should. */
function trouble(status) {
  if (status === -1) return { code: 'host', text: 'ncSender can’t send web requests for this plugin' };
  if (status <= 0) return { code: status ? 'closed' : 'silent', text: 'No answer' };
  if (status === 401) return { code: 'password', text: 'This plug is protected by a password, which Smart Outlets can’t use yet' };
  if (status >= 400) return { code: 'refused', text: 'The plug refused (HTTP ' + status + ')' };
  return { code: 'other', text: 'Something else answers at this address' };
}

function macOf(text) {
  var mac = String(text || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  return mac.length === 12 ? mac : '';
}

/** A plug as a search found it. outlets: [[channel, name], ...]; problem: why its outlets can't be used. */
function device(kind, id, ip, name, model, list, problem) {
  return {
    kind: kind, id: id, ip: ip, name: name, model: String(model || ''), problem: problem || null,
    // Not used until picked in the window: the network also holds the house's own plugs.
    outlets: list.map(function (o) { return { ch: o[0], name: String(list.length > 1 ? o[1] || 'Outlet ' + o[0] : name), use: false, auto: true, on: [], off: [], delay: 0, pause: '', resume: '', end: '' }; })
  };
}

var NOTHING = { code: 'none', text: 'It has no outlet to switch' };

/**
 * One entry per brand:
 *   find(ip, timeoutMs, callback)   callback(device or null, whether anybody answered)
 *   read(plug, callback)            callback(error, id of the plug that answered, { channel: on })
 *   set(plug, channel, on, callback)   callback(error)
 * A hub also has:
 *   hub: { ref, number }            what its devices are called, and the number that stands for one
 *   connect(request, callback)      callback(error text, id, { base, token })
 *   list(id, callback)              callback(error, name, [[ref, name, model], ...])
 */
var DRIVERS = {

  // http://<ip>/config, every message signed with the account's key. A plug says who it is even
  // when it refuses the signature.
  meross: {
    ask: function (ip, key, method, namespace, payload, timeoutMs, callback) {
      var id = randomHex(32);
      var ts = Math.floor(Date.now() / 1000);
      web({
        url: 'http://' + ip + '/config',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeoutMs: timeoutMs,
        body: JSON.stringify({
          header: { from: '/app/ncsender/subscribe', messageId: id, method: method, namespace: namespace, payloadVersion: 1,
                    timestamp: ts, sign: md5(id + key + ts) },
          payload: payload
        })
      }, function (status, answer) {
        if (!answer || !answer.header) return callback(trouble(status), null, '');
        var from = /\/appliance\/([0-9a-f]{32})\//i.exec(answer.header.from || '');
        var uuid = from ? from[1].toLowerCase() : '';
        var problem = answer.payload && answer.payload.error;
        if (!problem) return callback(null, answer.payload || {}, uuid);
        callback(Number(problem.code) !== 5001 ? { code: 'refused', text: 'The plug refused (' + problem.code + ')' }
          : { code: 'key', text: key ? 'The plug refused the key. Sign in to Meross again' : 'Sign in to Meross to use this plug' }, null, uuid);
      });
    },
    toggles: function (payload) {
      var t = payload && payload.all && payload.all.digest && payload.all.digest.togglex;
      return Array.isArray(t) ? t : t ? [t] : [];
    },
    find: function (ip, timeoutMs, callback) {
      var ask = function (key, seen) {
        DRIVERS.meross.ask(ip, key, 'GET', 'Appliance.System.All', {}, timeoutMs, function (error, payload, uuid) {
          if (!uuid) return seen ? callback(seen, true) : callback(null, !!error && error.code !== 'silent' && error.code !== 'closed', !!error && error.code === 'closed');
          var known = secret.names[uuid] || {};
          if (error) {
            var d = seen || device('meross', uuid, ip, known.name || 'Meross plug ' + uuid.slice(-4), known.type, [], error);
            // Refoss's plugs come from the same maker and are signed with an empty key.
            return key && error.code === 'key' ? ask('', d) : callback(d, true);
          }
          var type = String((payload.all && payload.all.system && payload.all.system.hardware && payload.all.system.hardware.type) || '');
          var refoss = /^r\d/i.test(type);
          // Only plugs and switches: a Meross garage door opener also answers here.
          var list = refoss || /^ms[sp]/i.test(type) ? DRIVERS.meross.toggles(payload).map(function (t) { return Number(t.channel); }) : [];
          if (list.length > 1) list = list.filter(function (ch) { return ch > 0; });   // channel 0 is all of them at once
          callback(device(key ? 'meross' : 'refoss', uuid, ip, known.name || (refoss ? 'Refoss' : 'Meross') + ' plug ' + uuid.slice(-4), type,
            list.map(function (ch) { return [ch, (known.outlets || [])[ch]]; }), list.length ? null : NOTHING), true);
        });
      };
      ask(secret.key, null);
    },
    read: function (plug, callback) {
      DRIVERS.meross.ask(plug.ip, plug.cfg.kind === 'refoss' ? '' : secret.key, 'GET', 'Appliance.System.All', {}, LOCAL_TIMEOUT_MS, function (error, payload, uuid) {
        var on = {};
        DRIVERS.meross.toggles(payload).forEach(function (t) { on[t.channel] = Number(t.onoff) === 1; });
        callback(error, uuid, on);
      });
    },
    set: function (plug, ch, on, callback) {
      DRIVERS.meross.ask(plug.ip, plug.cfg.kind === 'refoss' ? '' : secret.key, 'SET', 'Appliance.Control.ToggleX', { togglex: { channel: ch, onoff: on ? 1 : 0 } }, LOCAL_TIMEOUT_MS, callback);
    }
  },

  // https://shelly-api-docs.shelly.cloud. gen 1 has its own addresses; gen 2 and later share the RPC ones.
  shelly: {
    find: function (ip, timeoutMs, callback) {
      get('http://' + ip + '/shelly', timeoutMs, function (status, me) {
        var id = me ? macOf(me.mac) : '';
        var gen = !me ? 0 : Number(me.gen) >= 2 ? 2 : me.type ? 1 : 0;
        if (!id || !gen) return callback(null, status > 0);
        var model = me.app || me.model || me.type;
        var done = function (name, list, problem) {
          var d = device('shelly', id, ip, String(name || 'Shelly ' + id.slice(-4)), model, list, problem || (list.length ? null : NOTHING));
          d.gen = gen;
          callback(d, true);
        };
        if (me.auth || me.auth_en) return done('', [], trouble(401));
        get('http://' + ip + (gen === 1 ? '/settings' : '/rpc/Shelly.GetConfig'), timeoutMs, function (status, all) {
          if (status !== 200 || !all) return done('', [], trouble(status));
          if (gen === 1) return done(all.name, all.mode === 'roller' ? [] : (all.relays || []).map(function (r, i) { return [i, r && r.name]; }));
          var list = [];
          Object.keys(all).forEach(function (key) {
            var m = /^switch:(\d+)$/.exec(key);
            if (m) list.push([Number(m[1]), all[key] && all[key].name]);
          });
          done(all.sys && all.sys.device && all.sys.device.name, list);
        });
      });
    },
    read: function (plug, callback) {
      var gen = plug.cfg.gen;
      get('http://' + plug.ip + (gen === 1 ? '/status' : '/rpc/Shelly.GetStatus'), LOCAL_TIMEOUT_MS, function (status, all) {
        var id = status === 200 && all ? macOf(gen === 1 ? all.mac : all.sys && all.sys.mac) : '';
        if (!id) return callback(trouble(status), '', {});
        var on = {};
        if (gen === 1) (all.relays || []).forEach(function (r, i) { on[i] = r.ison === true; });
        else Object.keys(all).forEach(function (key) { if (/^switch:\d+$/.test(key)) on[key.slice(7)] = all[key].output === true; });
        callback(null, id, on);
      });
    },
    set: function (plug, ch, on, callback) {
      get('http://' + plug.ip + (plug.cfg.gen === 1 ? '/relay/' + ch + '?turn=' + (on ? 'on' : 'off') : '/rpc/Switch.Set?id=' + ch + '&on=' + on), LOCAL_TIMEOUT_MS, function (status, answer) {
        var done = status === 200 && answer && (plug.cfg.gen === 1 ? answer.ison === on : 'was_on' in answer);
        callback(done ? null : trouble(status));
      });
    }
  },

  // https://tasmota.github.io/docs/Commands/#with-web-requests
  tasmota: {
    command: function (ip, text, timeoutMs, callback) { get('http://' + ip + '/cm?cmnd=' + encodeURIComponent(text), timeoutMs, callback); },
    power: function (all) {
      var on = {};
      var state = (all && all.StatusSTS) || {};
      Object.keys(state).forEach(function (key) {
        var m = /^POWER(\d*)$/.exec(key);
        if (m) on[m[1] || 1] = /^(on|1|true)$/i.test(String(state[key]));
      });
      return on;
    },
    find: function (ip, timeoutMs, callback) {
      this.command(ip, 'Status 0', timeoutMs, function (status, all) {
        var id = all && all.Status && all.StatusNET ? macOf(all.StatusNET.Mac) : '';
        if (!id && status === 401 && all && all.WARNING) return callback(device('tasmota', '', ip, 'Tasmota', '', [], trouble(401)), true);
        if (!id) return callback(null, status > 0);
        var names = [].concat(all.Status.FriendlyName || []);
        var list = Object.keys(DRIVERS.tasmota.power(all)).map(function (ch) { return [Number(ch), names[ch - 1]]; });
        callback(device('tasmota', id, ip, all.Status.DeviceName || names[0] || 'Tasmota ' + id.slice(-4), '', list, list.length ? null : NOTHING), true);
      });
    },
    read: function (plug, callback) {
      this.command(plug.ip, 'Status 0', LOCAL_TIMEOUT_MS, function (status, all) {
        var id = status === 200 && all && all.StatusNET ? macOf(all.StatusNET.Mac) : '';
        callback(id ? null : trouble(status), id, DRIVERS.tasmota.power(all));
      });
    },
    set: function (plug, ch, on, callback) {
      this.command(plug.ip, 'Power' + ch + ' ' + (on ? 'On' : 'Off'), LOCAL_TIMEOUT_MS, function (status, answer) {
        callback(status === 200 && answer && ('POWER' + ch in answer || 'POWER' in answer) ? null : trouble(status));
      });
    }
  },

  // Anything with a web address for on and one for off. It can't say who it is, and only says what is
  // on if it has an address for that too.
  http: {
    find: function (ip, timeoutMs, callback) { callback(null, false); },
    read: function (plug, callback) {
      var h = plug.cfg.http;
      if (!h.state) return callback(null, plug.id, {});
      get(h.state, LOCAL_TIMEOUT_MS, function (status, json, text) {
        if (status < 200 || status > 299) return callback(trouble(status), '', {});
        var bare = function (s) { return String(s).replace(/\s+/g, ''); };
        var on = {};
        on[plug.outlets[0] ? plug.outlets[0].ch : 1] = bare(text).indexOf(bare(h.match || '"state":"ON"')) >= 0;
        callback(null, plug.id, on);
      });
    },
    set: function (plug, ch, on, callback) {
      var h = plug.cfg.http;
      web({ url: on ? h.on : h.off, method: h.post ? 'POST' : 'GET', timeoutMs: LOCAL_TIMEOUT_MS }, function (status) {
        callback(status >= 200 && status <= 299 ? null : trouble(status));
      });
    }
  },

  // https://api-documentation.homewizard.com/docs/v1. The plug answers only with "Local API" on in its app.
  homewizard: {
    find: function (ip, timeoutMs, callback) {
      get('http://' + ip + '/api', timeoutMs, function (status, me) {
        if (me && me.error && Number(me.error.id) === 202) return callback(device('homewizard', '', ip, 'HomeWizard', '', [], { code: 'off', text: 'Turn on “Local API” for it in the HomeWizard app, then try again' }), true);
        var id = me && /^HWE-/.test(me.product_type || '') ? macOf(me.serial) : '';
        if (!id) return callback(null, status > 0);
        var plug = me.product_type === 'HWE-SKT';
        callback(device('homewizard', id, ip, 'HomeWizard plug ' + id.slice(-4), me.product_type, plug ? [[1, '']] : [], plug ? null : NOTHING), true);
      });
    },
    read: function (plug, callback) {
      get('http://' + plug.ip + '/api', LOCAL_TIMEOUT_MS, function (status, me) {
        var id = me ? macOf(me.serial) : '';
        if (!id) return callback(trouble(status), '', {});
        get('http://' + plug.ip + '/api/v1/state', LOCAL_TIMEOUT_MS, function (status, state) {
          var known = status === 200 && state && typeof state.power_on === 'boolean';
          callback(known ? null : trouble(status), id, known ? { 1: state.power_on } : {});
        });
      });
    },
    set: function (plug, ch, on, callback) {
      web({ url: 'http://' + plug.ip + '/api/v1/state', method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ power_on: on }), timeoutMs: LOCAL_TIMEOUT_MS }, function (status, answer) {
        if (status === 200 && answer && answer.power_on === on) return callback(null);
        callback(status > 0 ? { code: 'refused', text: 'The plug refused. Is its switch lock on in the HomeWizard app?' } : trouble(status));
      });
    }
  },

  // Belkin WeMo: UPnP, on a port that changes when the plug restarts. As pywemo does it.
  wemo: {
    tag: function (text, name) {
      var m = new RegExp('<' + name + '>([^<]*)</' + name + '>').exec(text);
      return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&').trim() : '';
    },
    // callback(its description, trouble)
    describe: function (ip, timeoutMs, callback) {
      var ports = [49153, 49152, 49154, 49155];
      if (wemoPorts[ip]) ports = [wemoPorts[ip]].concat(ports.filter(function (p) { return p !== wemoPorts[ip]; }));
      var next = function (i) {
        get('http://' + ip + ':' + ports[i] + '/setup.xml', timeoutMs, function (status, json, text) {
          if (status === 200 && /urn:Belkin:/.test(text)) {
            wemoPorts[ip] = ports[i];
            return callback(text, null);
          }
          if (!status || i === ports.length - 1) return callback('', trouble(status));
          next(i + 1);
        });
      };
      next(0);
    },
    act: function (ip, action, inside, callback) {
      var service = 'urn:Belkin:service:basicevent:1';
      web({
        url: 'http://' + ip + ':' + wemoPorts[ip] + '/upnp/control/basicevent1', method: 'POST', timeoutMs: LOCAL_TIMEOUT_MS,
        headers: { 'Content-Type': 'text/xml', SOAPACTION: '"' + service + '#' + action + '"' },
        body: '<?xml version="1.0" encoding="utf-8"?>\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">\n<s:Body>\n<u:' +
          action + ' xmlns:u="' + service + '">\n' + inside + '\n</u:' + action + '>\n</s:Body>\n</s:Envelope>'
      }, function (status, json, text) { callback(status === 200 && text.indexOf(action + 'Response') >= 0 ? null : trouble(status), DRIVERS.wemo.tag(text, 'BinaryState')); });
    },
    find: function (ip, timeoutMs, callback) {
      this.describe(ip, timeoutMs, function (text, error) {
        var id = macOf(DRIVERS.wemo.tag(text, 'macAddress'));
        if (!id) return callback(null, !!text || error.code === 'other' || error.code === 'refused');
        var plug = /uuid:(Socket|Insight|OutdoorPlug|Lightswitch)/i.test(DRIVERS.wemo.tag(text, 'UDN'));
        callback(device('wemo', id, ip, DRIVERS.wemo.tag(text, 'friendlyName') || 'WeMo ' + id.slice(-4), DRIVERS.wemo.tag(text, 'modelName'), plug ? [[1, '']] : [], plug ? null : NOTHING), true);
      });
    },
    read: function (plug, callback) {
      this.describe(plug.ip, LOCAL_TIMEOUT_MS, function (text, error) {
        var id = macOf(DRIVERS.wemo.tag(text, 'macAddress'));
        if (!id) return callback(error || trouble(200), '', {});
        DRIVERS.wemo.act(plug.ip, 'GetBinaryState', '', function (error, state) {
          var known = /^\d/.test(state);   // an Insight adds more after a "|", and says 8 for on with nothing running
          callback(error || (known ? null : trouble(200)), id, known ? { 1: state.charAt(0) !== '0' } : {});
        });
      });
    },
    set: function (plug, ch, on, callback) {
      this.act(plug.ip, 'SetBinaryState', '<BinaryState>' + (on ? 1 : 0) + '</BinaryState>', callback);   // it says "Error" when it already was
    }
  },

  // https://developers.home-assistant.io/docs/api/rest
  ha: {
    hub: { ref: /^(switch|input_boolean|light|fan)\.[a-z0-9_]{1,100}$/, number: numberOf },
    ask: function (hub, path, body, callback) {
      web({ url: hub.base + '/api/' + path, method: body ? 'POST' : 'GET', timeoutMs: body ? SLOW_TIMEOUT_MS : LOCAL_TIMEOUT_MS * 2,
            headers: { Authorization: 'Bearer ' + hub.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, callback);
    },
    find: function (ip, timeoutMs, callback) {
      get('http://' + ip + ':8123/manifest.json', timeoutMs, function (status, me) {
        if (!me || me.name !== 'Home Assistant') return callback(null, status > 0);
        callback(hubDevice('ha', HA_ID, ip, 'Home Assistant', ''), true);
      });
    },
    connect: function (req, callback) {
      var hub = { kind: 'ha', base: hubBase(req.address, 8123), token: String(req.token || '').trim() };
      if (!hub.base) return callback('Enter Home Assistant’s address on your network, for example 192.168.1.20 or homeassistant.local');
      if (!/^[\w.-]{20,2000}$/.test(hub.token)) return callback('That isn’t an access token. Copy the whole token from Home Assistant');
      this.ask(hub, 'states', null, function (status, all) {
        if (status === 401 || status === 403) return callback('Home Assistant refused this token. Create a new one and paste it whole');
        if (status <= 0) return callback('No answer from ' + hub.base.replace(/^https?:\/\//, ''));
        if (!Array.isArray(all)) return callback('Something else answers at this address');
        callback('', HA_ID, hub);
      });
    },
    list: function (id, callback) {
      this.ask(secret.hubs[id], 'states', null, function (status, all) {
        if (status !== 200 || !Array.isArray(all)) return callback(hubTrouble(id, status));
        callback(null, 'Home Assistant', all.filter(function (s) { return s && DRIVERS.ha.hub.ref.test(s.entity_id || ''); }).map(function (s) {
          return [s.entity_id, (s.attributes && s.attributes.friendly_name) || s.entity_id, s.entity_id];
        }));
      });
    },
    read: function (plug, callback) {
      var ref = plug.outlets[0].cfg.ref;
      this.ask(secret.hubs[plug.id], 'states/' + ref, null, function (status, s) {
        if (status === 404 && s && s.message) return callback({ code: 'gone', text: 'Home Assistant no longer has this device' }, plug.id, {});
        if (status !== 200 || !s || s.entity_id !== ref) return callback(hubTrouble(plug.id, status), plug.id, {});
        if (s.state === 'unavailable') return callback({ code: 'gone', text: 'Home Assistant can’t reach this device' }, plug.id, {});
        callback(null, plug.id, s.state === 'on' || s.state === 'off' ? settled(plug, s.state === 'on') : {});
      });
    },
    set: function (plug, ch, on, callback) {
      var ref = plug.outlets[0].cfg.ref;
      this.ask(secret.hubs[plug.id], 'services/' + ref.split('.')[0] + '/turn_' + (on ? 'on' : 'off'), { entity_id: ref }, function (status) {
        if (status !== 200) return callback(hubTrouble(plug.id, status));
        plug.asked = { on: on, until: Date.now() + SETTLE_MS };
        // It says yes even for a device it can't reach.
        DRIVERS.ha.read(plug, function (error) {
          if (error) plug.asked = null;
          callback(error);
        });
      });
    }
  },

  // https://developers.meethue.com/develop/hue-api: the plugs of a Hue bridge.
  hue: {
    hub: { ref: /^\d{1,5}$/, number: Number },
    problem: function (answer) { return Array.isArray(answer) && answer[0] && answer[0].error ? answer[0].error : null; },
    ask: function (hub, path, callback) { get(hub.base + '/api/' + hub.token + '/' + path, LOCAL_TIMEOUT_MS, callback); },
    who: function (base, timeoutMs, callback) {
      get(base + '/api/config', timeoutMs, function (status, me) {
        callback(me && me.bridgeid ? macOf(String(me.bridgeid).replace(/^(.{6})fffe/i, '$1')) : '', me, status);
      });
    },
    find: function (ip, timeoutMs, callback) {
      this.who('http://' + ip, timeoutMs, function (id, me, status) {
        if (!id) return callback(null, status > 0);
        var hub = secret.hubs[id];
        if (hub && hub.base !== 'http://' + ip + ':80') {   // the same bridge at a new address
          hub.base = 'http://' + ip + ':80';
          saveSecret();
        }
        callback(hubDevice('hue', id, ip, me.name || 'Hue bridge', me.modelid), true);
      });
    },
    connect: function (req, callback) {
      var base = hubBase(req.address, 80);
      if (!base) return callback('Enter the bridge’s address on your network, for example 192.168.1.30');
      this.who(base, LOCAL_TIMEOUT_MS, function (id, me, status) {
        if (!id) return callback(status <= 0 ? 'No answer from this address' : 'Something else answers at this address');
        web({ url: base + '/api', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ devicetype: 'smart_outlets#ncsender' }), timeoutMs: LOCAL_TIMEOUT_MS }, function (status, answer) {
          var given = Array.isArray(answer) && answer[0] && answer[0].success;
          if (given && /^[\w-]{10,100}$/.test(given.username || '')) return callback('', id, { kind: 'hue', base: base, token: given.username });
          var problem = DRIVERS.hue.problem(answer);
          callback(problem && Number(problem.type) === 101 ? 'Press the round button on the bridge, then click Connect within 30 seconds' : 'The bridge refused');
        });
      });
    },
    list: function (id, callback) {
      this.ask(secret.hubs[id], 'lights', function (status, all) {
        if (status !== 200 || !all || Array.isArray(all)) return callback(hubTrouble(id, DRIVERS.hue.problem(all) ? 401 : status));
        callback(null, '', Object.keys(all).filter(function (n) { return /plug-in/i.test(all[n].type || ''); }).map(function (n) { return [n, all[n].name || 'Hue plug ' + n, all[n].modelid || '']; }));
      });
    },
    read: function (plug, callback) {
      this.ask(secret.hubs[plug.id], 'lights/' + plug.outlets[0].cfg.ref, function (status, light) {
        var problem = DRIVERS.hue.problem(light);
        if (problem && Number(problem.type) === 3) return callback({ code: 'gone', text: 'The bridge no longer has this plug' }, plug.id, {});
        if (status !== 200 || !light || !light.state) return callback(hubTrouble(plug.id, problem && Number(problem.type) === 1 ? 401 : status), plug.id, {});
        if (light.state.reachable === false) return callback({ code: 'gone', text: 'The bridge can’t reach this plug' }, plug.id, {});
        callback(null, plug.id, settled(plug, light.state.on === true));
      });
    },
    set: function (plug, ch, on, callback) {
      var hub = secret.hubs[plug.id];
      web({ url: hub.base + '/api/' + hub.token + '/lights/' + plug.outlets[0].cfg.ref + '/state', method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: on }), timeoutMs: LOCAL_TIMEOUT_MS }, function (status, answer) {
        var done = status === 200 && Array.isArray(answer) && answer[0] && answer[0].success;
        if (done) plug.asked = { on: on, until: Date.now() + SETTLE_MS };
        var problem = DRIVERS.hue.problem(answer);
        callback(done ? null : hubTrouble(plug.id, problem && Number(problem.type) === 1 ? 401 : status));
      });
    }
  }
};
DRIVERS.refoss = { find: function (ip, timeoutMs, callback) { callback(null, false); }, read: DRIVERS.meross.read, set: DRIVERS.meross.set };

/* ---------- hubs ---------- */

var HUB_NAME = { ha: 'Home Assistant', hue: 'The bridge' };

function hubDevice(kind, id, ip, name, model) {
  var known = hubLists[id];
  var d = device(kind, id, ip, name, model, [], secret.hubs[id] ? null : { code: 'connect', text: 'Connect it to pick its devices' });
  d.rev = known ? known.rev : 0;
  return d;
}

function hubTrouble(id, status) {
  var kind = (secret.hubs[id] || {}).kind;
  if (status === 401 || status === 403) {
    refused[id] = true;
    return { code: 'connect', text: HUB_NAME[kind] + ' turned the plugin down. Connect it again' };
  }
  if (status >= 400) return { code: 'refused', text: HUB_NAME[kind] + ' refused (HTTP ' + status + ')' };
  return trouble(status);
}

/** A hub may tell the old state for a moment after switching. */
function settled(plug, on) {
  if (plug.asked && (plug.asked.on === on || Date.now() >= plug.asked.until)) plug.asked = null;
  var out = {};
  out[plug.outlets[0].ch] = plug.asked ? plug.asked.on : on;
  return out;
}

/** Why a hub can't be asked anything, or null. Asking with a refused token would only fill its log with failed sign-ins. */
function hubClosed(plug) {
  if (!plug.driver.hub) return null;
  if (!secret.hubs[plug.id]) return { code: 'connect', text: 'Connect it under Plugs' };
  return refused[plug.id] ? { code: 'connect', text: HUB_NAME[plug.cfg.kind] + ' turned the plugin down. Connect it again' } : null;
}

function connect(req) {
  var kind = String(req.kind || '');
  if (link.busy || !DRIVERS.hasOwnProperty(kind) || !DRIVERS[kind].hub) return;
  var mine = link = { kind: kind, busy: true, error: null };
  DRIVERS[kind].connect(req, function (error, id, hub) {
    mine.busy = false;
    mine.error = error || null;
    if (error) return;
    secret.hubs[id] = hub;
    delete refused[id];
    if (!saveSecret()) mine.error = 'Connected, but ncSender couldn’t keep it';
    plugs.forEach(function (p) { if (p.id === id) { p.nextPoll = 0; p.verified = false; } });
    listHub(id);
  });
}

function forget(id) {
  delete secret.hubs[id];
  delete hubLists[id];
  delete refused[id];
  scan.found = scan.found.filter(function (d) { return d.id !== id; });
  saveSecret();
  plugs.forEach(function (p) { if (p.id === id) { p.nextPoll = 0; p.verified = false; } });
}

/** What a hub has to offer. Home Assistant's answer can be large, so not while a job runs. */
function listHub(id) {
  var hub = secret.hubs[id];
  if (!hub || refused[id] || machine.job === 'running') return;
  DRIVERS[hub.kind].list(id, function (error, name, items) {
    if (error) return;
    items.sort(function (a, b) { return String(a[1]).toLowerCase() < String(b[1]).toLowerCase() ? -1 : 1; });
    hubLists[id] = { rev: Date.now(), items: items.slice(0, 1000).map(function (i) {
      return { ch: DRIVERS[hub.kind].hub.number(i[0]), ref: i[0], name: String(i[1]).slice(0, 40), model: String(i[2]).slice(0, 110) };
    }) };
    var old = scan.found.filter(function (d) { return d.id === id; })[0];
    found(hubDevice(hub.kind, id, hub.base.replace(/^https?:\/\//, '').replace(/:(80|8123)$/, ''), name || (old && old.name) || 'Hue bridge', old ? old.model : ''));
  });
}

function readPlug(plug, then) {
  if (plug.busy) return;
  var closed = hubClosed(plug);
  if (closed) {
    plug.verified = plug.reachable = false;
    plug.error = closed;
    plug.nextPoll = Date.now() + POLL_LOST_MS;
    if (then) then(closed);
    return;
  }
  plug.busy = true;
  var started = Date.now();
  plug.driver.read(plug, function (error, id, on) {
    plug.busy = false;
    var now = Date.now();
    if (!error && id !== plug.id) error = { code: 'wrong', text: 'Another plug answers at this address. Find your plugs again' };
    plug.verified = !error;
    plug.reachable = plug.blind ? null : !error;
    plug.error = error;
    plug.nextPoll = now + (error ? POLL_LOST_MS : pollEvery(now));
    if (!error) {
      plug.ms = now - started;
      plug.outlets.forEach(function (o) {
        if (on.hasOwnProperty(o.ch) && o.want === null) changed(o, on[o.ch], o.on === null ? '' : 'Outside ncSender');
      });
    }
    if (then) then(error);
    pump(plug);
  });
}

/**
 * A hub gets one question at a time. When it is the hub itself that fails, that is the answer
 * for all its outlets: a token it turns down is not tried once per outlet, which could get this
 * computer banned.
 */
function pollHub(id) {
  if (hubBusy[id]) return;
  var now = Date.now();
  var mine = plugs.filter(function (p) { return p.id === id && p.used; });
  var due = mine.filter(function (p) { return !p.busy && now >= p.nextPoll; })[0];
  if (!due) return;
  hubBusy[id] = true;
  readPlug(due, function (error) {
    hubBusy[id] = false;
    if (error && error.code !== 'gone') mine.forEach(function (p) {
      if (p === due || p.busy) return;
      p.verified = p.reachable = false;
      p.error = error;
      p.nextPoll = due.nextPoll;
    });
    pollHub(id);
  });
}

function pollEvery(now) { return now - lastAsked < WINDOW_OPEN_MS ? POLL_OPEN_MS : POLL_IDLE_MS; }

/** The outlet is now on or off; by says who did it. */
function changed(o, on, by) {
  o.error = null;
  if (o.on !== on) {
    o.on = on;
    if (by) {
      o.by = by;
      o.changedAt = Date.now();
      note(o, on, by);
    }
  }
  show(o);
}

function note(o, on, text, bad) {
  journal.unshift({ at: Date.now(), id: o.id, on: on, text: text, bad: !!bad });
  if (journal.length > MAX_JOURNAL) journal.pop();
}

/* ---------- switching ---------- */

/** Switch now. The last request wins: one still under way is followed by the newer one. */
function set(o, on, why) {
  o.offAt = null;
  o.offLine = null;
  o.want = on;
  o.why = why;
  o.tries = 0;
  o.retryAt = 0;
  pump(o.plug);
}

/**
 * Switch as a rule asks. On is at once. Off waits twice: for the machine to get
 * there (a program's lines are sent while up to a hundred earlier moves are still
 * being made, so an M5 goes by here well before the cut is over), then for the
 * run-on time. line: the program line that asked; 0: wait for the machine to be
 * still; null: don't wait for it.
 */
function automatic(o, on, why, line) {
  if (on) return set(o, true, why);
  if (o.on === false && o.want === null) return;
  if (o.offAt !== null || o.offLine !== null) return;
  o.offWhy = why;
  if (line === null) offAfterDelay(o);
  else o.offLine = line;
}

function offAfterDelay(o) {
  o.offLine = null;
  if (!o.cfg.delay) return set(o, false, o.offWhy);
  o.offAt = Date.now() + o.cfg.delay * 1000;
}

/** Has the machine carried out the program up to this line? */
function reached(line, now) {
  if (machine.restSince && now - machine.restSince >= REST_MS) return true;
  return line > 0 && machine.job === 'running' && !held() && machine.line >= line;
}

function held() { return /^(hold|door)/i.test(machine.status); }

function look(now) {
  var state = host('getServerState') ? pluginContext.getServerState() : null;
  machine.job = (state && state.jobStatus) || '';
  machine.status = String((state && state.machineStatus) || '');
  machine.line = Number(state && state.line) || 0;
  var moving = /^(run|jog|home|tool|check)/i.test(machine.status) || held();
  machine.restSince = moving ? 0 : machine.restSince || now;
}

function pump(plug) {
  if (plug.busy) return;
  var now = Date.now();
  for (var i = 0; i < plug.outlets.length; i++) {
    var o = plug.outlets[i];
    if (o.want !== null && o.retryAt <= now) return send(plug, o);
  }
}

function send(plug, o) {
  // The address may have gone to another device since: look who answers before switching anything.
  if (!plug.verified) return readPlug(plug, function (error) { if (error) failed(o, error); });
  var on = o.want;
  plug.busy = true;
  plug.driver.set(plug, o.ch, on, function (error) {
    plug.busy = false;
    if (error) {
      plug.verified = false;
      failed(o, error);
    } else {
      if (o.want === on) o.want = null;
      changed(o, on, o.why);
    }
    pump(plug);
  });
}

function failed(o, error) {
  if (o.want === null) return;
  o.tries++;
  if (o.tries < MAX_TRIES) {
    o.retryAt = Date.now() + RETRY_MS;
    return;
  }
  var on = o.want;
  o.want = null;
  o.error = error.text;
  note(o, on, error.text, true);
  show(o, true);
  if (host('showNotice')) {
    pluginContext.showNotice(o.cfg.name + ' was not switched ' + (on ? 'on' : 'off'), error.text + '.',
      { Plug: o.plug.cfg.name, Address: o.plug.ip || (o.plug.cfg.kind === 'ha' ? o.cfg.ref : 'Hue ' + o.cfg.ref), 'Asked by': o.why });
  }
}

/* ---------- ncSender's main screen (2.0.246 and newer) ---------- */

function show(o, again) {
  var api = host('outputs');
  if (!api || !o.cfg.use || o.on === null || (!again && o.shown === o.on)) return;
  o.shown = o.on;
  api.setState(o.id, o.on);
}

// Registering again keeps the state and sends the list to every screen, which puts
// right a switch that was tapped while ncSender held its line back.
function announce(now) {
  var api = host('outputs');
  if (!api || !host('http')) return;
  lastAnnounced = now;
  outlets.forEach(function (o) {
    api.register({ id: o.id, name: o.cfg.name, onSet: function (on) { set(o, !!on, 'Main screen'); return true; } });
  });
}

/* ---------- time ---------- */

function tick() {
  var now = Date.now();
  look(now);
  followJob();
  outlets.forEach(function (o) {
    if (o.offLine !== null && reached(o.offLine, now)) offAfterDelay(o);
    if (o.offAt !== null && now >= o.offAt) set(o, false, o.offWhy);
  });
  plugs.forEach(function (p) {
    pump(p);
    if (p.driver.hub) pollHub(p.id);
    else if (p.used && !p.blind && !p.busy && now >= p.nextPoll) readPlug(p);
  });
  if (now - lastAnnounced >= ANNOUNCE_MS) announce(now);
  keepPending();
}

/** Outlets still running on, so a Save (which reloads this script) or a restart doesn't leave one on. */
function keepPending() {
  var pending = {};
  outlets.forEach(function (o) { if (o.offAt !== null || o.offLine !== null) pending[o.id] = o.offAt || WAITING; });
  var text = JSON.stringify(pending);
  if (text === pendingSaved) return;
  secret.pending = pending;
  saveSecret();
}

/** Just before a Save: what a fresh start of this script would otherwise forget. */
function keep(now) {
  keepPending();
  var last = {};
  outlets.forEach(function (o) { last[o.id] = { on: o.on, by: o.by, at: o.changedAt }; });
  secret.recall = { at: now, journal: journal, last: last };
  saveSecret();
  delete secret.recall;
}

function followJob() {
  var job = machine.job;
  var before = lastJob;
  lastJob = job;
  if (before === 'running' && job === 'paused') jobRule('pause', 'Job paused', null);
  else if (before === 'paused' && job === 'running') jobRule('resume', 'Job resumed', null);
}

function jobRule(rule, why, line) {
  outlets.forEach(function (o) {
    if (o.cfg.auto && o.cfg[rule]) automatic(o, o.cfg[rule] === 'on', why, line);
  });
}

function onAfterJobEnd() {
  try { machine.restSince = 0; jobRule('end', 'Job ended', 0); } catch (e) {}
}

function onBeforeCommand(commands, context) {
  // A problem here must never hold a line back from the machine.
  try {
    // Typed by hand or in a macro there is no program line to wait for, only the machine.
    var number = (context && context.jobRunning && Number(context.lineNumber)) || 0;
    var hit = false;
    for (var i = 0; i < commands.length; i++) {
      var line = words(commands[i] && commands[i].command);
      if (!line.length) continue;
      for (var j = 0; j < outlets.length; j++) {
        var o = outlets[j];
        if (!o.cfg.auto) continue;
        var on = latest(o.onWords, line);
        var off = latest(o.offWords, line);
        if (on.at >= 0 && on.at >= off.at) automatic(o, true, on.text, null);
        else if (off.at >= 0) {
          if (!hit) machine.restSince = 0;   // still before this line: wait to see it still again after
          hit = true;
          automatic(o, false, off.text, number);
        }
      }
    }
  } catch (e) {}
  return commands;
}

/* ---------- Meross's cloud: sign-in only ---------- */

function cloud(base, path, params, token, callback) {
  var http = host('http');
  var nonce = randomHex(16).toUpperCase();
  var ts = Date.now();
  var p = base64(JSON.stringify(params));
  var headers = { 'Content-Type': 'application/json', 'User-Agent': 'okhttp/3.6.0', vender: 'Meross', AppVersion: '1.3.0', AppLanguage: 'EN' };
  if (token) headers.Authorization = 'Basic ' + token;
  var sent = http && http.request({
    url: base + path, method: 'POST', headers: headers, timeoutMs: CLOUD_TIMEOUT_MS,
    body: JSON.stringify({ params: p, sign: md5(CLOUD_SECRET + ts + nonce + p), timestamp: ts, nonce: nonce })
  }, function (r) {
    var answer = null;
    try { answer = JSON.parse(r.body); } catch (e) {}
    callback(answer, r);
  });
  if (!sent) callback(null, { error: 'ncSender can’t send web requests for this plugin' });
}

function loginError(answer, r) {
  if (!answer) return 'Can’t reach Meross (' + (r.error || 'HTTP ' + r.status) + ')';
  var code = Number(answer.apiStatus);
  if (code === 1301 || /limit|frequent/i.test(answer.info || '')) return 'Too many sign-ins. Meross blocks new ones for a few hours: wait before trying again';
  if (code >= 1000 && code <= 1008 && code !== 1003) return 'Meross doesn’t recognise this email and password';
  if (code === 1032 || code === 1033) return 'This account uses two-step sign-in, which the plugin can’t do. Turn it off in the Meross app, sign in here, then turn it back on';
  return 'Meross refused the sign-in (code ' + (answer.apiStatus === undefined ? '?' : answer.apiStatus) + ')';
}

function merossHost(text) {
  var m = /^(?:https:\/\/)?([a-z0-9-]+\.meross\.com)\/?$/i.exec(String(text || ''));
  return m ? 'https://' + m[1].toLowerCase() : '';
}

function signIn(email, password, base, hops) {
  login = { busy: true, error: null };
  cloud(base, '/v1/Auth/signIn', { email: email, password: password }, '', function (answer, r) {
    var data = (answer && answer.data) || {};
    var other = merossHost(data.domain);
    if (answer && Number(answer.apiStatus) === 1030 && other && other !== base && hops < 2) return signIn(email, password, other, hops + 1);
    if (!answer || Number(answer.apiStatus) !== 0 || !data.key) {
      login = { busy: false, error: loginError(answer, r) };
      return;
    }
    var home = other || base;
    var token = data.token;
    secret.key = data.key;
    secret.account = mask(email);
    var kept = saveSecret();
    // The plugs don't know the names given to them in the Meross app; the account does.
    cloud(home, '/v1/Device/devList', {}, token, function (list) {
      cloud(home, '/v1/Profile/logout', {}, token, function () {});
      (list && Array.isArray(list.data) ? list.data : []).forEach(function (d) {
        var uuid = String((d && d.uuid) || '').toLowerCase();
        if (!ID_RE.test(uuid)) return;
        secret.names[uuid] = { name: String(d.devName || '').slice(0, 60), type: String(d.deviceType || '').slice(0, 20),
          outlets: (Array.isArray(d.channels) ? d.channels : []).map(function (c) { return String((c && c.devName) || '').slice(0, 40); }) };
      });
      kept = saveSecret() && kept;
      login = { busy: false, error: kept ? null : 'Signed in, but ncSender couldn’t keep the key' };
      plugs.forEach(function (p) { if (p.cfg.kind === 'meross') { p.nextPoll = 0; p.verified = false; } });
      scan.found.forEach(function (d) {
        if (d.kind === 'meross') DRIVERS.meross.find(d.ip, LOCAL_TIMEOUT_MS, function (again) { if (again) found(again); });
      });
    });
  });
}

/* ---------- finding plugs ---------- */

/**
 * Who is at this address? callback(device or null, whether anybody answered)
 * Meross goes first: its plugs answer nothing else, so for them the other questions look like
 * nobody is home. In a search, silence to the first question ends it; a closed door means a
 * device without a web page, which WeMo and Home Assistant are.
 */
function whoIs(ip, timeoutMs, searching, callback) {
  var heard = false;
  var chain = function (order, then) {
    var silent = 0;
    var next = function (i) {
      // Whoever has a web page answers one of the first two with something.
      if (i === order.length || (silent === 2 && !heard)) return then(null);
      DRIVERS[order[i]].find(ip, timeoutMs, function (device, answered, closed) {
        heard = heard || answered;
        if (!answered) silent++;
        if (device) return then(device);
        if (searching && i === 0 && !heard && order[0] === 'meross') return then(null, closed);
        next(i + 1);
      });
    };
    next(0);
  };
  var web80 = ['meross', 'shelly', 'tasmota', 'homewizard', 'hue'];
  chain(web80, function (device, closed) {
    if (device || (searching && !heard && !closed)) return callback(device, heard || !!device);
    chain(['wemo', 'ha'], function (device) { callback(device, heard || !!device); });
  });
}

function found(d) {
  if (!d.id) return;
  scan.found = scan.found.filter(function (x) { return x.id !== d.id; });
  if (!d.problem || d.problem.code !== 'none') scan.found.push(d);
}

function startScan(text) {
  if (scan.running) return;
  var m = /^\s*(\d{1,3}\.\d{1,3}\.\d{1,3})(\.\d{0,3})?\s*$/.exec(String(text || ''));
  var first = m ? privateIp(m[1] + '.1') : '';
  if (!first) {
    scan.error = 'Enter the start of your network’s addresses, for example 192.168.1';
    return;
  }
  scan = { running: true, prefix: first.replace(/\.1$/, ''), done: 0, found: scan.found, error: null, count: 0 };
  var next = 1;
  var one = function () {
    if (next > 254) return;
    whoIs(scan.prefix + '.' + next++, 1500, true, function (d) {
      if (d && d.id) { found(d); if (!d.problem || d.problem.code !== 'none') scan.count++; }
      scan.done++;
      if (scan.done >= 254) scan.running = false;
      else one();
    });
  };
  for (var i = 0; i < SCAN_BATCH; i++) one();
}

function startProbe(text) {
  var ip = privateIp(text);
  probe = { ip: ip || String(text || ''), busy: !!ip, result: ip ? null : { ok: false, text: 'Enter a home-network address, for example 192.168.1.50' } };
  if (!ip) return;
  var mine = probe;
  whoIs(ip, LOCAL_TIMEOUT_MS, false, function (d, heard) {
    mine.busy = false;
    if (!d) mine.result = { ok: false, text: heard ? 'Something answers there, but not a plug Smart Outlets knows' : 'No answer from ' + ip };
    else if (d.problem && d.problem.code !== 'key' && d.problem.code !== 'connect') mine.result = { ok: false, text: d.name + ': ' + d.problem.text };
    else mine.result = { ok: true, text: 'Found ' + d.name };
    if (d) found(d);
  });
}

/* ---------- the window ---------- */

function status(now) {
  return {
    v: 1,
    now: now,
    rev: cfg.rev,
    http: !!host('http'),
    signedIn: !!secret.key,
    account: secret.account,
    login: login,
    link: link,
    hubs: Object.keys(secret.hubs).map(function (id) { return { id: id, kind: secret.hubs[id].kind, address: secret.hubs[id].base.replace(/^http:\/\//, '').replace(/:80$/, ''), refused: !!refused[id] }; }),
    scan: scan,
    probe: probe,
    job: lastJob,
    journal: journal,
    plugs: plugs.map(function (p) {
      return {
        id: p.id, kind: p.cfg.kind, ip: p.ip, reachable: p.reachable, blind: p.blind, ms: p.ms,
        error: p.error ? p.error.text : null, code: p.error ? p.error.code : null,
        outlets: p.outlets.map(function (o) {
          return {
            id: o.id, ch: o.ch, on: o.on, want: o.want, error: o.error, by: o.by,
            agoMs: o.changedAt ? now - o.changedAt : null, offInMs: o.offAt !== null ? Math.max(0, o.offAt - now) : null, offWaits: o.offLine !== null,
            command: host('outputs') && o.cfg.use ? pluginContext.outputs.command(o.id, true) : null
          };
        })
      };
    }),
    outputs: !!host('outputs')
  };
}

function onRequest(req) {
  req = req || {};
  var now = Date.now();
  var first = now - lastAsked >= WINDOW_OPEN_MS;
  lastAsked = now;
  switch (req.action) {
    case 'config': return { cfg: cfg };
    case 'login':
      if (!login.busy && req.email && req.password) signIn(String(req.email).trim(), String(req.password), CLOUD_HOST, 0);
      break;
    case 'switch':
      outlets.forEach(function (o) { if (o.id === req.id) set(o, !!req.on, 'By hand'); });
      break;
    case 'connect': connect(req); break;
    case 'forget': forget(String(req.id || '')); break;
    case 'hubs': Object.keys(secret.hubs).forEach(listHub); break;
    case 'list': return { id: req.id, items: (hubLists[req.id] || { items: [] }).items };
    case 'scan': startScan(req.network); break;
    case 'probe': startProbe(req.ip); break;
    case 'announce': announce(now); break;
    case 'keep': keep(now); break;
  }
  if (first) plugs.forEach(function (p) { p.nextPoll = Math.min(p.nextPoll, now); });
  return status(now);
}

export { buildInitialConfig, onBeforeCommand, onAfterJobEnd, onRequest };
