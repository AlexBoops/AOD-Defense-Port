'use strict';
/* Page side of the port: loading, frame loop, input, text rendering, sound, dialogs, saves. */
const $ = id => document.getElementById(id), qs = new URLSearchParams(location.search);
const logs = []; { const l = console.log; console.log = (...a) => { logs.push(a.join(' ')); if (logs.length > 4000) logs.shift(); l.apply(console, a); }; }
window.addEventListener('error', e => logs.push('ERROR ' + e.message)); window.addEventListener('unhandledrejection', e => logs.push('REJECT ' + (e.reason && e.reason.stack || e.reason)));
let M, AC, dead = false;
const RT = window.RT = {
  runCount: 1, cached: [], stored: [], logs, snd: new Map(), ch: new Map(), grp: new Map(), texts: new Map(), tid: 0, tex: null,
  /* ---- text (same steps as TextRendering.java, with canvas metrics) */
  FONT: s => `bold ${s}px Roboto, Arial, "Helvetica Neue", sans-serif`, LH: 1.171875, ASC: 0.927734,
  ctx() { return this.tex ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true }); },
  wrap(text, pt, width) {
    const c = this.ctx(); c.font = this.FONT(pt); const out = [];
    for (const para of text.split('\n')) {
      let line = '';
      for (const w of para.split(/(?<=\s)/)) {
        if (line && c.measureText((line + w).trimEnd()).width > width) { out.push(line.trimEnd()); line = ''; }
        line += w;
        while (c.measureText(line.trimEnd()).width > width && line.trimEnd().length > 1) { let n = line.length - 1; while (n > 1 && c.measureText(line.slice(0, n)).width > width) n--; out.push(line.slice(0, n)); line = line.slice(n); }
      }
      out.push(line.trimEnd());
    }
    return out;
  },
  textPrepare(ps, pf, pi, opts, out) {
    const text = M.UTF8ToString(ps), [lw, lh, minlh, ol, sx, sy] = M.HEAPF32.slice(pf >> 2, (pf >> 2) + 6), [maxl, fc, oc, al] = M.HEAP32.slice(pi >> 2, (pi >> 2) + 4);
    const w = Math.ceil(lw * sx), stride = opts & 8 ? 1 : 4; let top = lh * sy, bot = minlh * sy, pt = 0, lines = 0;
    const calc = h => { pt = (h - 2 * h * ol) / this.LH; lines = this.wrap(text, pt, w).length; };
    if (top - bot < 1 || minlh <= 0) { calc(top); lines = Math.min(lines, maxl); }
    else while (top - bot >= 1) { const m = (top - bot) / 2 + bot; calc(m); if (lines <= maxl) bot = m; else { lines = maxl; top = m; } }
    const h = Math.ceil(lines * bot), id = this.tid++;
    this.texts.set(id, { text, w, h, pt, ow: Math.ceil(ol * bot), ol, maxl, fc, oc, al, stride });
    M.HEAP32.set([w, h, Math.ceil(lw), Math.ceil(h / sy), stride * 8, id], out >> 2);
  },
  textSize(id) { const t = this.texts.get(id); return t ? t.w * t.h * t.stride : 0; },
  textRender(id, ptr) {
    const t = this.texts.get(id); this.texts.delete(id); const c = this.ctx(), cv = c.canvas; cv.width = Math.max(t.w, 1); cv.height = Math.max(t.h, 1);
    let ls = this.wrap(t.text, t.pt, t.w);
    if (ls.length > t.maxl) { const rest = ls.slice(t.maxl - 1).join(' '); ls = ls.slice(0, t.maxl - 1); let s = rest; while (s && c.measureText(s + '…').width > t.w - 2 * t.ow) s = s.slice(0, -1); ls.push(s + '…'); }
    const css = v => `rgba(${v >> 16 & 255},${v >> 8 & 255},${v & 255},${(v >>> 24) / 255})`;
    c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, t.w, t.h); c.setTransform(1, 0, 0, -1, t.ow, t.h); c.font = this.FONT(t.pt); c.textBaseline = 'alphabetic'; c.lineJoin = 'round';
    const adv = t.pt * this.LH * (1 + t.ol), draw = f => ls.forEach((l, i) => { const lw = c.measureText(l).width, x = t.al == 1 ? (t.w - lw) / 2 : t.al == 2 ? t.w - lw : 0; f(l, x, i * adv + t.pt * this.ASC); });
    if (t.ow > 0) { c.strokeStyle = css(t.oc); c.lineWidth = t.ow * 2; draw((l, x, y) => c.strokeText(l, x, y)); }
    c.fillStyle = css(t.fc); draw((l, x, y) => c.fillText(l, x, y));
    const d = c.getImageData(0, 0, t.w, t.h).data, H = M.HEAPU8;
    if (t.stride == 4) H.set(d, ptr); else for (let i = 0, n = t.w * t.h; i < n; i++) H[ptr + i] = d[i * 4 + 3];
  },
  /* ---- sound */
  gain(id) { if (!id) return this.mix; let g = this.grp.get(id); if (!g) { g = AC.createGain(); g.connect(this.mix); this.grp.set(id, g); } return g; },
  grpNew(id) { this.gain(id); }, grpVol(id, v) { this.gain(id).gain.value = Math.max(0, v); },
  grpParent(id, p) { const g = this.gain(id); g.disconnect(); g.connect(this.gain(p)); },
  sndLoad(id, p, n) { const b = M.HEAPU8.slice(p, p + n).buffer, s = { buf: null, wait: [] }; this.snd.set(id, s); AC.decodeAudioData(b).then(x => { s.buf = x; for (const f of s.wait) f(); s.wait = null; }, e => { console.log('decode failed for sound ' + id + ': ' + e); s.wait = null; }); },
  sndFree(id) { this.snd.delete(id); },
  sndPlay(id, sid, loops, paused) { const s = this.snd.get(sid); if (!s) return; const h = { s, loops, paused, rate: 1, pos: 0, t: 0, g: AC.createGain(), src: null }; h.g.connect(this.mix); this.ch.set(id, h); if (!paused) this.begin(h); },
  begin(h) {
    if (h.dead || h.paused || h.src) return; if (!h.s.buf) { if (h.s.wait) h.s.wait.push(() => this.begin(h)); return; }
    const b = h.s.buf, n = AC.createBufferSource(); n.buffer = b; n.loop = h.loops != 0; n.playbackRate.value = h.rate; n.connect(h.g); h.t = AC.currentTime; n.start(0, n.loop ? h.pos % b.duration : h.pos);
    if (h.loops > 0) n.stop(AC.currentTime + (b.duration * (h.loops + 1) - h.pos) / h.rate); h.src = n;
  },
  halt(h) { if (h.src) { h.pos += (AC.currentTime - h.t) * h.rate; try { h.src.stop(); } catch (e) {} h.src.disconnect(); h.src = null; } },
  sndPause(id, p) { const h = this.ch.get(id); if (!h) return; h.paused = p; if (p) this.halt(h); else this.begin(h); },
  sndStop(id) { const h = this.ch.get(id); if (!h) return; h.dead = true; this.halt(h); h.g.disconnect(); this.ch.delete(id); },
  sndVol(id, v) { const h = this.ch.get(id); if (h) h.g.gain.value = Math.max(0, v); },
  sndRate(id, r) { const h = this.ch.get(id); if (!h) return; if (h.src) { h.pos += (AC.currentTime - h.t) * h.rate; h.t = AC.currentTime; h.src.playbackRate.value = r; } h.rate = r; },
  sndLoop(id, n) { const h = this.ch.get(id); if (!h || h.loops == n) return; h.loops = n; if (h.src) h.src.loop = n != 0; },
  sndGroup(id, g) { const h = this.ch.get(id); if (h) { h.g.disconnect(); h.g.connect(this.gain(g)); } },
  /* ---- dialogs */
  box(title, msg, btns, input) { const d = $('dlg'), b = d.firstElementChild; b.replaceChildren(); const h = document.createElement('h3'); h.textContent = title; const p = document.createElement('p'); p.textContent = msg; b.append(h, p); if (input) b.append(input); for (const [t, f] of btns) { const x = document.createElement('button'); x.textContent = t; x.onclick = () => { d.style.display = 'none'; f(); }; b.append(x); } d.style.display = 'flex'; if (input) input.focus(); },
  alert(kind, title, msg, btns, lo, hi) { console.log('dialog: ' + title + ' | ' + msg); btns = btns.filter(b => b[1]); if (!btns.length) btns = [[-1, 'OK']]; this.box(title, msg, btns.map(([w, t]) => [t, () => M._rt_alert(kind, w, 0, lo, hi)])); },
  textInput(init, hint, lo, hi) { const i = document.createElement('input'); i.value = init; i.placeholder = hint; i.maxLength = 31; const done = c => M.ccall('rt_text', null, ['number', 'string', 'number', 'number'], [c, i.value, lo, hi]); this.box('', '', [['OK', () => done(0)], ['Cancel', () => done(1)]], i); },
  /* full screen clip (VideoActivity): ends by itself, or by a tap / key */
  video(name, lo, hi) {
    const v = document.createElement('video'); let over = false; v.src = 'raw/' + name; v.playsInline = true; v.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;background:#000;object-fit:contain';
    const end = () => { if (over) return; over = true; removeEventListener('keydown', end); v.remove(); M._rt_video_done(lo, hi); };
    v.onended = v.onerror = v.onpointerdown = end; addEventListener('keydown', end); document.body.append(v);
    v.play().catch(() => { v.muted = true; v.play().catch(end); });
  },
  credit(on) { $('credit').style.display = on ? 'block' : 'none'; },   /* port credit, main menu only */
  /* /data -> IndexedDB: shortly after the game writes a file, every 10 s, and when the page is hidden or closed */
  save() { if (this.saving) { this.again = true; return this.saving; } return this.saving = new Promise(r => M.FS.syncfs(false, e => { if (e) console.log('save failed ' + e); this.saving = null; if (this.again) { this.again = false; this.save(); } r(); })); },
  saveSoon() { clearTimeout(this.st); this.st = setTimeout(() => { if (!dead) this.save(); }, 250); },
};
AC = new AudioContext(); RT.mix = AC.createGain(); RT.mix.connect(AC.destination); RT.ac = AC;
const fail = t => { dead = true; $('load').style.display = 'flex'; $('msg').textContent = t; $('bar').style.display = 'none'; };
const ST = window.AOD_ST;       /* single-thread build: guest calls can suspend (JSPI), so they go one after another */
let chain = Promise.resolve();
const crash = e => { if (dead) return; console.log('FATAL ' + (e && e.stack || e)); fail('The game stopped: ' + e); };
const guest = (f, ...a) => { if (!ST) return M['_' + f](...a); return chain = chain.then(() => dead ? 0 : M['_' + f](...a)).catch(crash); };
async function get(url, on) {
  const n = ST && ST[url]; if (!n) return get1(url, on);
  /* [parts, size, hash]: kept in Cache Storage under its hash, so later visits skip the download and a new build replaces it */
  const key = url + '?' + n[2]; let box = null;
  try { box = await caches.open('aod-files'); const hit = await box.match(key); if (hit) { const d = new Uint8Array(await hit.arrayBuffer()); if (d.length === n[1]) { RT.cached.push(url); on(1); return d; } } } catch (e) { console.log('file cache not usable: ' + e); box = null; }
  const b = new Uint8Array(n[1]), sz = Math.ceil(19e6), done = []; await Promise.all(Array.from({ length: n[0] }, async (_, i) => { b.set(await get1(url + '.part' + (i + 1) + '?' + n[2], v => { done[i] = v; on(done.reduce((x, y) => x + y, 0) / n[0]); }), i * sz); }));
  if (box) { const copy = new Response(b.slice()); RT.stored.push((async () => { for (const k of await box.keys()) if (new URL(k.url).pathname.endsWith('/' + url)) await box.delete(k); await box.put(key, copy); })().catch(e => console.log('file cache: ' + e))); }
  return b;
}
async function get1(url, on) { const r = await fetch(url); if (!r.ok) throw Error(url + ' ' + r.status); const n = +r.headers.get('content-length') || 0; if (!n) return new Uint8Array(await r.arrayBuffer()); const b = new Uint8Array(n); let p = 0; const rd = r.body.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; b.set(value, p); p += value.length; on(p / n); } return b; }
function fit() { const c = $('canvas'), W = innerWidth, H = innerHeight, a = c.width / c.height, w = Math.min(W, H * a); c.style.width = w + 'px'; c.style.height = w / a + 'px'; const h = w / a, s = $('credit').style; s.fontSize = h * .042 + 'px'; s.left = (W - w) / 2 + h * .02 + 'px'; s.bottom = (H - h) / 2 + h * .018 + 'px'; }
function input() {
  const c = $('canvas'), ids = new Map(); let next = 0;
  const pt = e => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) * c.width / r.width, (e.clientY - r.top) * c.height / r.height]; };
  const send = (t, e) => { if (dead) return; const id = ids.get(e.pointerId); if (id === undefined) return; const [x, y] = pt(e); guest('rt_touch', t, id, x, y, performance.now()); };
  c.addEventListener('pointerdown', e => { AC.resume(); c.focus(); if (!ids.size) next = 0; ids.set(e.pointerId, next++); try { c.setPointerCapture(e.pointerId); } catch (x) {} send(0, e); e.preventDefault(); });
  c.addEventListener('pointermove', e => send(1, e)); c.addEventListener('pointerup', e => { send(2, e); ids.delete(e.pointerId); }); c.addEventListener('pointercancel', e => { send(3, e); ids.delete(e.pointerId); });
  c.addEventListener('contextmenu', e => e.preventDefault());
  addEventListener('keydown', e => { AC.resume(); if (e.key == 'Escape' && !e.repeat && !dead) { guest('rt_key', 0, 0, performance.now()); e.preventDefault(); } }); addEventListener('keyup', e => { if (e.key == 'Escape' && !dead) guest('rt_key', 1, 0, performance.now()); });
  /* battle keys: E = skill, S / A / left arrow = left, D / right arrow = right; the key pressed last wins */
  const LEFT = 1, RIGHT = 2, WALK = { s: LEFT, a: LEFT, arrowleft: LEFT, d: RIGHT, arrowright: RIGHT }, held = [], pad = skill => { if (!dead) M._rt_pad(held.length ? WALK[held[held.length - 1]] : 0, skill); };
  addEventListener('keydown', e => {
    const k = e.key.toLowerCase(); if (e.ctrlKey || e.metaKey || e.altKey || e.target.tagName == 'INPUT' || (k != 'e' && !WALK[k])) return;
    e.preventDefault(); if (e.repeat) return; if (k == 'e') return pad(1); if (!held.includes(k)) held.push(k); pad(0);
  });
  addEventListener('keyup', e => { const i = held.indexOf(e.key.toLowerCase()); if (i >= 0) { held.splice(i, 1); pad(0); } });
  addEventListener('blur', () => { held.length = 0; pad(0); });
  document.addEventListener('visibilitychange', () => { if (dead || qs.has('nopause')) return; if (document.hidden) { guest('rt_pause', 1); AC.suspend(); RT.save(); } else { guest('rt_pause', 0); AC.resume(); } });
}
async function main() {
  if (ST && !('Suspending' in WebAssembly)) return fail('This version needs a browser with WebAssembly JSPI: a current Chrome or Edge.');
  if (!ST && !self.crossOriginIsolated) return fail('This page needs cross-origin isolation (COOP/COEP headers). Start it with serve.py.');
  const c = $('canvas'), H = +qs.get('h') || 720, a = +qs.get('aspect') || Math.min(2.2, Math.max(1.33, innerWidth / innerHeight || 1.78)); c.height = H; c.width = Math.round(H * a / 2) * 2; fit(); addEventListener('resize', fit);
  let p1 = 0, p2 = 0, p3 = 0; const bar = () => $('bar').firstElementChild.style.width = (ST ? p1 * 48 + p2 * 11 + p3 * 41 : p1 * 80 + p2 * 20) + '%';
  let [assets, image, wasm] = await Promise.all([get('assets.pack', v => { p1 = v; bar(); }), get('image.bin', v => { p2 = v; bar(); }), ST && get('game.wasm', v => { p3 = v; bar(); })]);
  window.Module = M = { canvas: c, print: t => console.log(t), printErr: t => console.log(t), onAbort: w => { fail('The game stopped: ' + w); }, stFail: crash }; if (ST) M.instantiateWasm = (imp, ok) => { const w = wasm; wasm = null; WebAssembly.instantiate(w, imp).then(r => ok(r.instance, r.module)).catch(crash); return {}; };
  await new Promise((r, j) => { M.onRuntimeInitialized = r; const s = document.createElement('script'); s.src = 'game.js' + (ST ? '?' + ST['game.wasm'][2] : ''); s.onerror = j; document.head.append(s); });
  navigator.storage?.persist?.().catch(() => {}); try { M.FS.mkdir('/data'); } catch (e) {} M.FS.mount(M.IDBFS, {}, '/data'); await new Promise(r => M.FS.syncfs(true, r));
  RT.runCount = (+localStorage.aodRuns || 0) + 1; localStorage.aodRuns = RT.runCount;
  { const v = (qs.has('dbg') ? 1 : 0) | (qs.has('test') ? 2 : 0); if (v) M._rt_dbg_set(v); }
  const pi = M._malloc(image.length), pa = M._malloc(assets.length); M.HEAPU8.set(image, pi); M.HEAPU8.set(assets, pa); const nI = image.length, nA = assets.length; image = assets = null;   /* the game has its own copy now */
  $('msg').textContent = 'Starting…'; await new Promise(r => setTimeout(r, 30));
  const rc = await M._rt_start(pi, nI, pa, nA, c.width, c.height); M._free(pi); if (rc) return fail('Start failed (' + rc + ')');
  $('load').style.display = 'none'; input(); setInterval(() => { if (!dead) RT.save(); }, 10000); addEventListener('pagehide', () => RT.save());
  RT.frames = 0; RT.guest = guest; let busy = 0; RT.step = () => { RT.frames++; if (!ST) return M._rt_frame(); busy++; return guest('rt_frame').then(() => { busy--; }); };
  const loop = () => { if (dead) return; requestAnimationFrame(loop); if (!RT.hold && !busy) RT.step(); }; requestAnimationFrame(loop);
}
if (qs.has('test')) { const s = document.createElement('script'); s.src = 'test.js'; document.head.append(s); }
main().catch(e => { console.log('FATAL ' + (e && e.stack || e)); fail('Error: ' + e); });
