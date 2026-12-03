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

// Small side panel shown on each game's main menu: your name (editable) and who's online right now.
// opts: { getLobby: () => lobby|null, getName: () => string, setName: (n) => void, myColor: () => index }
export function onlinePanel(opts) {
  const css = document.createElement('style');
  css.textContent = `#onp{position:fixed;z-index:31;top:calc(10px + env(safe-area-inset-top,0px));left:max(10px,env(safe-area-inset-left,0px));width:178px;max-height:calc(100% - 20px);display:flex;flex-direction:column;background:rgba(34,9,15,.86);border:1px solid rgba(255,183,3,.35);border-radius:14px;color:#fff6e6;font:14px/1.4 Cairo,system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35);zoom:var(--ui,1);overflow:hidden}
#onp[hidden]{display:none!important}
#onp .h{display:flex;align-items:center;gap:6px;width:100%;padding:8px 10px;background:none;border:0;color:#ffd98a;font:800 14px Cairo,sans-serif;cursor:pointer;text-align:start}
#onp .h i{width:9px;height:9px;border-radius:50%;background:#2ecc71;box-shadow:0 0 6px #2ecc71;flex:none}
#onp .h b{flex:1;font-weight:800}
#onp .bd{padding:0 10px 10px;overflow-y:auto;min-height:0}
#onp.min .bd{display:none}
#onp label{display:block;font-size:12px;font-weight:800;color:#ffd98a;margin-bottom:3px}
#onp input{width:100%;box-sizing:border-box;font:600 14px Cairo,sans-serif;padding:5px 8px;border-radius:8px;border:1px solid rgba(255,183,3,.5);background:rgba(255,255,255,.08);color:#fff6e6;margin-bottom:8px}
#onp ul{list-style:none;margin:0;padding:0;display:grid;gap:4px}
#onp li{display:flex;align-items:center;gap:6px;min-width:0}
#onp li i{width:9px;height:9px;border-radius:50%;flex:none}
#onp li span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700}
#onp li small{opacity:.7;font-size:11px;white-space:nowrap}
#onp .empty{opacity:.7;font-size:12px}
#onp li button{border:0;border-radius:8px;background:#ffb703;color:#2a0f00;font:800 11px Cairo,sans-serif;padding:2px 8px;min-height:26px;flex:none}
#onp li button:disabled{opacity:.6}
#onp li em{font-style:normal;font-size:11px;font-weight:800;white-space:nowrap}
#onp li em.f{color:#5be38a}#onp li em.b{color:#ff9f7a}
#invCard{position:fixed;z-index:60;top:calc(12px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);width:min(92vw,380px);background:rgba(34,9,15,.96);border:2px solid #ffb703;border-radius:16px;padding:12px 14px;color:#fff6e6;font:600 15px Cairo,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5);text-align:center}
#invCard b{color:#ffd98a}
#invCard .r{display:flex;gap:8px;margin-top:10px}
#invCard button{flex:1;border:0;border-radius:10px;font:800 16px Cairo,sans-serif;padding:8px 0;min-height:44px}
#invCard .y{background:#22c3b5;color:#062b28}#invCard .n{background:rgba(255,255,255,.14);color:#fff}`;
  document.head.appendChild(css);
  const el = document.createElement('aside');
  el.id = 'onp';
  el.setAttribute('aria-label', 'أونلاين دلوقتي');
  el.innerHTML = '<button class="h" type="button"><i></i><b>أونلاين</b><span class="ar">▾</span></button><div class="bd"><label for="onpName">اسمك</label><input id="onpName" maxlength="14" autocomplete="off"><ul></ul></div>';
  document.body.appendChild(el);
  const head = el.querySelector('.h b'), arrow = el.querySelector('.ar'), list = el.querySelector('ul'), inp = el.querySelector('input');
  let min = false;
  try { min = localStorage.getItem('onp-min') === '1'; } catch (e) {}
  const setMin = (m) => { min = m; el.classList.toggle('min', m); arrow.textContent = m ? '▸' : '▾'; try { localStorage.setItem('onp-min', m ? '1' : '0'); } catch (e) {} };
  setMin(min);
  el.querySelector('.h').onclick = () => setMin(!min);
  inp.value = opts.getName();
  inp.oninput = () => { const v = inp.value.trim().slice(0, 14); if (v) opts.setName(v); };
  inp.onblur = () => { inp.value = opts.getName(); };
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
    if (document.activeElement !== inp) inp.value = opts.getName();
    const L = opts.getLobby();
    if (!L) { head.textContent = 'أونلاين'; list.innerHTML = '<li class="empty">مش متصل بالنت دلوقتي.</li>'; return; }
    const ppl = L.peers().filter((p) => p.presence && p.presence.pl && typeof p.presence.pl.n === 'string');
    head.textContent = 'أونلاين (' + AD(ppl.length) + ')';
    list.innerHTML = ppl.length ? ppl.map((p) => { const pl = p.presence.pl; const col = COLORS[Math.max(0, Math.min(COLORS.length - 1, pl.c | 0))][0];
      // free or in a match: only free players can be invited
      const busy = pl.pb === 1 || pl.st === 'race';
      const sent = sentTo[p.peer] && Date.now() - sentTo[p.peer] < 60000; const btn = INV && !p.sameTab && !busy ? `<button data-inv="${esc(p.peer)}" ${sent ? 'disabled' : ''}>${sent ? 'اتبعتت ✓' : 'ادعُ'}</button>` : '';
      return `<li><i style="background:${col}"></i><span>${esc(String(pl.n).slice(0, 14))}${p.sameTab ? ' (إنت)' : ''}<br>${busy ? '<em class="b">🎮 في ماتش</em>' : '<em class="f">🟢 فاضي</em>'} <small>${short[pl.game] || ''}</small></span>${btn}</li>`; }).join('') : '<li class="empty">مفيش حد تاني دلوقتي.</li>';
  }
  setInterval(render, 2000);
  return { el, render, show: (on) => { el.hidden = !on; if (on) render(); } };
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
