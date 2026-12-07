'use strict';
/* Lector — lector de EPUB sin conexión, con efecto de pasar página. Sin dependencias. */

const $ = (s, r = document) => r.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const td = new TextDecoder();

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}

let toastT;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- Ajustes ---------- */
const DEF = { theme: 'papel', fs: 20, font: 'serif', lh: 1.6, margin: 'm', lang: 'es', dim: 0, tex: 1, turn: 'hoja' };
let S = { ...DEF };
try { S = { ...DEF, ...JSON.parse(localStorage.getItem('lector.settings') || '{}') }; } catch {}
function saveSettings() { try { localStorage.setItem('lector.settings', JSON.stringify(S)); } catch {} }
const THEME_BG = { papel: '#ece3d0', sepia: '#e2d2b0', noche: '#121110' };
function applyTheme() {
  document.body.dataset.theme = S.theme;
  $('meta[name=theme-color]').content = THEME_BG[S.theme] || THEME_BG.papel;
  const d = $('#dim');
  if (d) d.style.opacity = clamp(Number(S.dim) || 0, 0, 0.7);
  document.body.style.setProperty('--tex', clamp(Number(S.tex ?? 1), 0, 1));
}

/* ---------- Almacenamiento (IndexedDB) ---------- */
const DB = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('lector', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
      if (!d.objectStoreNames.contains('progress')) d.createObjectStore('progress');
      if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'id' }).createIndex('book', 'bookId');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  async function tx(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  }
  return {
    all: () => tx('meta', 'readonly', s => s.getAll()),
    get: (store, k) => tx(store, 'readonly', s => s.get(k)),
    put: (store, v, k) => tx(store, 'readwrite', s => (k === undefined ? s.put(v) : s.put(v, k))),
    async del(id) {
      for (const st of ['meta', 'files', 'progress']) await tx(st, 'readwrite', s => s.delete(id));
      for (const n of await this.notesFor(id)) await this.delNote(n.id);
    },
    notesFor: bookId => tx('notes', 'readonly', s => s.index('book').getAll(bookId)),
    allNotes: () => tx('notes', 'readonly', s => s.getAll()),
    delNote: id => tx('notes', 'readwrite', s => s.delete(id)),
  };
})();

/* ---------- ZIP (lectura mínima, usa el descompresor del navegador) ---------- */
const HAS_DEFLATE_RAW = (() => { try { new DecompressionStream('deflate-raw'); return true; } catch { return false; } })();
async function openZip(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('No es un EPUB');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const entries = new Map(), lower = new Map();
  for (let n = 0; n < count && off + 46 <= buf.length; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const nl = dv.getUint16(off + 28, true), el = dv.getUint16(off + 30, true), cl = dv.getUint16(off + 32, true);
    const name = td.decode(buf.subarray(off + 46, off + 46 + nl));
    entries.set(name, {
      method: dv.getUint16(off + 10, true),
      crc: dv.getUint32(off + 16, true),
      csize: dv.getUint32(off + 20, true),
      usize: dv.getUint32(off + 24, true),
      lho: dv.getUint32(off + 42, true),
    });
    lower.set(name.toLowerCase(), name);
    off += 46 + nl + el + cl;
  }
  const find = n => (entries.has(n) ? n : lower.get(String(n).toLowerCase()));
  async function bytes(n) {
    const k = find(n);
    if (!k) return null;
    const e = entries.get(k), l = e.lho;
    const start = l + 30 + dv.getUint16(l + 26, true) + dv.getUint16(l + 28, true);
    const raw = buf.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method !== 8) throw new Error('Compresión no soportada');
    let stream;
    if (HAS_DEFLATE_RAW) {
      stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    } else {
      // Chrome < 103: envolvemos los datos en formato gzip usando el CRC y el tamaño que guarda el ZIP.
      const head = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
      const tail = new Uint8Array(8);
      const tv = new DataView(tail.buffer);
      tv.setUint32(0, e.crc, true);
      tv.setUint32(4, e.usize, true);
      stream = new Blob([head, raw, tail]).stream().pipeThrough(new DecompressionStream('gzip'));
    }
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return {
    bytes,
    text: async n => { const b = await bytes(n); return b ? td.decode(b) : null; },
    size: n => { const k = find(n); return k ? entries.get(k).usize : 0; },
  };
}

/* ---------- EPUB ---------- */
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };
const mime = p => MIME[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const dirOf = p => p.slice(0, p.lastIndexOf('/') + 1);
function resolve(base, href) {
  try { return decodeURIComponent(new URL(href, 'http://x/' + base).pathname.slice(1)); } catch { return href; }
}
function splitHref(base, href) {
  const i = href.indexOf('#');
  const path = i < 0 ? href : href.slice(0, i);
  let hash = i < 0 ? '' : href.slice(i + 1);
  try { hash = decodeURIComponent(hash); } catch {}
  return { path: path ? resolve(base, path) : null, hash };
}
const parseXML = t => new DOMParser().parseFromString(t, 'application/xml');
const tags = (d, n) => [...d.getElementsByTagNameNS('*', n)];
const firstText = (d, n) => (tags(d, n)[0]?.textContent || '').trim().replace(/\s+/g, ' ');

async function openEpub(blob) {
  const zip = await openZip(blob);
  const cont = await zip.text('META-INF/container.xml');
  if (!cont) throw new Error('Falta container.xml');
  const opfPath = tags(parseXML(cont), 'rootfile')[0]?.getAttribute('full-path');
  const opfText = opfPath && await zip.text(opfPath);
  if (!opfText) throw new Error('Falta el OPF');
  const opf = parseXML(opfText), base = dirOf(opfPath);

  const items = new Map();
  for (const it of tags(opf, 'item')) {
    items.set(it.getAttribute('id'), {
      id: it.getAttribute('id'),
      href: resolve(base, it.getAttribute('href') || ''),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    });
  }
  const spineEl = tags(opf, 'spine')[0];
  const spine = tags(opf, 'itemref').map(r => items.get(r.getAttribute('idref'))).filter(it => it && /html|xml/.test(it.type));
  if (!spine.length) throw new Error('El libro no tiene capítulos');
  const weights = spine.map(it => Math.max(1, zip.size(it.href)));
  const total = weights.reduce((a, b) => a + b, 0);
  const cum = [];
  weights.reduce((a, w, i) => ((cum[i] = a), a + w), 0);
  const spineIdx = new Map(spine.map((it, i) => [it.href, i]));

  // Portada
  const all = [...items.values()];
  let cover = all.find(i => /cover-image/.test(i.props));
  if (!cover) {
    const m = tags(opf, 'meta').find(m => m.getAttribute('name') === 'cover');
    if (m) cover = items.get(m.getAttribute('content'));
  }
  if (!cover) cover = all.find(i => /^image\//.test(i.type) && /cover/i.test(i.id + i.href));
  if (cover && !/^image\//.test(cover.type)) cover = null;

  // Índice
  let toc = [];
  const nav = all.find(i => /\bnav\b/.test(i.props));
  if (nav) {
    const s = await zip.text(nav.href);
    if (s) {
      const d = new DOMParser().parseFromString(s, 'text/html');
      const navEl = [...d.querySelectorAll('nav')].find(n => /toc/.test(n.getAttribute('epub:type') || '')) || d.querySelector('nav');
      if (navEl) {
        toc = [...navEl.querySelectorAll('a[href]')].map(a => {
          let depth = 0;
          for (let p = a.parentElement; p && p !== navEl; p = p.parentElement) if (p.tagName === 'OL') depth++;
          return { label: a.textContent.trim().replace(/\s+/g, ' '), depth: Math.max(0, depth - 1), ...splitHref(dirOf(nav.href), a.getAttribute('href')) };
        });
      }
    }
  }
  if (!toc.length) {
    const ncx = items.get(spineEl?.getAttribute('toc')) || all.find(i => /ncx/.test(i.type));
    const s = ncx && await zip.text(ncx.href);
    if (s) {
      toc = tags(parseXML(s), 'navPoint').map(np => {
        let depth = 0;
        for (let p = np.parentNode; p && p.localName === 'navPoint'; p = p.parentNode) depth++;
        return { label: firstText(np, 'text'), depth, ...splitHref(dirOf(ncx.href), tags(np, 'content')[0]?.getAttribute('src') || '') };
      });
    }
  }
  toc = toc.map(t => ({ ...t, idx: spineIdx.get(t.path) })).filter(t => t.idx != null && t.label);

  const title = firstText(opf, 'title');
  const chapTitles = spine.map((_, i) => {
    let lbl = '';
    for (const t of toc) if (t.idx <= i) lbl = t.label;
    return lbl || title;
  });

  const urls = new Map();
  async function url(path) {
    if (urls.has(path)) return urls.get(path);
    const b = await zip.bytes(path);
    const u = b ? URL.createObjectURL(new Blob([b], { type: mime(path) })) : '';
    urls.set(path, u);
    return u;
  }

  const cache = new Map();
  async function spineChapter(i) {
    if (cache.has(i)) return cache.get(i);
    const item = spine[i];
    const src = (await zip.text(item.href)) || '';
    let doc = new DOMParser().parseFromString(src, 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length || !doc.body) doc = new DOMParser().parseFromString(src, 'text/html');
    const root = h('div', { class: 'chapter' });
    for (const n of [...(doc.body?.childNodes || [])]) root.appendChild(document.importNode(n, true));
    root.querySelectorAll('script,style,link,iframe,object,embed,form,input,button,audio,video,meta').forEach(e => e.remove());
    for (const el of root.querySelectorAll('*')) {
      for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      if (!(el instanceof SVGElement)) el.removeAttribute('style');
    }
    const dir = dirOf(item.href);
    for (const img of root.querySelectorAll('img')) {
      const s = img.getAttribute('src');
      img.removeAttribute('width'); img.removeAttribute('height'); img.removeAttribute('srcset');
      img.src = s && !/^[a-z]+:/i.test(s) ? await url(resolve(dir, s)) : '';
    }
    for (const im of root.querySelectorAll('image')) {
      const s = im.getAttribute('xlink:href') || im.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || im.getAttribute('href');
      if (s && !/^[a-z]+:/i.test(s)) {
        const u = await url(resolve(dir, s));
        im.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', u);
        im.setAttribute('href', u);
      }
    }
    for (const a of root.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      a.removeAttribute('href');
      if (/^https?:/i.test(href)) { a.dataset.ext = href; continue; }
      if (/^[a-z]+:/i.test(href)) continue;
      const t = splitHref(dir, href);
      a.dataset.target = t.path || item.href;
      if (t.hash) a.dataset.hash = t.hash;
    }
    cache.set(i, root);
    if (cache.size > 2) cache.delete(cache.keys().next().value);
    return root;
  }

  /* Secciones: los capítulos largos se parten en trozos cortos (unas 6–8 páginas) para que
     la tablet nunca tenga que acomodar un capítulo entero de 100 páginas en memoria. */
  const book = {
    zip, title, author: firstText(opf, 'creator'), spine, weights, cum, total, spineIdx, toc, chapTitles,
    coverPath: cover?.href || null, url, chapter: spineChapter, sections: null,
    close() { for (const u of urls.values()) if (u) URL.revokeObjectURL(u); urls.clear(); cache.clear(); partsCache.clear(); },
  };
  const partsCache = new Map();

  book.prepare = async function prepare() {
    if (book.sections) return;
    const key = 'lector.plan2.' + title + '|' + total;
    let plan = null;
    try { plan = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
    if (!plan || plan.length !== spine.length) {
      plan = [];
      for (const item of spine) {
        const src = (await zip.text(item.href)) || '';
        let doc = new DOMParser().parseFromString(src, 'application/xhtml+xml');
        if (doc.getElementsByTagName('parsererror').length || !doc.body) doc = new DOMParser().parseFromString(src, 'text/html');
        const body = doc.body || doc.documentElement;
        const len = (body.textContent || '').length;
        const blocks = blockNodes(containerOf(body)).length;
        plan.push({ len: Math.max(1, len), parts: clamp(Math.round(len / SECTION_CHARS), 1, Math.max(1, blocks)) });
        await sleep(0);
      }
      try { localStorage.setItem(key, JSON.stringify(plan)); } catch {}
    }
    const sections = [], firstOf = [];
    plan.forEach((p, i) => {
      firstOf[i] = sections.length;
      for (let k = 0; k < p.parts; k++) sections.push({ href: spine[i].href, spine: i, part: k, parts: p.parts, w: p.len / p.parts });
    });
    const w = sections.map(s => s.w), c = [];
    w.reduce((a, x, i) => ((c[i] = a), a + x), 0);
    book.sections = sections;
    book.spine = sections;
    book.weights = w;
    book.cum = c;
    book.total = w.reduce((a, b) => a + b, 0);
    book.firstOf = firstOf;
    book.spineIdx = new Map(spine.map((it, i) => [it.href, firstOf[i]]));
    book.toc = toc.map(t => ({ ...t, idx: firstOf[t.idx] }));
    book.chapTitles = sections.map(s => chapTitles[s.spine]);
    book.chapter = async function section(si) {
      const s = sections[si];
      if (!partsCache.has(s.spine)) {
        partsCache.set(s.spine, splitParts(await spineChapter(s.spine), s.parts));
        if (partsCache.size > 2) partsCache.delete(partsCache.keys().next().value);
      }
      return partsCache.get(s.spine)[s.part];
    };
  };
  return book;
}

const SECTION_CHARS = 14000;
// El contenedor real de los párrafos: se baja por los envoltorios que tienen un solo hijo.
function containerOf(root) {
  let c = root;
  for (;;) {
    const kids = [...c.children];
    const text = [...c.childNodes].some(n => n.nodeType === 3 && n.data.trim());
    if (kids.length === 1 && !text && kids[0].children.length > 0) c = kids[0];
    else return c;
  }
}
const blockNodes = c => [...c.childNodes].filter(n => n.nodeType === 1 || (n.nodeType === 3 && n.data.trim()));
function splitParts(root, n) {
  if (n <= 1) return [root];
  const cont = containerOf(root);
  const nodes = blockNodes(cont);
  const lens = nodes.map(x => (x.textContent || '').length + 40);
  const goal = lens.reduce((a, b) => a + b, 0) / n;
  const groups = [[]];
  let acc = 0;
  nodes.forEach((x, i) => {
    if (acc >= goal * groups.length && groups.length < n && groups[groups.length - 1].length) groups.push([]);
    groups[groups.length - 1].push(x);
    acc += lens[i];
  });
  while (groups.length < n) groups.push([]);
  return groups.map(g => {
    const part = h('div', { class: 'chapter' });
    const holder = cont === root ? part : part.appendChild(cont.cloneNode(false));
    for (const x of g) holder.appendChild(x.cloneNode(true));
    return part;
  });
}

/* ---------- Motor de lectura ---------- */
const bookEl = $('#book');
const readerEl = $('#reader');
const R = { book: null, id: null, chap: 0, page: 0, pages: 1, busy: false, stride: 600, pc: new Map(), front: null, back: null, notes: [], counts: null, meta: null, secTitle: new Map() };
// Título que se muestra arriba: el encabezado de la sección, o el último visto antes.
function sectionTitle(i) {
  for (let k = i; k >= 0 && k > i - 40; k--) if (R.secTitle.has(k)) return R.secTitle.get(k);
  return R.book.chapTitles[i] || R.book.title;
}
const hasSelection = () => { const s = window.getSelection(); return !!(s && !s.isCollapsed && s.toString().trim()); };

function makeLayer() {
  const el = h('div', { class: 'layer' },
    h('div', { class: 'tex' }),
    h('div', { class: 'rhead' }),
    h('div', { class: 'clip' }, h('div', { class: 'flow' })),
    h('div', { class: 'pinfo' }),
    h('div', { class: 'shade' }));
  return { el, flow: $('.flow', el), head: $('.rhead', el), info: $('.pinfo', el), shade: $('.shade', el), chap: -1, page: 0 };
}
R.back = makeLayer();
R.front = makeLayer();
bookEl.append(R.back.el, R.front.el);
function resetZ() {
  for (const L of [R.front, R.back]) { L.el.style.transition = 'none'; L.el.style.transform = ''; L.shade.style.transition = 'none'; L.shade.style.opacity = 0; }
  R.front.el.style.zIndex = 2;
  R.back.el.style.zIndex = 1;
}
resetZ();

function layout() {
  const W = bookEl.clientWidth, H = bookEl.clientHeight;
  let mx = Math.max(18, Math.round(W * ({ s: 0.045, m: 0.075, l: 0.115 }[S.margin] || 0.075)));
  const maxw = Math.round(S.fs * 33);
  if (W - 2 * mx > maxw) mx = Math.floor((W - maxw) / 2);
  const mt = Math.round(Math.max(50, H * 0.065)), mb = Math.round(Math.max(54, H * 0.075));
  const pw = W - 2 * mx, ph = H - mt - mb, gap = 2 * mx;
  const st = bookEl.style;
  st.setProperty('--mx', mx + 'px');
  st.setProperty('--mt', mt + 'px');
  st.setProperty('--mb', mb + 'px');
  st.setProperty('--pw', pw + 'px');
  st.setProperty('--ph', ph + 'px');
  st.setProperty('--gap', gap + 'px');
  st.setProperty('--rf', S.font === 'sans' ? 'var(--sans)' : 'var(--serif)');
  st.setProperty('--fs', S.fs + 'px');
  st.setProperty('--lh', S.lh);
  R.stride = pw + gap;
  R.pc.clear();
}

async function fillLayer(L, chap) {
  if (L.chap === chap) return;
  let node;
  try { node = (await R.book.chapter(chap)).cloneNode(true); }
  catch (e) { console.error(e); node = h('p', {}, 'No se pudo mostrar esta parte del libro.'); }
  L.flow.replaceChildren(node, h('span', { class: 'end' }));
  for (const n of R.notes) if (n.chap === chap) applyHl(node, n);
  L.chap = chap;
  const hd = node.querySelector && node.querySelector('h1,h2,h3');
  if (hd && hd.textContent.trim()) R.secTitle.set(chap, hd.textContent.trim().replace(/\s+/g, ' '));
  L.head.textContent = sectionTitle(chap);
  const imgs = [...L.flow.querySelectorAll('img')].filter(i => !i.complete);
  if (imgs.length) await Promise.race([Promise.all(imgs.map(i => new Promise(r => { i.onload = i.onerror = r; }))), sleep(1500)]);
}

function pagesOf(L) {
  if (R.pc.has(L.chap)) return R.pc.get(L.chap);
  const end = $('.end', L.flow);
  const x = end.getBoundingClientRect().left - L.flow.getBoundingClientRect().left;
  const n = Math.max(1, Math.floor((x + 1) / R.stride) + 1);
  R.pc.set(L.chap, n);
  return n;
}

function pctAt(chap, page, pages) {
  const b = R.book;
  return clamp((b.cum[chap] + b.weights[chap] * (page + 1) / pages) / b.total, 0, 1);
}

function showPage(L, page) {
  const n = pagesOf(L);
  L.page = clamp(page, 0, n - 1);
  L.flow.style.transform = `translateX(${-L.page * R.stride}px)`;
  const g = globalPage(L.chap, L.page);
  L.info.textContent = g
    ? `${g.n.toLocaleString('es')} de ${g.total.toLocaleString('es')}`
    : `${L.page + 1} de ${n}  ·  ${Math.round(pctAt(L.chap, L.page, n) * 100)}%`;
}

/* ---------- Números de página de todo el libro ---------- */
// Se cuentan las páginas de cada capítulo en segundo plano, con la letra y el tamaño actuales,
// y se guardan para no volver a contarlas mientras no cambie el diseño.
const layoutSig = () => [bookEl.clientWidth, bookEl.clientHeight, S.fs, S.font, S.lh, S.margin].join('|');
function countsReady() { return R.counts && R.counts.every(c => c != null); }
function globalPage(chap, page) {
  if (!countsReady()) return null;
  let start = 0;
  for (let i = 0; i < chap; i++) start += R.counts[i];
  return { n: start + page + 1, total: R.counts.reduce((a, b) => a + b, 0) };
}
function locatePage(n) {
  let left = n - 1;
  for (let i = 0; i < R.counts.length; i++) {
    if (left < R.counts[i]) return { chap: i, page: left };
    left -= R.counts[i];
  }
  const last = R.counts.length - 1;
  return { chap: last, page: R.counts[last] - 1 };
}
let measureToken = 0;
async function startMeasure() {
  const token = ++measureToken, id = R.id, sig = layoutSig();
  const key = 'lector.paginas2.' + id;
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (saved && saved.sig === sig && saved.counts.length === R.book.spine.length) { R.counts = saved.counts; refreshPageInfo(); return; }
  } catch {}
  R.counts = R.book.spine.map((_, i) => (R.pc.has(i) ? R.pc.get(i) : null));
  const M = makeLayer();
  M.el.style.visibility = 'hidden';
  M.el.style.zIndex = 0;
  bookEl.append(M.el);
  try {
    for (let i = 0; i < R.counts.length; i++) {
      if (token !== measureToken || R.id !== id || !R.book) return;
      if (R.counts[i] == null) {
        await fillLayer(M, i);
        if (token !== measureToken || !R.book) return;
        R.counts[i] = pagesOf(M);
        M.flow.replaceChildren();
        M.chap = -1;
      }
      await sleep(150);
    }
    try { localStorage.setItem(key, JSON.stringify({ sig, counts: R.counts })); } catch {}
    refreshPageInfo();
  } finally { M.el.remove(); }
}
function refreshPageInfo() {
  for (const L of [R.front, R.back]) if (L.chap >= 0) showPage(L, L.page);
  updateUI();
}

/* ---------- Subrayados ---------- */
function textNodes(root) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out = [];
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n);
  return out;
}
// Posición de la selección como caracteres desde el inicio del capítulo (no depende del tamaño de letra).
function rangeOffsets(root, range) {
  const pre = document.createRange();
  pre.selectNodeContents(root);
  pre.setEnd(range.startContainer, range.startOffset);
  const start = pre.toString().length;
  return { start, end: start + range.toString().length };
}
function applyHl(root, note) {
  let pos = 0;
  for (const t of textNodes(root)) {
    const len = t.data.length;
    const a = Math.max(note.start, pos), b = Math.min(note.end, pos + len);
    if (a < b) {
      let mid = t;
      if (a > pos) mid = t.splitText(a - pos);
      if (b - a < mid.data.length) mid.splitText(b - a);
      const m = h('mark', { class: 'hl' + (note.note ? ' has-note' : ''), 'data-hl': note.id });
      mid.parentNode.insertBefore(m, mid);
      m.appendChild(mid);
    }
    pos += len;
    if (pos >= note.end) break;
  }
}

async function jump(chap, spec = {}) {
  chap = clamp(chap, 0, R.book.spine.length - 1);
  const L = R.front;
  await fillLayer(L, chap);
  const n = pagesOf(L);
  let p = 0;
  const pageOf = el => Math.floor((el.getBoundingClientRect().left - L.flow.getBoundingClientRect().left + 1) / R.stride);
  if (spec.last) p = n - 1;
  else if (spec.page != null) p = spec.page;
  else if (spec.frac != null) p = Math.floor(spec.frac * n + 1e-6);
  else if (spec.hl) {
    const el = L.flow.querySelector(`mark[data-hl="${CSS.escape(spec.hl)}"]`);
    if (el) p = pageOf(el);
  } else if (spec.hash) {
    const el = L.flow.querySelector('#' + CSS.escape(spec.hash)) || L.flow.querySelector(`[name="${CSS.escape(spec.hash)}"]`);
    if (el) p = pageOf(el);
  }
  showPage(L, p);
  R.chap = chap; R.page = L.page; R.pages = n;
  updateUI();
  saveProgress();
  prefetchAhead();
}

function target(dir) {
  const c = R.chap, p = R.page + dir;
  if (p >= R.pages) return c + 1 < R.book.spine.length ? { c: c + 1, p: 0 } : null;
  if (p < 0) return c > 0 ? { c: c - 1, p: -1 } : null;
  return { c, p };
}

async function prepare(dir) {
  const t = target(dir);
  if (!t) { toast(dir > 0 ? 'Fin del libro' : 'Estás al principio'); return null; }
  const L = R.back;
  await fillLayer(L, t.c);
  const n = pagesOf(L);
  showPage(L, t.p < 0 ? n - 1 : t.p);
  if (dir < 0) { L.el.style.transition = 'none'; L.el.style.transform = S.turn === 'hoja' ? 'rotateY(-100deg)' : 'translateX(-100%)'; L.el.style.zIndex = 3; }
  void L.el.offsetWidth;
  return { c: t.c, p: L.page, n };
}

// prog: 0 = sin empezar, 1 = página pasada
function setProgress(dir, prog) {
  const turning = dir > 0 ? R.front : R.back, under = dir > 0 ? R.back : R.front;
  const lift = dir > 0 ? prog : 1 - prog;
  if (S.turn === 'hoja') {
    turning.el.style.transform = `rotateY(${-100 * lift}deg)`;
    turning.shade.style.opacity = (Math.sin(lift * Math.PI / 2) * 0.7).toFixed(3);
    under.shade.style.opacity = ((1 - lift) * 0.35 * (lift > 0 ? 1 : 0)).toFixed(3);
  } else {
    // Deslizar (o instantáneo): la hoja se corre hacia la izquierda, sin 3D ni sombras.
    turning.el.style.transform = `translateX(${(-100 * lift).toFixed(2)}%)`;
  }
}

async function finish(dir, t, complete, from = 0) {
  const to = complete ? 1 : 0;
  const base = S.turn === 'nada' ? 0 : S.turn === 'deslizar' ? 300 : 520;
  const dur = base ? Math.round(Math.max(120, base * Math.abs(to - from))) : 0;
  for (const L of [R.front, R.back]) {
    L.el.style.transition = `transform ${dur}ms cubic-bezier(.32,.62,.28,1)`;
    L.shade.style.transition = `opacity ${dur}ms ease`;
  }
  setProgress(dir, to);
  await sleep(dur + 30);
  if (complete) {
    [R.front, R.back] = [R.back, R.front];
    R.chap = t.c; R.page = t.p; R.pages = t.n;
    updateUI();
    saveProgress();
  }
  resetZ();
  prefetchAhead();
}

// Deja armada la página siguiente debajo de la actual, para que el próximo giro empiece al instante.
let aheadT;
function prefetchAhead() {
  clearTimeout(aheadT);
  aheadT = setTimeout(async () => {
    if (!R.book || R.busy || drag) return;
    const t = target(1);
    if (!t) return;
    R.busy = true;
    try {
      await fillLayer(R.back, t.c);
      showPage(R.back, t.p < 0 ? pagesOf(R.back) - 1 : t.p);
    } finally { R.busy = false; }
  }, 250);
}

async function turn(dir) {
  if (R.busy || !R.book) return;
  R.busy = true;
  try {
    const t = await prepare(dir);
    if (t) await finish(dir, t, true, 0);
  } finally { R.busy = false; }
}

/* Gestos: arrastrar para pasar página, tocar los bordes, tocar el centro para el menú */
let drag = null;
bookEl.addEventListener('pointerdown', e => {
  if (!R.book || R.busy || e.button > 0) return;
  drag = { x: e.clientX, y: e.clientY, t: performance.now(), dir: 0, prog: 0, id: e.pointerId, tgt: null };
});
bookEl.addEventListener('pointermove', e => {
  const d = drag;
  if (!d || e.pointerId !== d.id) return;
  const dx = e.clientX - d.x, dy = e.clientY - d.y;
  if (!d.dir) {
    if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
    // Mantener presionado selecciona texto: en ese caso no se pasa la página.
    if (hasSelection() || performance.now() - d.t > 450) { drag = null; return; }
    if (readerEl.classList.contains('ui')) toggleUI(false);
    d.dir = dx < 0 ? 1 : -1;
    window.getSelection()?.removeAllRanges();
    R.busy = true;
    try { bookEl.setPointerCapture(e.pointerId); } catch {}
    d.ready = prepare(d.dir).then(t => (d.tgt = t));
  }
  if (d.tgt) {
    d.prog = clamp((-dx * d.dir) / bookEl.clientWidth * 1.35, 0, 1);
    setProgress(d.dir, d.prog);
  }
});
async function endDrag(e) {
  const d = drag;
  if (!d || e.pointerId !== d.id) return;
  drag = null;
  if (!d.dir) {
    const long = performance.now() - d.t > 450;
    if (e.type === 'pointerup' && !long && Math.abs(e.clientY - d.y) < 12) tap(e);
    return;
  }
  const t = await d.ready;
  if (!t) { resetZ(); R.busy = false; return; }
  const v = (e.clientX - d.x) / Math.max(1, performance.now() - d.t);
  const complete = e.type === 'pointerup' && (d.prog > 0.28 || -v * d.dir > 0.45);
  await finish(d.dir, t, complete, d.prog);
  R.busy = false;
}
bookEl.addEventListener('pointerup', endDrag);
bookEl.addEventListener('pointercancel', endDrag);

function tap(e) {
  if (hasSelection()) { window.getSelection().removeAllRanges(); return; }
  if (readerEl.classList.contains('ui')) { toggleUI(false); return; }
  const mark = e.target.closest?.('mark.hl');
  if (mark) { noteSheet(mark.dataset.hl); return; }
  const a = e.target.closest?.('[data-target],[data-ext]');
  if (a) { followLink(a); return; }
  const x = (e.clientX - bookEl.getBoundingClientRect().left) / bookEl.clientWidth;
  if (x < 0.3) turn(-1);
  else if (x > 0.7) turn(1);
  else toggleUI(true);
}

// Un ancla puede caer en cualquier sección del mismo capítulo: se busca en cuál está.
async function sectionFor(idx, hash) {
  if (!hash) return idx;
  const href = R.book.sections[idx]?.href;
  for (let s = idx; s < R.book.sections.length && R.book.sections[s].href === href; s++) {
    const frag = await R.book.chapter(s);
    if (frag.querySelector('#' + CSS.escape(hash)) || frag.querySelector(`[name="${CSS.escape(hash)}"]`)) return s;
  }
  return idx;
}

function followLink(a) {
  if (a.dataset.ext) { window.open(a.dataset.ext, '_blank', 'noopener'); return; }
  const idx = R.book.spineIdx.get(a.dataset.target);
  if (idx != null) sectionFor(idx, a.dataset.hash).then(s => jump(s, { hash: a.dataset.hash }));
}

document.addEventListener('keydown', e => {
  if (!R.book || readerEl.hidden || !$('#sheet').hidden) { if (e.key === 'Escape') closeSheet(); return; }
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); turn(1); }
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); turn(-1); }
  else if (e.key === 'Escape') history.back();
});

/* Interfaz del lector */
function toggleUI(on) { readerEl.classList.toggle('ui', on); }

function updateUI() {
  if (!R.book) return;
  const pct = pctAt(R.chap, R.page, R.pages);
  const g = globalPage(R.chap, R.page);
  $('#seek').value = g ? Math.round((g.n - 1) / Math.max(1, g.total - 1) * 1000) : Math.round(pct * 1000);
  $('#rChap').textContent = sectionTitle(R.chap);
  $('#rPct').textContent = g ? `Pág. ${g.n.toLocaleString('es')} de ${g.total.toLocaleString('es')} ›` : `${Math.round(pct * 100)}% · Ir a… ›`;
}

function chapAt(pct) {
  const b = R.book, x = pct * b.total;
  let i = 0;
  while (i + 1 < b.spine.length && b.cum[i + 1] <= x) i++;
  return { i, frac: clamp((x - b.cum[i]) / b.weights[i], 0, 0.999) };
}
function seekTarget(v) {
  if (countsReady()) {
    const total = R.counts.reduce((a, b) => a + b, 0);
    const n = 1 + Math.round(v / 1000 * (total - 1));
    const { chap, page } = locatePage(n);
    return { chap, spec: { page }, label: `Pág. ${n.toLocaleString('es')} de ${total.toLocaleString('es')}` };
  }
  const { i, frac } = chapAt(v / 1000);
  return { chap: i, spec: { frac }, label: `${Math.round(v / 10)}%` };
}
$('#seek').addEventListener('input', e => {
  const t = seekTarget(Number(e.target.value));
  $('#rChap').textContent = R.book.chapTitles[t.chap] || '';
  $('#rPct').textContent = t.label;
});
$('#seek').addEventListener('change', async e => {
  if (R.busy) return;
  const t = seekTarget(Number(e.target.value));
  R.busy = true;
  try { await jump(t.chap, t.spec); } finally { R.busy = false; }
});
$('#rPct').addEventListener('click', goToSheet);

async function goToPage(n) {
  if (R.busy) return;
  const { chap, page } = locatePage(n);
  R.busy = true;
  try { await jump(chap, { page }); } finally { R.busy = false; }
}
function goToSheet() {
  openSheet(c => {
    const ready = countsReady();
    const g = globalPage(R.chap, R.page);
    const total = ready ? R.counts.reduce((a, b) => a + b, 0) : 100;
    const input = h('input', { type: 'number', inputmode: 'numeric', min: '1', max: String(total), placeholder: ready ? `1 – ${total.toLocaleString('es')}` : '0 – 100', value: '' });
    const go = async () => {
      const v = Math.round(Number(input.value));
      if (!input.value || Number.isNaN(v)) { input.focus(); return; }
      closeSheet(); toggleUI(false);
      if (ready) await goToPage(clamp(v, 1, total));
      else {
        const { i, frac } = chapAt(clamp(v, 0, 100) / 100);
        if (R.busy) return;
        R.busy = true;
        try { await jump(i, { frac }); } finally { R.busy = false; }
      }
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    c.append(
      h('h2', {}, ready ? 'Ir a la página' : 'Ir a una parte del libro'),
      h('p', { class: 'muted', style: 'margin:-8px 0 14px' }, ready
        ? `Estás en la página ${g.n.toLocaleString('es')} de ${total.toLocaleString('es')}.`
        : 'Todavía estoy contando las páginas de este libro. Mientras tanto, puedes ir a un porcentaje.'),
      h('div', { class: 'search' }, input, h('button', { class: 'btn primary', onclick: go }, 'Ir')),
    );
    setTimeout(() => input.focus(), 60);
  });
}

let rlT;
function scheduleRelayout() { clearTimeout(rlT); rlT = setTimeout(relayout, 140); }
async function relayout() {
  if (!R.book) return;
  if (R.busy) { scheduleRelayout(); return; }
  R.busy = true;
  try {
    const frac = R.page / R.pages;
    layout();
    R.counts = null;
    R.back.chap = -1;
    R.back.flow.replaceChildren();
    R.front.chap = -1;
    await jump(R.chap, { frac });
  } finally { R.busy = false; }
  startMeasure();
}
new ResizeObserver(scheduleRelayout).observe(bookEl);
document.fonts?.addEventListener?.('loadingdone', scheduleRelayout);

/* Progreso */
let saveT, pending = null;
function saveProgress() {
  if (!R.book) return;
  pending = { id: R.id, chap: R.chap, frac: R.page / R.pages, pct: pctAt(R.chap, R.page, R.pages) };
  clearTimeout(saveT);
  saveT = setTimeout(flushProgress, 400);
}
async function flushProgress() {
  clearTimeout(saveT);
  const p = pending;
  pending = null;
  if (!p) return;
  try {
    await DB.put('progress', { chap: p.chap, frac: p.frac, v: 2 }, p.id);
    const m = await DB.get('meta', p.id);
    if (m) { m.pct = p.pct; m.opened = Date.now(); await DB.put('meta', m); }
  } catch (e) { console.error(e); }
}

/* Pantalla encendida mientras lees */
let wakeLock = null;
async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && R.book) keepAwake();
  else flushProgress();
});

/* Abrir y cerrar libros */
async function openBook(id, goal) {
  if (R.book) return;
  // Pantalla completa al leer (abrir un libro siempre viene de un toque).
  try { document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })?.catch?.(() => {}); } catch {}
  try {
    const [blob, meta] = await Promise.all([DB.get('files', id), DB.get('meta', id)]);
    if (!blob) throw new Error('Archivo no encontrado');
    R.book = await openEpub(blob);
    await R.book.prepare();
    R.secTitle = new Map();
    R.id = id;
    R.meta = meta;
    R.counts = null;
    R.notes = await DB.notesFor(id).catch(() => []);
    $('#rTitle').textContent = meta?.title || R.book.title;
    $('#library').hidden = true;
    readerEl.hidden = false;
    toggleUI(false);
    for (const L of [R.front, R.back]) { L.chap = -1; L.flow.replaceChildren(); }
    resetZ();
    layout();
    let pr = await DB.get('progress', id);
    if (!pr || pr.v !== 2) pr = { chap: 0, frac: 0 }; // progreso guardado con el formato anterior
    R.busy = true;
    try { await (goal ? jump(goal.chap, goal.spec) : jump(pr.chap, { frac: pr.frac })); } finally { R.busy = false; }
    history.pushState({ reading: id }, '');
    keepAwake();
    // Las páginas se cuentan un rato después, para no competir con la apertura del libro.
    setTimeout(() => { if (R.id === id && R.book) startMeasure(); }, 2500);
  } catch (e) {
    console.error(e);
    R.book?.close();
    R.book = null;
    readerEl.hidden = true;
    $('#library').hidden = false;
    toast('No se pudo abrir este libro');
  }
}

async function closeBook() {
  if (!R.book) return;
  measureToken++;
  hideSelbar();
  await flushProgress();
  R.book.close();
  R.book = null;
  R.notes = [];
  R.counts = null;
  closeSheet();
  for (const L of [R.front, R.back]) { L.chap = -1; L.flow.replaceChildren(); }
  try { await wakeLock?.release(); } catch {}
  wakeLock = null;
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  readerEl.hidden = true;
  $('#library').hidden = false;
  renderLibrary();
}
window.addEventListener('popstate', () => { if (R.book) closeBook(); });
$('#btnBack').addEventListener('click', () => history.back());

/* ---------- Hojas (índice, ajustes, libros gratis) ---------- */
function openSheet(build) {
  const c = $('#sheetCard');
  c.replaceChildren();
  build(c);
  $('#sheet').hidden = false;
}
function closeSheet() { $('#sheet').hidden = true; }
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });

$('#btnToc').addEventListener('click', () => openSheet(c => {
  const b = R.book;
  const list = b.toc.length ? b.toc : b.spine.map((_, i) => ({ label: `Parte ${i + 1}`, idx: i, depth: 0 }));
  let cur = -1;
  list.forEach((t, k) => { if (t.idx <= R.chap) cur = k; });
  c.append(h('h2', {}, 'Índice'), h('div', { class: 'toc' }, list.map((t, k) =>
    h('a', {
      class: k === cur ? 'cur' : null,
      style: `padding-left:${4 + t.depth * 18}px`,
      onclick: async () => {
        closeSheet(); toggleUI(false);
        if (R.busy) return;
        R.busy = true;
        try { await jump(await sectionFor(t.idx, t.hash), { hash: t.hash }); } finally { R.busy = false; }
      },
    }, t.label))));
  setTimeout(() => $('.toc .cur', c)?.scrollIntoView({ block: 'center' }), 30);
}));

function setOpt(k, v) {
  S[k] = v;
  saveSettings();
  applyTheme();
  settingsSheet();
  if (k !== 'theme') scheduleRelayout();
}
function seg(key, opts, swatch) {
  return h('div', { class: 'seg' }, opts.map(([v, label, bg, fg]) =>
    h('button', {
      class: S[key] === v ? 'on' : null,
      'data-swatch': swatch ? '' : null,
      style: swatch ? `--sw:${bg};--swi:${fg}` : null,
      onclick: () => setOpt(key, v),
    }, label)));
}
function settingsSheet() {
  openSheet(c => c.append(
    h('h2', {}, 'Lectura'),
    h('div', { class: 'row' }, h('label', {}, 'Tema'),
      seg('theme', [['papel', 'Papel', '#fbf7ef', '#2b2620'], ['sepia', 'Sepia', '#f3e6c9', '#4a3b28'], ['noche', 'Noche', '#1c1a17', '#d6cdbf']], true)),
    h('div', { class: 'row' }, h('label', {}, `Atenuar la página · ${Math.round(S.dim * 100)}%`),
      h('input', {
        type: 'range', min: '0', max: '0.7', step: '0.05', value: String(S.dim), 'aria-label': 'Atenuar la página',
        oninput: e => { S.dim = Number(e.target.value); applyTheme(); e.target.previousSibling.textContent = `Atenuar la página · ${Math.round(S.dim * 100)}%`; },
        onchange: () => saveSettings(),
      })),
    h('div', { class: 'row' }, h('label', {}, `Textura del papel · ${Math.round(S.tex * 100)}%`),
      h('input', {
        type: 'range', min: '0', max: '1', step: '0.1', value: String(S.tex), 'aria-label': 'Textura del papel',
        oninput: e => { S.tex = Number(e.target.value); applyTheme(); e.target.previousSibling.textContent = `Textura del papel · ${Math.round(S.tex * 100)}%`; },
        onchange: () => saveSettings(),
      })),
    h('div', { class: 'row' }, h('label', {}, 'Tamaño de letra'),
      h('div', { class: 'stepper' },
        h('button', { onclick: () => setOpt('fs', Math.max(14, S.fs - 1)), 'aria-label': 'Letra más pequeña' }, 'A'),
        h('output', {}, String(S.fs)),
        h('button', { onclick: () => setOpt('fs', Math.min(34, S.fs + 1)), 'aria-label': 'Letra más grande' }, 'A'))),
    h('div', { class: 'row' }, h('label', {}, 'Pasar página'), seg('turn', [['hoja', 'Hoja'], ['deslizar', 'Deslizar'], ['nada', 'Instantáneo']])),
    h('div', { class: 'row' }, h('label', {}, 'Tipo de letra'), seg('font', [['serif', 'Literata'], ['sans', 'Inter']])),
    h('div', { class: 'row' }, h('label', {}, 'Interlineado'), seg('lh', [[1.4, 'Compacto'], [1.6, 'Normal'], [1.85, 'Amplio']])),
    h('div', { class: 'row' }, h('label', {}, 'Márgenes'), seg('margin', [['s', 'Estrechos'], ['m', 'Normales'], ['l', 'Anchos']])),
  ));
}
$('#btnSettings').addEventListener('click', settingsSheet);

/* Libros gratis: búsqueda en Project Gutenberg (vía Gutendex) */
const LANGS = [['es', 'Español'], ['en', 'Inglés'], ['fr', 'Francés'], ['pt', 'Portugués']];
function freeSheet() {
  openSheet(c => {
    const input = h('input', { type: 'search', placeholder: 'Título o autor…', enterkeyhint: 'search', value: '' });
    const results = h('div', { class: 'results' });
    const langs = h('div', { class: 'langs' });
    const drawLangs = () => langs.replaceChildren(...LANGS.map(([k, l]) =>
      h('button', { class: 'chip' + (S.lang === k ? ' on' : ''), onclick: () => { S.lang = k; saveSettings(); drawLangs(); search(); } }, l)));
    drawLangs();
    let seq = 0;
    async function search() {
      const my = ++seq;
      const q = input.value.trim();
      results.replaceChildren(h('p', { class: 'muted' }, q ? 'Buscando…' : 'Cargando los más leídos…'));
      try {
        const u = new URL('https://gutendex.com/books/');
        u.searchParams.set('languages', S.lang);
        if (q) u.searchParams.set('search', q);
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 12000);
        const data = await fetch(u, { signal: ctl.signal }).then(r => r.json());
        clearTimeout(to);
        if (my !== seq) return;
        const books = (data.results || []).filter(b => b.formats?.['application/epub+zip']);
        results.replaceChildren(...(books.length ? books.slice(0, 30).map(resultRow)
          : [h('p', { class: 'muted' }, 'No encontré libros con esa búsqueda.')]));
      } catch {
        if (my !== seq) return;
        const site = `https://www.gutenberg.org/ebooks/search/?query=${encodeURIComponent(q)}&submit_search=Buscar` + (q ? '' : `&languages=${S.lang}`);
        results.replaceChildren(
          h('p', { class: 'muted' }, 'El buscador no responde ahora. Puedes buscar directo en la web de Project Gutenberg: elige un libro, toca “EPUB3” para descargarlo y después añádelo con “Añadir libro”.'),
          h('div', { class: 'actions' },
            h('button', { class: 'btn', onclick: search }, 'Reintentar'),
            h('a', { class: 'btn primary', href: q ? site : `https://www.gutenberg.org/browse/languages/${S.lang}`, target: '_blank', rel: 'noopener' }, 'Abrir Project Gutenberg')));
      }
    }
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { input.blur(); search(); } });
    c.append(
      h('h2', {}, 'Libros gratis'),
      h('p', { class: 'muted', style: 'margin:-8px 0 14px' }, 'Clásicos de dominio público de Project Gutenberg. Descárgalos antes del viaje y luego se leen sin internet.'),
      h('div', { class: 'search' }, input, h('button', { class: 'btn primary', onclick: search }, 'Buscar')),
      langs, results,
      h('h3', { class: 'section-title', style: 'margin-top:26px' }, 'Otras fuentes'),
      h('div', { class: 'links' },
        h('a', { href: 'https://standardebooks.org/ebooks', target: '_blank', rel: 'noopener' }, h('b', {}, 'Standard Ebooks'), h('span', {}, 'Clásicos en inglés con ediciones muy cuidadas')),
        h('a', { href: 'https://es.wikisource.org', target: '_blank', rel: 'noopener' }, h('b', {}, 'Wikisource en español'), h('span', {}, 'Obras clásicas; usa la opción de descargar en EPUB'))),
      h('p', { class: 'muted' }, 'De otras páginas: descarga el EPUB, vuelve aquí, toca “Añadir libro” y elígelo en Descargas.'),
    );
    search();
  });
}
function resultRow(b) {
  const authors = (b.authors || []).map(a => a.name.split(', ').reverse().join(' ')).join(', ');
  const epub = b.formats['application/epub+zip'];
  const img = b.formats['image/jpeg'];
  const btn = h('button', { class: 'btn' }, 'Descargar');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Bajando…';
    try {
      const r = await fetch(epub);
      if (!r.ok) throw new Error(r.status);
      const blob = await r.blob();
      await importBlob(blob, `${b.title}.epub`, { title: b.title, author: authors });
      btn.textContent = 'Listo ✓';
      renderLibrary();
    } catch {
      // Si la descarga directa no está permitida, la abrimos en el navegador.
      window.open(epub, '_blank', 'noopener');
      toast('Se abrió la descarga. Después tócalo en “Añadir libro”.', 4500);
      btn.textContent = 'Descargar';
      btn.disabled = false;
    }
  });
  return h('div', { class: 'res' },
    img ? h('img', { src: img, alt: '', loading: 'lazy' }) : h('span', { class: 'ph' }),
    h('div', {}, h('b', {}, b.title), h('span', {}, authors)),
    btn);
}
$('#btnFree').addEventListener('click', freeSheet);
$('#btnFree2').addEventListener('click', freeSheet);

/* ---------- Frases: subrayar, anotar y repasar ---------- */
const selbar = $('#selbar');
function hideSelbar() { selbar.hidden = true; }
function selectionInPage() {
  const s = window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount || readerEl.hidden || !R.book) return null;
  const range = s.getRangeAt(0);
  const root = $('.chapter', R.front.flow);
  if (!root || !root.contains(range.commonAncestorContainer)) return null;
  const text = range.toString().replace(/\s+/g, ' ').trim();
  return text ? { range, root, text } : null;
}
let selT;
document.addEventListener('selectionchange', () => {
  clearTimeout(selT);
  selT = setTimeout(() => { selbar.hidden = !selectionInPage(); }, 120);
});

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text;
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast('Copiado');
}

async function saveSelection(withNote) {
  const sel = selectionInPage();
  if (!sel) return;
  let { start, end } = rangeOffsets(sel.root, sel.range);
  // Completa palabras cortadas al principio o al final de la selección.
  const full = sel.root.textContent, isWord = ch => /[\p{L}\p{N}]/u.test(ch || '');
  while (start > 0 && isWord(full[start - 1]) && isWord(full[start])) start--;
  while (end < full.length && isWord(full[end]) && isWord(full[end - 1])) end++;
  while (start < end && /\s/.test(full[start])) start++;
  while (end > start && /\s/.test(full[end - 1])) end--;
  sel.text = full.slice(start, end).replace(/\s+/g, ' ');
  const note = {
    id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    bookId: R.id, bookTitle: R.meta?.title || R.book.title, author: R.meta?.author || R.book.author,
    chap: R.chap, start, end, text: sel.text.slice(0, 2000), note: '',
    pct: pctAt(R.chap, R.page, R.pages), created: Date.now(),
  };
  await DB.put('notes', note);
  R.notes.push(note);
  window.getSelection().removeAllRanges();
  hideSelbar();
  applyHl(sel.root, note);
  R.back.chap = -1; // la otra cara de la hoja se vuelve a armar con el subrayado
  if (withNote) noteSheet(note.id, true); else toast('Frase guardada en “Mis frases”');
}
selbar.addEventListener('pointerdown', e => e.preventDefault()); // no perder la selección al tocar la barra
selbar.addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (act === 'hl') saveSelection(false);
  else if (act === 'note') saveSelection(true);
  else if (act === 'copy') { const s = selectionInPage(); if (s) copyText(s.text); }
});

async function refreshMarks(note) {
  // Redibuja el capítulo visible para reflejar cambios en un subrayado.
  if (R.front.chap === note.chap) {
    const page = R.front.page;
    R.front.chap = -1;
    await fillLayer(R.front, note.chap);
    showPage(R.front, page);
  }
  R.back.chap = -1;
}

function noteSheet(id, fresh) {
  const note = R.notes.find(n => n.id === id);
  if (!note) return;
  openSheet(c => {
    const ta = h('textarea', { class: 'note-input', rows: '4', placeholder: 'Escribe lo que te hizo pensar esta frase…' });
    ta.value = note.note || '';
    c.append(
      h('h2', {}, fresh ? 'Nueva nota' : 'Tu frase'),
      h('blockquote', { class: 'quote' }, note.text),
      ta,
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn', onclick: async () => {
            await DB.delNote(note.id);
            R.notes = R.notes.filter(n => n.id !== note.id);
            closeSheet(); await refreshMarks(note); toast('Subrayado borrado');
          },
        }, 'Borrar'),
        h('button', { class: 'btn', onclick: () => copyText(note.text + (note.note ? `\n\n— ${note.note}` : '')) }, 'Copiar'),
        h('button', {
          class: 'btn primary', onclick: async () => {
            note.note = ta.value.trim();
            await DB.put('notes', note);
            closeSheet(); await refreshMarks(note); toast('Guardado');
          },
        }, 'Guardar')),
    );
    if (fresh) setTimeout(() => ta.focus(), 80);
  });
}

function noteRow(n, onOpen) {
  return h('div', { class: 'note-item' },
    h('button', { class: 'note-open', onclick: onOpen },
      h('q', {}, n.text.length > 280 ? n.text.slice(0, 280) + '…' : n.text),
      n.note ? h('span', { class: 'note-text' }, n.note) : null,
      h('span', { class: 'meta' }, `${Math.round((n.pct || 0) * 100)}% del libro · ${new Date(n.created).toLocaleDateString('es')}`)));
}
const notesAsText = list => list.map(n => `“${n.text}”${n.note ? `\n   ${n.note}` : ''}\n   — ${n.bookTitle}${n.author ? ', ' + n.author : ''}`).join('\n\n');

function bookNotesSheet() {
  openSheet(c => {
    const list = [...R.notes].sort((a, b) => a.chap - b.chap || a.start - b.start);
    c.append(h('h2', {}, 'Mis frases de este libro'));
    if (!list.length) {
      c.append(h('p', { class: 'muted' }, 'Todavía no subrayaste nada. Mantén el dedo sobre una palabra, estira la selección hasta donde quieras y toca “Subrayar” o “Nota”.'));
      return;
    }
    c.append(h('div', { class: 'notes' }, list.map(n => noteRow(n, async () => {
      closeSheet(); toggleUI(false);
      if (R.busy) return;
      R.busy = true;
      try { await jump(n.chap, { hl: n.id }); } finally { R.busy = false; }
    }))), h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => copyText(notesAsText(list)) }, 'Copiar todas')));
  });
}
$('#btnNotes').addEventListener('click', bookNotesSheet);

async function allNotesSheet() {
  const all = (await DB.allNotes().catch(() => [])).sort((a, b) => b.created - a.created);
  openSheet(c => {
    c.append(h('h2', {}, 'Mis frases'));
    if (!all.length) {
      c.append(h('p', { class: 'muted' }, 'Acá se juntan las frases que subrayes en todos tus libros. Mientras lees, mantén el dedo sobre una palabra para seleccionar y toca “Subrayar”.'));
      return;
    }
    const byBook = new Map();
    for (const n of all) { if (!byBook.has(n.bookId)) byBook.set(n.bookId, []); byBook.get(n.bookId).push(n); }
    for (const [bookId, list] of byBook) {
      c.append(h('h3', { class: 'section-title', style: 'margin:22px 0 4px' }, `${list[0].bookTitle} · ${list.length}`),
        h('div', { class: 'notes' }, list.map(n => noteRow(n, () => { closeSheet(); openBook(bookId, { chap: n.chap, spec: { hl: n.id } }); }))));
    }
    c.append(h('div', { class: 'actions', style: 'margin-top:18px' }, h('button', { class: 'btn', onclick: () => copyText(notesAsText(all)) }, 'Copiar todas')));
  });
}
$('#btnPhrases').addEventListener('click', allNotesSheet);

/* ---------- Biblioteca ---------- */
async function importBlob(blob, name, extra = {}) {
  const bk = await openEpub(blob);
  try {
    const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    let cover = null;
    if (bk.coverPath) {
      const bytes = await bk.zip.bytes(bk.coverPath);
      if (bytes) cover = new Blob([bytes], { type: mime(bk.coverPath) });
    }
    await DB.put('files', new Blob([blob], { type: 'application/epub+zip' }), id);
    await DB.put('meta', {
      id,
      title: extra.title || (/^índice$/i.test(bk.title) ? '' : bk.title) || name.replace(/\.epub$/i, ''),
      author: extra.author || bk.author.replace(/^autor:\s*/i, '') || '',
      cover, added: Date.now(), pct: 0,
    });
    return id;
  } finally { bk.close(); }
}

$('#fileInput').addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  let ok = 0;
  for (const f of files) {
    try { toast(`Añadiendo “${f.name}”…`); await importBlob(f, f.name); ok++; }
    catch (err) { console.error(err); toast(`No pude abrir “${f.name}”. ¿Es un EPUB?`, 4000); await sleep(1500); }
  }
  if (ok) toast(ok === 1 ? 'Libro añadido' : `${ok} libros añadidos`);
  renderLibrary();
});

const coverURLs = [];
function coverNode(m) {
  const d = h('div', { class: 'cover' });
  if (m.cover) {
    const u = URL.createObjectURL(m.cover);
    coverURLs.push(u);
    d.append(h('img', { src: u, alt: '' }));
  } else {
    let hue = 0;
    for (const ch of m.title || '') hue = (hue * 31 + ch.charCodeAt(0)) % 360;
    d.append(h('div', { class: 'gen-cover', style: `--h:${hue}` }, h('b', {}, m.title), h('span', {}, m.author || '')));
  }
  return d;
}

function bookMenu(m) {
  openSheet(c => c.append(
    h('h2', {}, m.title),
    h('p', { class: 'muted', style: 'margin-top:-10px' }, m.author || ''),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: closeSheet }, 'Cancelar'),
      h('button', {
        class: 'btn primary danger',
        onclick: async () => { await DB.del(m.id); closeSheet(); toast('Libro eliminado'); renderLibrary(); },
      }, 'Eliminar libro')),
  ));
}

async function renderLibrary() {
  coverURLs.splice(0).forEach(u => URL.revokeObjectURL(u));
  let list = [];
  try { list = await DB.all(); } catch (e) { console.error(e); }
  list.sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
  $('#empty').hidden = list.length > 0;
  $('#shelfWrap').hidden = list.length === 0;

  const hero = $('#continue');
  hero.replaceChildren();
  const last = list.find(m => m.opened && (m.pct || 0) < 0.995);
  if (last) {
    const pct = Math.round((last.pct || 0) * 100);
    hero.append(h('button', { class: 'hero', onclick: () => openBook(last.id) },
      coverNode(last),
      h('div', { class: 'hero-info' },
        h('p', { class: 'eyebrow' }, 'Seguir leyendo'),
        h('h2', {}, last.title),
        h('p', { class: 'a' }, last.author || ''),
        h('div', { class: 'prog' }, h('i', { style: `width:${pct}%` })),
        h('p', { class: 'pct' }, `${pct}% leído`))));
  }

  $('#shelf').replaceChildren(...list.map(m => {
    const cv = coverNode(m);
    cv.append(h('button', { class: 'more', 'aria-label': 'Opciones del libro', onclick: e => { e.stopPropagation(); bookMenu(m); } }, '⋯'));
    const pct = Math.round((m.pct || 0) * 100);
    return h('div', { class: 'card', role: 'button', tabindex: '0', onclick: () => openBook(m.id), onkeydown: e => { if (e.key === 'Enter') openBook(m.id); } },
      cv,
      h('div', { class: 't' }, m.title),
      h('div', { class: 'a' }, m.author || ''),
      pct > 0 ? h('div', { class: 'prog' }, h('i', { style: `width:${pct}%` })) : null);
  }));
}

/* ---------- Inicio ---------- */
// Textura de papel hecha una sola vez como imagen chica (mucho más liviana que un filtro SVG).
(function paperTextures() {
  try {
    const g = document.createElement('canvas'); g.width = g.height = 160;
    const gx = g.getContext('2d'), img = gx.createImageData(160, 160);
    for (let i = 0; i < img.data.length; i += 4) { img.data[i] = 82; img.data[i + 1] = 64; img.data[i + 2] = 40; img.data[i + 3] = Math.random() * 34; }
    gx.putImageData(img, 0, 0);
    const f = document.createElement('canvas'); f.width = f.height = 320;
    const fx = f.getContext('2d');
    for (let k = 0; k < 160; k++) {
      fx.fillStyle = `rgba(110,85,50,${(Math.random() * 0.022).toFixed(3)})`;
      fx.beginPath();
      fx.ellipse(Math.random() * 320, Math.random() * 320, 14 + Math.random() * 40, 3 + Math.random() * 8, (Math.random() - 0.5) * 0.4, 0, Math.PI * 2);
      fx.fill();
    }
    document.body.style.setProperty('--grain', `url(${g.toDataURL('image/png')})`);
    document.body.style.setProperty('--fibers', `url(${f.toDataURL('image/png')})`);
  } catch {}
})();
applyTheme();
if (!('DecompressionStream' in window)) toast('Actualiza Chrome para poder abrir libros.', 6000);
navigator.storage?.persist?.();
renderLibrary();
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

// Importación en lote: index.html?importar=libros/lista.json (lista de archivos EPUB)
async function importFromList(listUrl) {
  try {
    const base = new URL(listUrl, location.href);
    const files = await fetch(base, { cache: 'no-store' }).then(r => r.json());
    const have = new Set((await DB.all()).map(m => m.source).filter(Boolean));
    let ok = 0;
    for (const entry of files) {
      const { file: f, title, author } = typeof entry === 'string' ? { file: entry } : entry;
      if (have.has(f)) continue;
      toast(`Añadiendo libros… ${ok + 1} de ${files.length}`, 8000);
      try {
        const blob = await fetch(new URL(f, base), { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); });
        const id = await importBlob(blob, f.split('/').pop(), { title, author });
        const m = await DB.get('meta', id);
        m.source = f;
        await DB.put('meta', m);
        ok++;
        await renderLibrary();
      } catch (e) { console.error(f, e); }
    }
    toast(ok ? `${ok} libros añadidos` : 'Los libros ya estaban en tu biblioteca');
  } finally {
    history.replaceState(null, '', location.pathname);
  }
}
const toImport = new URLSearchParams(location.search).get('importar');
if (toImport) importFromList(toImport);

// Para pruebas desde la consola
window.lector = { importBlob, openBook, renderLibrary };
