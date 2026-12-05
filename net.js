// Shared online layer for the main page and Street War.
// Inside claude.ai it uses the artifact `room` capability; everywhere else it uses
// public peer-to-peer rooms (WebRTC with Nostr signaling through Trystero).
// Both expose the same small API: peers(), presence(patch), onPeers(fn), join(name), leave().

const APP_ID = (typeof window !== 'undefined' && window.NET_APP_ID) || 'tuktuk-rally-eg-v1'; // Street War's own app uses its own lobby

// Relay brokers (MQTT over secure WebSocket). WebRTC alone fails on many mobile
// networks (carrier NAT), so every presence also goes through a relay; direct links
// are still used when they work (faster, and needed for voice).
const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
const MQTT_URL = (typeof window !== 'undefined' && window.NET_MQTT_URL) || 'https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.esm.js';
const TOPIC = 'ag-games-eg7/' + APP_ID.replace(/[^\w-]/g, '_') + '/';

async function relayClient(self) {
  let M;
  try { M = await import(MQTT_URL); } catch (e) { return null; }
  const connect = (M && M.connect) || (M && M.default && M.default.connect);
  if (!connect) return null;
  const servers = (typeof window !== 'undefined' && window.NET_RELAYS) || RELAYS;
  const handlers = new Map(); // room -> fn(peerId, payload|null)
  let cli = null, idx = 0;
  const open = () => {
    const url = servers[idx % servers.length];
    const c = connect(url, { clientId: 'ag' + self.slice(0, 18) + Math.random().toString(36).slice(2, 6), clean: true, keepalive: 30, reconnectPeriod: 3000, connectTimeout: 8000, protocolVersion: 4,
      will: { topic: TOPIC + 'lobby/' + self, payload: '', retain: true, qos: 0 } });
    let ok = false;
    c.on('connect', () => {
      ok = true;
      handlers.forEach((_, room) => c.subscribe(TOPIC + room + '/+'));
      handlers.forEach((h) => { try { h.resend(); } catch (e) {} });
    });
    c.on('message', (topic, buf) => {
      const rest = topic.slice(TOPIC.length); const i = rest.lastIndexOf('/');
      const room = rest.slice(0, i), id = rest.slice(i + 1);
      if (id === self) return;
      const h = handlers.get(room); if (!h) return;
      if (h.raw) { h.msg(id, buf); return; }
      let d = null; const txt = buf && buf.length ? (typeof buf === 'string' ? buf : new TextDecoder().decode(buf)) : '';
      if (txt) { try { d = JSON.parse(txt); } catch (e) { return; } }
      h.msg(id, d);
    });
    // a broker that never connects: move on to the next one
    setTimeout(() => { if (!ok && cli === c) { try { c.end(true); } catch (e) {} idx++; cli = open(); } }, 10000);
    return c;
  };
  cli = open();
  return {
    add(room, h) { handlers.set(room, h); if (cli && cli.connected) cli.subscribe(TOPIC + room + '/+'); },
    remove(room) { const h = handlers.get(room); handlers.delete(room); if (cli && cli.connected) { if (!h || !h.raw) cli.publish(TOPIC + room + '/' + self, '', { retain: true }); cli.unsubscribe(TOPIC + room + '/+'); } },
    raw(room, bytes) { if (cli && cli.connected) { try { cli.publish(TOPIC + room + '/' + self, bytes, { retain: false }); return true; } catch (e) {} } return false; },
    pub(room, obj) { if (cli && cli.connected) { try { cli.publish(TOPIC + room + '/' + self, JSON.stringify(obj), { retain: true }); return true; } catch (e) {} } return false; },
    ready: () => !!(cli && cli.connected),
  };
}

const VRATE = 8000;
let ACTX = null;
function audioCtx() {
  if (typeof window === 'undefined') return null;
  if (!ACTX) {
    const C = window.AudioContext || window.webkitAudioContext; if (!C) return null;
    ACTX = new C();
    const wake = () => { if (ACTX.state === 'suspended') ACTX.resume().catch(() => {}); };
    window.addEventListener('pointerdown', wake, { capture: true }); window.addEventListener('keydown', wake, { capture: true });
  }
  if (ACTX.state === 'suspended') ACTX.resume().catch(() => {});
  return ACTX;
}
function ulawEnc(x) {
  let s = Math.max(-1, Math.min(1, x)) * 32635 | 0; const sign = s < 0 ? 0x80 : 0; if (s < 0) s = -s; s += 0x84;
  let exp = 7; for (let m = 0x4000; (s & m) === 0 && exp > 0; exp--, m >>= 1);
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
}
function ulawDec(u) {
  u = ~u & 0xff; const exp = (u >> 4) & 7; let s = ((((u & 0x0f) << 3) + 0x84) << exp) - 0x84;
  return (u & 0x80 ? -s : s) / 32768;
}

async function p2pLobby() {
  let T = null;
  try { T = await import('https://cdn.jsdelivr.net/npm/trystero@0.26.0/+esm'); } catch (e) { T = null; }
  if (T && !T.joinRoom) T = null;
  const self = (T && T.selfId) || (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 20);
  const relay = await relayClient(self).catch(() => null);
  if (!T && !relay) return null;
  const STALE = 70000; // relay entries not refreshed for this long are gone
  const mk = (name) => {
    const r = T ? T.joinRoom({ appId: APP_ID }, name) : null;
    let mine = {}, seq = 0;
    const others = new Map(); // id -> {presence, updatedAt, s, direct, seen}
    const subs = new Set();
    let snap = null;
    const act = r ? r.makeAction('pres') : null;
    const notify = () => { snap = null; subs.forEach((fn) => { try { fn({ peers: peers() }); } catch (e) {} }); };
    const got = (id, d, s, direct) => {
      const o = others.get(id);
      if (o && typeof s === 'number' && typeof o.s === 'number' && s < o.s) { if (direct) o.direct = true; o.seen = Date.now(); return; }
      others.set(id, { presence: Object.freeze({ ...d }), updatedAt: Date.now(), s, direct: direct || (o && o.direct), seen: Date.now() });
      notify();
    };
    if (act) {
      act.onMessage = (d, c) => {
        if (d && typeof d === 'object' && !Array.isArray(d) && c && c.peerId) {
          const s = d.__s; const p = { ...d }; delete p.__s; got(c.peerId, p, s, true);
        }
      };
      r.onPeerJoin = (id) => {
        const o = others.get(id);
        if (!o) others.set(id, { presence: Object.freeze({}), updatedAt: Date.now(), direct: true, seen: Date.now() }); else o.direct = true;
        act.send({ ...mine, __s: seq }, { target: id }).catch(() => {});
        notify();
      };
      r.onPeerLeave = (id) => {
        directStream.delete(id); vOut.delete(id);
        const o = others.get(id);
        if (o) { o.direct = false; if (!relay || !relay.ready() || Date.now() - o.seen > STALE) others.delete(id); }
        notify(); streamSubs.forEach((fn) => { try { fn(null, id); } catch (e) {} });
      };
    }
    // relay: retained message per player per room; an empty one means they left
    let lastPub = 0, pubTimer = null;
    const pubNow = () => { pubTimer = null; lastPub = Date.now(); if (relay) relay.pub(name, { s: seq, t: Date.now(), p: mine }); };
    const needRelay = () => { for (const o of others.values()) if (!o.direct) return true; return !others.size; };
    const schedule = () => {
      if (!relay) return;
      const gap = needRelay() ? 150 : 2500;
      const wait = Math.max(0, lastPub + gap - Date.now());
      if (!wait) { if (pubTimer) { clearTimeout(pubTimer); } pubNow(); } else if (!pubTimer) pubTimer = setTimeout(pubNow, wait);
    };
    if (relay) relay.add(name, {
      msg(id, d) {
        if (!d || typeof d !== 'object' || !d.p || typeof d.p !== 'object') {
          const o = others.get(id); if (o && !o.direct) { others.delete(id); notify(); }
          return;
        }
        if (d.t && Date.now() - d.t > STALE * 3) return; // old leftover (clock skew tolerated)
        got(id, d.p, d.s, false);
      },
      resend: () => pubNow(),
    });
    const beat = setInterval(() => {
      if (relay) pubNow();
      const now = Date.now(); let ch = false;
      others.forEach((o, id) => { if (!o.direct && now - o.seen > STALE) { others.delete(id); ch = true; } });
      if (ch) notify();
    }, 25000);
    const bye = () => { try { relay && relay.remove(name); } catch (e) {} };
    if (typeof window !== 'undefined') window.addEventListener('pagehide', bye);
    // voice: audio streams sent only to the peers we pick. A direct link is used when it
    // works; otherwise the voice goes through the relay as small 8 kHz chunks.
    const streamSubs = new Set();
    const directStream = new Set();
    const emitStream = (stream, id) => streamSubs.forEach((fn) => { try { fn(stream, id); } catch (e) {} });
    if (r) r.onPeerStream = (stream, id) => { directStream.add(id); const v = vOut.get(id); if (v) { vOut.delete(id); } emitStream(stream, id); };
    const RA = name + '~a';
    const senders = new Map(); // MediaStream -> {src, proc, targets, buf, n}
    const vOut = new Map(); // peer -> {dest, next}
    const relayVoice = (id, buf) => {
      if (directStream.has(id) || !buf || buf.length < 4) return;
      const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      const z = b.indexOf(0); if (z < 0) return;
      const to = new TextDecoder().decode(b.subarray(0, z)).split(',');
      if (!to.includes(self)) return;
      const c = audioCtx(); if (!c) return;
      let v = vOut.get(id);
      if (!v) { v = { dest: c.createMediaStreamDestination(), next: 0 }; vOut.set(id, v); emitStream(v.dest.stream, id); }
      const pcm = b.subarray(z + 1); const ab = c.createBuffer(1, pcm.length, VRATE); const ch = ab.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = ulawDec(pcm[i]);
      const src = c.createBufferSource(); src.buffer = ab; src.connect(v.dest);
      const now = c.currentTime; if (v.next < now + 0.05 || v.next > now + 1.2) v.next = now + 0.25;
      src.start(v.next); v.next += ab.duration;
    };
    if (relay) relay.add(RA, { raw: true, msg: relayVoice, resend() {} });
    const sendStart = (stream) => {
      const c = audioCtx(); if (!c) return null;
      const src = c.createMediaStreamSource(stream); const proc = c.createScriptProcessor(2048, 1, 1);
      const S = { src, proc, targets: new Set(), out: new Uint8Array(VRATE * 0.2), n: 0, pos: 0, loud: 0 };
      proc.onaudioprocess = (e) => {
        const inp = e.inputBuffer.getChannelData(0); const step = c.sampleRate / VRATE;
        while (S.pos < inp.length) {
          const a = Math.floor(S.pos), bnd = Math.min(inp.length, Math.floor(S.pos + step)); let sum = 0, k = 0;
          for (let i = a; i < Math.max(a + 1, bnd); i++) { sum += inp[i]; k++; }
          const x = sum / k; if (Math.abs(x) > S.loud) S.loud = Math.abs(x);
          S.out[S.n++] = ulawEnc(x); S.pos += step;
          if (S.n === S.out.length) {
            const to = [...S.targets].filter((id) => { const o = others.get(id); return !o || !o.direct; });
            if (to.length && S.loud > 0.004 && relay) {
              const head = new TextEncoder().encode(to.join(',')); const pk = new Uint8Array(head.length + 1 + S.n);
              pk.set(head); pk[head.length] = 0; pk.set(S.out, head.length + 1); relay.raw(RA, pk);
            }
            S.n = 0; S.loud = 0;
          }
        }
        S.pos -= inp.length;
      };
      src.connect(proc); proc.connect(c.destination);
      return S;
    };
    const settle = (x) => { try { (Array.isArray(x) ? Promise.allSettled(x) : Promise.resolve(x)).catch(() => {}); } catch (e) {} };
    function peers() {
      if (!snap) {
        snap = [
          { peer: self, sameTab: true, isMe: true, kind: 'viewer', presence: mine, updatedAt: Date.now() },
          ...[...others].map(([id, o]) => ({ peer: id, sameTab: false, isMe: false, kind: 'viewer', presence: o.presence, updatedAt: o.updatedAt })),
        ];
      }
      return snap;
    }
    return {
      name, peers, connected: () => true,
      presence: async (p) => {
        mine = { ...mine };
        if (p && p.pl && typeof p.pl === 'object' && !p.pl.av) p = { ...p, pl: { ...p.pl, av: myAvatar() } };
        for (const k in p) { if (p[k] === null) delete mine[k]; else mine[k] = p[k]; }
        snap = null; seq++;
        schedule();
        if (act) { try { await act.send({ ...mine, __s: seq }); } catch (e) {} }
      },
      onPeers: (fn) => { subs.add(fn); setTimeout(() => fn({ peers: peers() }), 0); return () => subs.delete(fn); },
      leave: async () => {
        subs.clear(); streamSubs.clear(); clearInterval(beat); if (pubTimer) clearTimeout(pubTimer);
        bye(); if (typeof window !== 'undefined') window.removeEventListener('pagehide', bye);
        try { relay && relay.remove(RA); } catch (e) {}
        senders.forEach((S) => { try { S.src.disconnect(); S.proc.disconnect(); } catch (e) {} }); senders.clear(); vOut.clear();
        if (r) { try { await r.leave(); } catch (e) {} }
      },
      streamTo: (stream, ids) => {
        if (r) try { settle(r.addStream(stream, { target: ids })); } catch (e) {}
        if (relay) { let S = senders.get(stream); if (!S) { S = sendStart(stream); if (S) senders.set(stream, S); } if (S) ids.forEach((id) => S.targets.add(id)); }
      },
      unstreamTo: (stream, ids) => {
        if (r) try { settle(r.removeStream(stream, { target: ids })); } catch (e) {}
        const S = senders.get(stream);
        if (S) { ids.forEach((id) => S.targets.delete(id)); if (!S.targets.size) { try { S.src.disconnect(); S.proc.disconnect(); } catch (e) {} senders.delete(stream); } }
      },
      onStream: (fn) => { streamSubs.add(fn); return () => streamSubs.delete(fn); },
    };
  };
  const lobby = mk('lobby');
  return Object.assign({}, lobby, { join: async (n) => mk(n), mode: 'p2p' });
}

let lobbyPromise = null;
// Resolves to the lobby room, or null when there is no way online.
export function getLobby() {
  if (!lobbyPromise) {
    lobbyPromise = (async () => {
      let room = null;
      try { room = window.claude && window.claude.use ? await window.claude.use('room') : null; } catch (e) { room = null; }
      if (room) return { mode: 'claude', join: (n) => room.join(n), peers: () => room.peers(), presence: (p) => room.presence(p), onPeers: (f, e) => room.onPeers(f, e) };
      return p2pLobby();
    })();
  }
  return lobbyPromise;
}

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const AD = (s) => String(s).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
export const COLORS = [['#d62828', 'أحمر'], ['#f4b400', 'أصفر'], ['#1f9d55', 'أخضر'], ['#1e6bd6', 'أزرق'], ['#f26b1d', 'برتقالي'], ['#7b3fb3', 'بنفسجي']];
export function myProfile() {
  let n = '', c = 0;
  try { n = localStorage.getItem('tuk-name') || ''; c = +localStorage.getItem('tuk-color') || 0; } catch (e) {}
  if (!n) n = 'لاعب ' + AD(Math.floor(Math.random() * 90 + 10));
  return { n: n.slice(0, 14), c: Math.max(0, Math.min(COLORS.length - 1, c)) };
}
export function saveProfile(n, c) {
  try { if (n != null) localStorage.setItem('tuk-name', String(n).trim().slice(0, 14)); if (c != null) localStorage.setItem('tuk-color', c); } catch (e) {}
}
export const GAME_NAMES = { hub: 'في القايمة', tuk: 'في سباق التوكتوك', war: 'في SWE War', ludo: 'في لودو', color: 'بيلوّن', bil: 'في البلياردو', gems: 'في كنوز السواح', quiz: 'في جاوب واكسب', snk: 'في السلم والتعبان' };
// where an invitation to each game opens
const INVITE_URL = { bil: 'billiards.html?room=', snk: 'snakes.html?room=', ludo: 'ludo.html?room=', tuk: 'tuktuk.html?race=' };
const INVITE_NAME = { bil: 'بلياردو', snk: 'السلم والتعبان', ludo: 'لودو', tuk: 'سباق التوكتوك' };

// ---- shared look for every game: font, top bar, online list, settings sheet ----
export const AVATARS = ['😎','😀','🤠','🥷','🧔','👩','👨‍🦱','👱‍♀️','🧕','👳','👸','🤴','🦸','🦹','🧙','🧛','🐯','🦁','🐺','🦊','🐼','🐨','🐸','🐵','🐶','🐱','🦅','🦈','🐉','🦄','⚽','🏀','🎱','🔥','⭐','👑','💎','🚀','🏎️','🏍️','🎮','🎧'];
export function myAvatar() { try { const a = localStorage.getItem('pf-av'); if (AVATARS.includes(a)) return a; } catch (e) {} return AVATARS[0]; }
export function setAvatar(a) { if (AVATARS.includes(a)) try { localStorage.setItem('pf-av', a); } catch (e) {} }
const FONT_URL = 'https://fonts.googleapis.com/css2?family=Alexandria:wght@400;600;800;900&display=swap';
export function uiFont() {
  if (typeof document === 'undefined' || document.getElementById('gFont')) return;
  const l = document.createElement('link'); l.id = 'gFont'; l.rel = 'stylesheet'; l.href = FONT_URL; document.head.appendChild(l);
}

// web pages: use the whole screen after the first tap (the Android app is already full screen; iPhones can't)
(function fullScreenOnTap() {
  if (typeof window === 'undefined') return;
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios || !('ontouchstart' in window)) return;
  const go = () => {
    if (window.Capacitor || document.fullscreenElement || document.webkitFullscreenElement) return;
    const d = document.documentElement, fs = d.requestFullscreen || d.webkitRequestFullscreen;
    if (fs) try { const r = fs.call(d, { navigationUI: 'hide' }); if (r && r.catch) r.catch(() => {}); } catch (e) {}
  };
  window.addEventListener('pointerup', go, { capture: true });
})();

const UI_CSS = `
:root{--gbar:0px}
#gbar,#onDrop,#gset,#invCard{font-family:Alexandria,Cairo,system-ui,sans-serif;-webkit-tap-highlight-color:transparent}
#gbar{position:fixed;z-index:31;top:0;left:0;right:0;display:flex;align-items:center;gap:8px;padding:calc(8px + env(safe-area-inset-top,0px)) max(12px,env(safe-area-inset-right,0px)) 8px max(12px,env(safe-area-inset-left,0px));
 background:linear-gradient(180deg,rgba(18,6,10,.92),rgba(18,6,10,.72));backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border-bottom:1px solid rgba(255,255,255,.08);color:#fff6e6;direction:rtl;box-sizing:border-box}
#gbar[hidden],#onDrop[hidden],#gset[hidden]{display:none!important}
#gbar *{box-sizing:border-box}
#gbar::before{content:'';position:absolute;left:0;right:0;bottom:-1px;height:2px;background:linear-gradient(90deg,#e63946,#ffb703,#22c3b5,#1f9d55);opacity:.85}
#gbar.solo::before{display:none}
html.rot #gbar{padding-top:6px;padding-bottom:6px}
html.rot .gm{padding-top:calc(var(--gbar,0px) + 8px)!important;padding-bottom:8px!important}
#gbar .gb-back{width:38px;height:38px;flex:none;border-radius:12px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);color:#fff6e6;font-size:20px;line-height:1;display:grid;place-items:center;cursor:pointer;padding:0}
#gbar .gb-t{display:flex;align-items:center;gap:8px;flex:1;min-width:0}
#gbar .gb-t img{width:32px;height:32px;border-radius:9px;flex:none;box-shadow:0 0 0 1px rgba(255,255,255,.18)}
#gbar .gb-t b{font-size:clamp(14px,4.2vw,17px);font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:linear-gradient(90deg,#ffd166,#ffb703);-webkit-background-clip:text;background-clip:text;color:transparent}
#gbar .gb-p{display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 12px;border-radius:999px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);color:#fff6e6;font:800 13px Alexandria,Cairo,sans-serif;white-space:nowrap;cursor:pointer;flex:none}
#gbar .gb-p i{width:8px;height:8px;border-radius:50%;background:#2ecc71;box-shadow:0 0 0 3px rgba(46,204,113,.22),0 0 8px #2ecc71}
#gbar .gb-p.off i{background:#888;box-shadow:none}
#gbar .gb-s{background:#ffb703;color:#2a0f00;border-color:transparent;box-shadow:0 3px 0 #b77f00}
#gbar .gb-s svg{width:17px;height:17px}
#gbar .gb-p:active,#gbar .gb-back:active{transform:scale(.95)}
@media (max-width:460px){#gbar .gb-p small{display:none}#gbar .gb-o{padding:0 11px}}
@media (max-width:400px){#gbar .gb-t img{display:none}}
@media (max-width:370px){#gbar .gb-s span{display:none}#gbar .gb-s{width:38px;padding:0;justify-content:center}}
/* the list of who is online */
#onDrop{position:fixed;z-index:46;top:calc(var(--gbar,0px) + 6px);left:max(10px,env(safe-area-inset-left,0px));width:min(300px,calc(100vw - 20px));max-height:calc(100% - var(--gbar,0px) - 16px);display:flex;flex-direction:column;
 background:rgba(30,10,16,.97);border:1px solid rgba(255,183,3,.3);border-radius:18px;box-shadow:0 16px 40px rgba(0,0,0,.55);color:#fff6e6;direction:rtl;overflow:hidden}
#onDrop.solo{top:calc(56px + env(safe-area-inset-top,0px))}
#onDrop .dh{display:flex;align-items:center;gap:8px;padding:12px 14px 10px;border-bottom:1px solid rgba(255,255,255,.08)}
#onDrop .dh b{flex:1;font-size:15px;font-weight:900;color:#ffb703}
#onDrop .dh button{width:30px;height:30px;border-radius:50%;border:0;background:rgba(255,255,255,.1);color:#fff;font-size:13px;cursor:pointer}
#onDrop ul{list-style:none;margin:0;padding:8px;display:grid;gap:6px;overflow-y:auto;min-height:0}
#onDrop li{display:flex;align-items:center;gap:10px;padding:7px 8px;border-radius:12px;background:rgba(255,255,255,.05);min-width:0}
#onDrop li.me{background:rgba(255,183,3,.1)}
#onDrop .av{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;font-size:18px;background:rgba(255,255,255,.1);box-shadow:0 0 0 2px var(--mc,#ffb703);flex:none}
#onDrop .tx{flex:1;min-width:0}
#onDrop .tx b{display:block;font-size:14px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#onDrop .tx small{display:block;font-size:11px;color:rgba(255,246,230,.66);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#onDrop .st{display:inline-block;font-weight:800;margin-inline-end:4px}
#onDrop .st.f{color:#5be38a}#onDrop .st.b{color:#ff9f7a}
#onDrop li button{border:0;border-radius:999px;background:#ffb703;color:#2a0f00;font:800 12px Alexandria,Cairo,sans-serif;padding:0 12px;height:30px;flex:none;cursor:pointer}
#onDrop li button:disabled{opacity:.6}
#onDrop .empty{justify-content:center;color:rgba(255,246,230,.66);font-size:13px;background:none}
/* the settings sheet */
#gset{position:fixed;inset:0;z-index:47;display:flex;align-items:center;justify-content:center;padding:calc(12px + env(safe-area-inset-top,0px)) 12px calc(12px + env(safe-area-inset-bottom,0px));background:rgba(10,3,6,.7);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);direction:rtl;color:#fff6e6}
#gset .gs{width:min(460px,100%);max-height:100%;display:flex;flex-direction:column;background:#2a0d15;border:1px solid rgba(255,183,3,.3);border-radius:22px;box-shadow:0 20px 50px rgba(0,0,0,.55);overflow:hidden}
#gset .gh{display:flex;align-items:center;gap:8px;padding:14px 16px 10px;border-bottom:1px solid rgba(255,255,255,.08)}
#gset .gh b{flex:1;font-size:20px;font-weight:900;color:#ffb703}
#gset .gh button{width:36px;height:36px;border-radius:50%;border:0;background:rgba(255,255,255,.1);color:#fff;font-size:16px;cursor:pointer}
#gset .gbd{padding:12px 16px;overflow-y:auto;min-height:0;display:grid;gap:12px}
#gset .gf{padding:10px 16px 14px;border-top:1px solid rgba(255,255,255,.08)}
#gset .gf button{width:100%;height:46px;border:0;border-radius:14px;background:#ffb703;color:#2a0f00;font:900 16px Alexandria,Cairo,sans-serif;box-shadow:0 4px 0 #b77f00;cursor:pointer}
#gset .gl{font-size:12px;font-weight:800;color:#ffb703;margin-bottom:6px}
#gset .me{display:flex;align-items:center;gap:12px}
#gset .me .av{width:54px;height:54px;font-size:30px;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.1);box-shadow:0 0 0 3px var(--mc,#ffb703);flex:none}
#gset .me input{flex:1;min-width:0;height:46px;border-radius:12px;border:1px solid rgba(255,183,3,.5);background:rgba(255,255,255,.07);color:#fff6e6;font:700 16px Alexandria,Cairo,sans-serif;padding:0 12px;box-sizing:border-box}
#gset .avs{display:grid;grid-template-columns:repeat(auto-fill,minmax(40px,1fr));gap:6px;max-height:min(140px,20vh);overflow-y:auto;padding:2px}
#gset .avs button{aspect-ratio:1;border-radius:12px;border:2px solid transparent;background:rgba(255,255,255,.07);font-size:21px;padding:0;cursor:pointer}
#gset .avs button[aria-pressed=true]{border-color:#ffb703;background:rgba(255,183,3,.18)}
#gset .cols{display:flex;gap:10px;flex-wrap:wrap}
#gset .cols button{width:34px;height:34px;border-radius:50%;border:3px solid transparent;outline:2px solid rgba(255,255,255,.2);padding:0;cursor:pointer}
#gset .cols button[aria-pressed=true]{border-color:#fff;outline-color:#ffb703}
#gset .gx{display:grid;gap:12px}
#gset .gx:empty{display:none}
#gset .gx::before{content:'إعدادات اللعبة';font-size:12px;font-weight:800;color:#ffb703;border-top:1px solid rgba(255,255,255,.08);padding-top:12px}
.ov{padding-top:max(16px,calc(var(--gbar,0px) + 10px))}
/* a game's menu screen: one screen, nothing to scroll */
.gm{position:fixed;inset:0;z-index:30;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;overflow:hidden;box-sizing:border-box;direction:rtl;color:#fff6e6;
 padding:calc(var(--gbar,0px) + 12px) max(14px,env(safe-area-inset-right,0px)) calc(12px + env(safe-area-inset-bottom,0px)) max(14px,env(safe-area-inset-left,0px));font:15px/1.45 Alexandria,Cairo,system-ui,sans-serif;
 background:radial-gradient(900px 520px at 85% -10%,color-mix(in srgb,var(--gm-ac,#e63946) 40%,transparent),transparent 60%),linear-gradient(180deg,var(--gm-bg2,#2a0b14),var(--gm-bg,#1a070c))}
.gm[hidden]{display:none!important}
.gm *{box-sizing:border-box;min-width:0}
.gm .gm-in{width:min(520px,100%);flex:1 1 auto;max-height:100%;display:flex;flex-direction:column;gap:10px;min-height:0}
/* upright phones: a big poster of the game on top, the buttons under it */
.gm .gm-hero{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;text-align:center;padding:14px;border-radius:24px;overflow:hidden;
 background:radial-gradient(closest-side at 50% 42%,color-mix(in srgb,var(--gm-ac,#e63946) 45%,transparent),transparent),rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1)}
.gm .gm-hero img{width:min(42vw,22vh,190px);height:min(42vw,22vh,190px);border-radius:24%;flex:none;box-shadow:0 14px 30px rgba(0,0,0,.45),0 0 0 1px rgba(255,255,255,.18)}
.gm .gm-t b{display:block;font-size:clamp(24px,7vw,32px);font-weight:900;line-height:1.15;background:linear-gradient(90deg,#ffe08a,#ffb703);-webkit-background-clip:text;background-clip:text;color:transparent}
.gm .gm-t small{display:block;font-size:13px;color:rgba(255,246,230,.75);line-height:1.5;margin-top:2px}
.gm .gm-badge{position:absolute;top:10px;inset-inline-start:10px;z-index:1}
.gm .gm-cols{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-height:0}
.gm .gm-col{display:flex;flex-direction:column;gap:8px;min-height:0}
.gm .gm-lbl{font-size:12px;font-weight:800;color:#ffd166;margin:2px 2px -2px}
.gm .gm-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:52px;padding:6px 14px;border:0;border-radius:16px;font:900 17px Alexandria,Cairo,sans-serif;color:#fff;cursor:pointer;
 background:var(--gm-ac,#e63946);box-shadow:0 4px 0 color-mix(in srgb,var(--gm-ac,#e63946) 60%,#000);transition:transform .08s}
.gm .gm-btn:active{transform:translateY(3px);box-shadow:0 1px 0 color-mix(in srgb,var(--gm-ac,#e63946) 60%,#000)}
.gm .gm-btn.s{background:#22c3b5;color:#062b28;box-shadow:0 4px 0 #11756c}
.gm .gm-btn.g{background:rgba(255,255,255,.09);color:#fff6e6;box-shadow:none;border:1px solid rgba(255,255,255,.14);font-size:15px;min-height:46px}
.gm .gm-btn:disabled{opacity:.5}
.gm .gm-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.gm .gm-row .gm-btn{font-size:clamp(13px,3.9vw,17px);padding:6px 8px}
.gm .gm-seg{display:flex;gap:4px;padding:4px;border-radius:14px;background:rgba(255,255,255,.07)}
.gm .gm-seg button{flex:1;min-height:40px;border:0;border-radius:10px;background:transparent;color:#fff6e6;font:700 13px Alexandria,Cairo,sans-serif;cursor:pointer;padding:4px}
.gm .gm-seg button[aria-pressed=true],.gm .gm-seg button.on{background:#ffb703;color:#2a0f00}
.gm .gm-stat{font-size:12px;color:rgba(255,246,230,.7);margin:0;text-align:center}
.gm .gm-rooms{list-style:none;margin:0;padding:0;display:grid;gap:6px;overflow-y:auto;min-height:0;max-height:140px}
.gm .gm-rooms li{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:12px;background:rgba(255,255,255,.06);font-size:13px}
.gm .gm-rooms li button{border:0;border-radius:999px;background:#ffb703;color:#2a0f00;font:800 12px Alexandria,Cairo,sans-serif;padding:0 14px;height:32px;cursor:pointer}
.gm .gm-rooms .empty{justify-content:center;color:rgba(255,246,230,.6);background:none}
.gm .gm-tip{font-size:12px;color:rgba(255,246,230,.7);margin:0;line-height:1.5}
.gm .gm-rooms li:only-child.empty{padding:2px}
.gm .gm-hero.sm{flex:none;flex-direction:row;justify-content:flex-start;text-align:start;padding:10px 12px}
.gm .gm-hero.sm img{width:56px;height:56px;border-radius:16px}
.gm .gm-hero.sm .gm-t{flex:1}.gm .gm-hero.sm .gm-t b{font-size:22px}
/* sideways phones and big screens: the game's picture and status on one side, the buttons on the other */
@media (orientation:landscape) and (max-height:560px),(min-width:900px){
 .gm .gm-in{width:min(920px,100%);height:100%;display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,1.15fr);grid-template-rows:minmax(0,1fr);gap:12px}
 .gm .gm-hero{height:100%}
 .gm .gm-hero.sm{flex-direction:column;justify-content:center;text-align:center;flex-wrap:nowrap}
 .gm .gm-hero.sm img{width:min(16vw,26vh,140px);height:min(16vw,26vh,140px)}
 .gm .gm-hero img{width:min(20vw,36vh,200px);height:min(20vw,36vh,200px)}
 .gm .gm-cols{grid-template-columns:minmax(0,1fr);align-content:center;min-height:0;overflow:hidden}
}
@media (orientation:landscape) and (max-height:560px){
 .gm{padding-top:calc(var(--gbar,0px) + 8px);padding-bottom:calc(8px + env(safe-area-inset-bottom,0px));gap:8px}
 .gm .gm-btn{min-height:44px;font-size:15px}
 .gm .gm-hero{padding:10px}.gm .gm-t b{font-size:22px}.gm .gm-t small{font-size:12px}
 .gm .gm-rooms{max-height:84px}
 .gm .gm-tip{display:none}
}
/* games that turn the page sideways on upright phones */
 html.rot .gm .gm-in{width:min(920px,100%);height:100%;display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,1.15fr);grid-template-rows:minmax(0,1fr);gap:12px}
 html.rot .gm .gm-hero{height:100%}
 html.rot .gm .gm-hero img{width:min(20vh,36vw,200px);height:min(20vh,36vw,200px)}
 html.rot .gm .gm-cols{grid-template-columns:minmax(0,1fr);align-content:center;min-height:0;overflow:hidden}
 html.rot .gm{padding-top:calc(var(--gbar,0px) + 8px);padding-bottom:calc(8px + env(safe-area-inset-bottom,0px));gap:8px}
 html.rot .gm .gm-btn{min-height:44px;font-size:15px}
 html.rot .gm .gm-hero{padding:10px}html.rot .gm .gm-t b{font-size:22px}html.rot .gm .gm-t small{font-size:12px}
 html.rot .gm .gm-rooms{max-height:84px}
 html.rot .gm .gm-tip{display:none}
@media (max-height:700px) and (orientation:portrait){ html:not(.rot) .gm .gm-tip{display:none} html:not(.rot) .gm .gm-t small{display:none} }
#invCard{position:fixed;z-index:60;top:calc(12px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);width:min(92vw,380px);background:rgba(30,10,16,.97);border:2px solid #ffb703;border-radius:18px;padding:14px;color:#fff6e6;font-size:15px;box-shadow:0 10px 30px rgba(0,0,0,.5);text-align:center;direction:rtl}
#invCard b{color:#ffd98a}
#invCard .r{display:flex;gap:8px;margin-top:10px}
#invCard button{flex:1;border:0;border-radius:12px;font:800 15px Alexandria,Cairo,sans-serif;padding:8px 0;min-height:44px;cursor:pointer}
#invCard .y{background:#22c3b5;color:#062b28}#invCard .n{background:rgba(255,255,255,.14);color:#fff}`;
const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';

// A menu never runs off the screen: when its buttons need more room than the phone has, they shrink to fit.
function fitMenus() {
  document.querySelectorAll('.gm').forEach((gm) => {
    if (gm.hidden || !gm.offsetParent && getComputedStyle(gm).position !== 'fixed') return;
    const parts = [...gm.querySelectorAll('.gm-cols,.gm-hero')];
    const inn = gm.querySelector('.gm-in');
    for (const el of parts.concat(inn ? [inn] : [])) el.style.zoom = '';
    for (const el of parts) {
      const need = el.scrollHeight, have = el.clientHeight;
      if (have > 40 && need > have + 1) el.style.zoom = String(Math.max(0.42, have / need).toFixed(3));
    }
    if (inn) { const need = inn.scrollHeight, have = inn.clientHeight; if (have > 40 && need > have + 1) inn.style.zoom = String(Math.max(0.42, have / need).toFixed(3)); }
  });
}

// Top bar for a game's menu (back · game name · who's online · settings), the online list and the settings sheet.
// opts: { getLobby, getName, setName(n), invite?, bar?: { title, icon, back(), extra: [elements moved into settings], onProfile() } }
// Without opts.bar (Street War) only the online button is shown, at the top corner.
export function onlinePanel(opts) {
  uiFont();
  if (!document.getElementById('gUiCss')) { const css = document.createElement('style'); css.id = 'gUiCss'; css.textContent = UI_CSS; document.head.appendChild(css); }
  const B = opts.bar || null;
  const $q = (s) => el.querySelector(s);
  const el = document.createElement('header');
  el.id = 'gbar';
  if (B) {
    el.innerHTML = `<button class="gb-back" type="button" aria-label="رجوع لقايمة الألعاب">→</button><div class="gb-t">${B.icon ? `<img src="${esc(B.icon)}" alt="">` : ''}<b>${esc(B.title || '')}</b></div>`
      + `<button class="gb-p gb-o off" type="button"><i></i><span>…</span><small>أونلاين</small></button><button class="gb-p gb-s" type="button">${GEAR}<span>الإعدادات</span></button>`;
  } else {
    el.innerHTML = `<button class="gb-p gb-o off" type="button"><i></i><span>…</span><small>أونلاين</small></button>`;
    el.style.cssText = 'left:auto;right:auto;inset-inline-end:auto;background:none;border:0;backdrop-filter:none;-webkit-backdrop-filter:none;padding:calc(10px + env(safe-area-inset-top,0px)) 0 0 max(10px,env(safe-area-inset-left,0px));left:0';
    el.classList.add('solo');
  }
  document.body.appendChild(el);
  const drop = document.createElement('div'); drop.id = 'onDrop'; drop.hidden = true; if (!B) drop.classList.add('solo');
  drop.innerHTML = '<div class="dh"><b>مين أونلاين دلوقتي</b><button type="button" aria-label="اقفل">✕</button></div><ul></ul>';
  document.body.appendChild(drop);
  const list = drop.querySelector('ul');
  const pill = $q('.gb-o');
  pill.onclick = () => { drop.hidden = !drop.hidden; if (!drop.hidden) render(); };
  drop.querySelector('.dh button').onclick = () => { drop.hidden = true; };
  document.addEventListener('pointerdown', (e) => { if (!drop.hidden && !drop.contains(e.target) && !pill.contains(e.target)) drop.hidden = true; }, true);
  const setBarH = () => { document.documentElement.style.setProperty('--gbar', el.hidden || !B ? '0px' : el.offsetHeight + 'px'); };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(setBarH).observe(el);
  addEventListener('resize', setBarH);

  // ---- settings: profile for every game + the game's own options ----
  let sheet = null, draft = null;
  function openSettings() {
    if (!sheet) {
      sheet = document.createElement('div'); sheet.id = 'gset'; sheet.hidden = true;
      sheet.innerHTML = `<div class="gs" role="dialog" aria-label="الإعدادات"><div class="gh"><b>الإعدادات</b><button type="button" class="gx-x" aria-label="اقفل">✕</button></div><div class="gbd">
        <div><div class="gl">اسمك</div><div class="me"><span class="av"></span><input maxlength="14" autocomplete="off" placeholder="اكتب اسمك"></div></div>
        <div><div class="gl">صورتك</div><div class="avs"></div></div>
        <div><div class="gl">لونك</div><div class="cols"></div></div>
        <div class="gx"></div></div><div class="gf"><button type="button" class="gx-ok">حفظ</button></div></div>`;
      document.body.appendChild(sheet);
      const gx = sheet.querySelector('.gx'); (B.extra || []).forEach((n) => { if (n) { n.hidden = false; gx.appendChild(n); } });
      sheet.querySelector('.avs').innerHTML = AVATARS.map((a) => `<button type="button" data-a="${a}">${a}</button>`).join('');
      sheet.querySelector('.cols').innerHTML = COLORS.map(([h, nm], i) => `<button type="button" data-c="${i}" style="background:${h}" aria-label="${nm}"></button>`).join('');
      sheet.querySelector('.avs').onclick = (e) => { const b = e.target.closest('button[data-a]'); if (b) { draft.av = b.dataset.a; paint(); } };
      sheet.querySelector('.cols').onclick = (e) => { const b = e.target.closest('button[data-c]'); if (b) { draft.c = +b.dataset.c; paint(); } };
      sheet.querySelector('.gx-x').onclick = () => save(false);
      sheet.querySelector('.gx-ok').onclick = () => save(true);
      sheet.querySelector('input').onkeydown = (e) => { if (e.key === 'Enter') save(true); };
      sheet.addEventListener('click', (e) => { if (e.target === sheet) save(false); });
    }
    const p = myProfile(); draft = { c: p.c, av: myAvatar() };
    sheet.querySelector('input').value = opts.getName() || p.n;
    paint(); sheet.hidden = false; drop.hidden = true;
  }
  function paint() {
    const av = sheet.querySelector('.me .av'); av.textContent = draft.av; av.style.setProperty('--mc', COLORS[draft.c][0]);
    sheet.querySelectorAll('.avs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.a === draft.av));
    sheet.querySelectorAll('.cols button').forEach((b) => b.setAttribute('aria-pressed', +b.dataset.c === draft.c));
  }
  function save(keep) {
    if (keep) {
      const n = sheet.querySelector('input').value.trim().slice(0, 14);
      saveProfile(null, draft.c); setAvatar(draft.av);
      if (n) opts.setName(n);
      try { B.onProfile && B.onProfile({ n: opts.getName(), c: draft.c, av: draft.av }); } catch (e) {}
    }
    sheet.hidden = true; render();
  }
  if (B) {
    $q('.gb-s').onclick = openSettings;
    $q('.gb-back').onclick = () => { if (B.back) B.back(); else location.href = 'index.html'; };
  }

  const short = { hub: 'في القايمة', tuk: 'سباق التوكتوك', war: 'SWE War', ludo: 'لودو', color: 'تلوين', bil: 'بلياردو', gems: 'كنوز السواح', quiz: 'جاوب واكسب', snk: 'السلم والتعبان' };
  // ---- invitations: anyone online can invite anyone online to the game they are in ----
  const INV = opts.invite || null; const seenInv = new Set(); let sentTo = {}, invClear = null;
  list.addEventListener('click', async (e) => { const b = e.target.closest('button[data-inv]'); const L = opts.getLobby(); if (!b || !INV || !L) return; b.disabled = true; b.textContent = '…';
    try { const code = await INV.make(); if (!code) throw 0; const to = b.dataset.inv; sentTo[to] = Date.now();
      await L.presence({ inv: { to, g: INV.game, code, n: opts.getName(), k: Math.random().toString(36).slice(2, 8) } });
      clearTimeout(invClear); invClear = setTimeout(() => { L.presence({ inv: null }).catch(() => {}); }, 60000); render(); } catch (er) { b.disabled = false; b.textContent = 'ادعُ'; } });
  function showInvite(from, inv) { let c = document.getElementById('invCard'); if (c) c.remove(); c = document.createElement('div'); c.id = 'invCard'; c.setAttribute('role', 'alertdialog');
    c.innerHTML = `📨 <b>${esc(String(inv.n || 'حد').slice(0, 14))}</b> بيدعوك تلعب <b>${esc(INVITE_NAME[inv.g] || 'معاه')}</b><div class="r"><button class="y">يلا نلعب</button><button class="n">مش دلوقتي</button></div>`;
    document.body.appendChild(c); const t = setTimeout(() => c.remove(), 30000);
    c.querySelector('.n').onclick = () => { clearTimeout(t); c.remove(); };
    c.querySelector('.y').onclick = () => { clearTimeout(t); c.remove(); if (INV && INV.game === inv.g && INV.accept) INV.accept(inv.code); else location.href = INVITE_URL[inv.g] + encodeURIComponent(inv.code); };
    try { const C = new (window.AudioContext || window.webkitAudioContext)(); const o = C.createOscillator(), g = C.createGain(); o.frequency.value = 880; g.gain.setValueAtTime(0.15, C.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, C.currentTime + 0.4); o.connect(g); g.connect(C.destination); o.start(); o.stop(C.currentTime + 0.45); } catch (er) {} }
  function checkInvites() { const L = opts.getLobby(); if (!L) return; const all = L.peers(); const me = all.find((p) => p.sameTab); if (!me) return;
    for (const p of all) { if (p.sameTab || !p.presence) continue; const inv = p.presence.inv; if (!inv || typeof inv !== 'object' || inv.to !== me.peer || !INVITE_URL[inv.g] || typeof inv.code !== 'string' || !/^[a-z]{3,4}-[a-z0-9]{4,10}$/.test(inv.code)) continue;
      const key = p.peer + inv.k; if (seenInv.has(key)) continue; seenInv.add(key); showInvite(p, inv); } }
  setInterval(checkInvites, 1000);
  function render() {
    if (el.hidden) return;
    const L = opts.getLobby();
    const cnt = pill.querySelector('span');
    if (!L) { pill.classList.add('off'); cnt.textContent = ''; pill.querySelector('small').hidden = true; if (!drop.hidden) list.innerHTML = '<li class="empty">مش متصل بالنت دلوقتي</li>'; return; }
    const ppl = L.peers().filter((p) => p.presence && p.presence.pl && typeof p.presence.pl.n === 'string');
    pill.classList.remove('off'); pill.querySelector('small').hidden = false; cnt.textContent = AD(Math.max(1, ppl.length));
    if (drop.hidden) return;
    ppl.sort((a, b) => (b.sameTab ? 1 : 0) - (a.sameTab ? 1 : 0));
    list.innerHTML = ppl.length ? ppl.map((p) => { const pl = p.presence.pl; const col = COLORS[Math.max(0, Math.min(COLORS.length - 1, pl.c | 0))][0];
      // free or in a match: only free players can be invited
      const busy = pl.pb === 1 || pl.st === 'race';
      const sent = sentTo[p.peer] && Date.now() - sentTo[p.peer] < 60000; const btn = INV && !p.sameTab && !busy ? `<button data-inv="${esc(p.peer)}" ${sent ? 'disabled' : ''}>${sent ? 'اتبعتت ✓' : 'ادعُ'}</button>` : '';
      const face = AVATARS.includes(pl.av) ? pl.av : esc(String(pl.n).trim().charAt(0) || '🙂');
      return `<li class="${p.sameTab ? 'me' : ''}"><span class="av" style="--mc:${col}">${face}</span><span class="tx"><b>${esc(String(pl.n).slice(0, 14))}${p.sameTab ? ' (إنت)' : ''}</b><small>${busy ? '<span class="st b">🎮 بيلعب</span>' : '<span class="st f">● فاضي</span>'} · ${esc(short[pl.game] || '')}</small></span>${btn}</li>`; }).join('') : '<li class="empty">مفيش حد تاني دلوقتي</li>';
  }
  setInterval(render, 2000);
  setBarH(); fitMenus(); setInterval(fitMenus, 700); addEventListener('resize', () => requestAnimationFrame(fitMenus));
  return { el, render, settings: B ? openSettings : () => {}, show: (on) => { el.hidden = !on; if (!on) { drop.hidden = true; if (sheet) sheet.hidden = true; } setBarH(); if (on) render(); } };
}

// ---- new versions reach every player by themselves ----
// Every two minutes (and whenever the app comes back to the front) we ask the site whether this page or net.js changed.
// On the games menu the page reloads at once; inside a game a small bar offers the update, so no match is cut off.
(function watchUpdates() {
  if (typeof window === 'undefined' || !/github\.io$/.test(location.hostname) || window.STANDALONE) return;
  const page = location.pathname.split('/').pop() || 'index.html';
  const files = [page, 'net.js'];
  const tags = {};
  let shown = false;
  const tagOf = async (f) => { try { const r = await fetch(f + '?u=' + Date.now(), { method: 'HEAD', cache: 'no-store' }); if (!r.ok) return ''; return r.headers.get('etag') || r.headers.get('last-modified') || ''; } catch (e) { return ''; } };
  function reload() { const u = new URL(location.href); u.searchParams.set('v', Date.now()); location.replace(u.toString()); }
  function offer() {
    if (shown) return; shown = true;
    if (page === 'index.html' && !document.hidden) { reload(); return; }
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = '🔄 في نسخة جديدة من اللعبة، دوس هنا عشان تتحدّث';
    b.style.cssText = 'position:fixed;z-index:99;left:50%;bottom:calc(10px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);border:2px solid #ffd166;border-radius:14px;background:rgba(20,8,12,.92);color:#fff;font:800 14px Cairo,sans-serif;padding:8px 14px;max-width:92vw;box-shadow:0 6px 20px rgba(0,0,0,.4)';
    b.onclick = reload; document.body.appendChild(b);
  }
  async function check() {
    if (shown) return;
    let changed = false;
    for (const f of files) { const t = await tagOf(f); if (!t) continue; if (tags[f] === undefined) tags[f] = t; else if (tags[f] !== t) changed = true; }
    if (changed) offer();
  }
  check(); setInterval(check, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (shown && page === 'index.html') reload(); else check(); } });
})();
