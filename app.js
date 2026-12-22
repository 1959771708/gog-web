/**
 * GOG 库速览 Web —— 前端主脚本（原生 ES 模块，无构建步骤）。
 *
 * 数据流：
 *   /api/library?u=&p=1..N  → 全部公开库条目
 *   /api/prices?ids=...     → 每批 50 个 id 取 CNY 原价/现价
 *   未命中的条目 → /api/catalog?q=<slug 空格化> 按 slug 全等兜底取价
 * 中文名：public/zh-dict.js 内置词典（slug → 官方中文名 / 英文标题 → 中文名）。
 * 页面状态保存在 URL ?u= 里，最近查询存在 localStorage。
 */

import { ZH } from './zh-dict.js';

const $ = (id) => document.getElementById(id);
const el = {
  form: $('searchForm'), input: $('username'), btn: $('searchBtn'), hint: $('searchHint'),
  recent: $('recent'), heroError: $('heroError'), hero: $('hero'),
  result: $('result'), resultName: $('resultName'), resultEyebrow: $('resultEyebrow'), profileSub: $('profileSub'),
  refreshBtn: $('refreshBtn'), copyLinkBtn: $('copyLinkBtn'),
  statValue: $('statValue'), statValueSub: $('statValueSub'), statCount: $('statCount'), statCountSub: $('statCountSub'),
  statPlaytime: $('statPlaytime'), statPlaytimeSub: $('statPlaytimeSub'), statSave: $('statSave'), statSaveSub: $('statSaveSub'),
  filterText: $('filterText'), sortBy: $('sortBy'), onlyPlayed: $('onlyPlayed'), onlyDiscount: $('onlyDiscount'),
  listNote: $('listNote'), grid: $('grid'), empty: $('empty'), moreWrap: $('moreWrap'), moreBtn: $('moreBtn'), moreInfo: $('moreInfo'),
  loading: $('loading'), loadingText: $('loadingText'), progress: $('progress'), progressBar: $('progressBar'),
  errorBox: $('errorBox'), errorTitle: $('errorTitle'), errorText: $('errorText'), retryBtn: $('retryBtn'), backBtn: $('backBtn'),
  toast: $('toast'), topbarCount: $('topbarCount'),
};

const PAGE_SIZE = 24;
const RECENT_KEY = 'gogweb_recent_v1';
const USERNAME_RE = /^[\p{L}\p{M}\p{N}_.-]{1,64}$/u;

const state = {
  username: '',
  items: [],          // 全部条目，含 price 字段
  loading: false,
  loadedAt: null,
  shown: PAGE_SIZE,
  sort: 'played',
  onlyPlayed: false,
  onlyDiscount: false,
  filter: '',
  progress: null,
  requestId: 0,
};

/* ---------------- 工具 ---------------- */

function toast(text, ms = 2000) {
  el.toast.textContent = text;
  el.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.toast.classList.remove('show'), ms);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

function formatPrice(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents) || cents < 0) return '';
  if (cents === 0) return '免费';
  const yuan = cents / 100;
  return `¥${Number.isInteger(yuan) ? yuan : yuan.toFixed(2)}`;
}

function formatPlaytime(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return '';
  const v = Math.round(Number(minutes));
  if (v <= 0) return '';
  if (v < 60) return `${v} 分钟`;
  const h = v / 60;
  return h < 10 ? `${Math.round(h * 10) / 10} 小时` : `${Math.round(h)} 小时`;
}

function normalizeUsername(raw) {
  const value = String(raw ?? '').trim().normalize('NFC');
  if (!value) return { ok: false, reason: '请输入 GOG 用户名' };
  if (!USERNAME_RE.test(value) || /^\.+$/.test(value)) {
    return { ok: false, reason: '用户名只能包含各语言文字（含中文）、数字、下划线、点和短横线，且不超过 64 个字符' };
  }
  return { ok: true, value };
}

/* ---------------- 网络 ---------------- */

/** API 基址：同域部署为空（走 /api/*）；GitHub Pages 等静态托管时从 meta 读取 Worker 地址。 */
const API_BASE = (document.querySelector('meta[name="gog-api-base"]')?.content || '').replace(/\/$/, '');

async function fetchJson(url, timeoutMs = 25000, { force = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
      ...(force ? { cache: 'no-store' } : {}),
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(data?.error?.message || `请求失败（${res.status}）`);
      err.code = data?.error?.code || `HTTP_${res.status}`;
      err.status = res.status;
      throw err;
    }
    if (data === null) throw new Error('返回内容无法解析');
    return data;
  } catch (error) {
    if (error.name === 'AbortError') {
      const err = new Error('请求超时，请检查网络后重试');
      err.code = 'TIMEOUT';
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const api = {
  library: (u, p, force = false) => fetchJson(`${API_BASE}/api/library?u=${encodeURIComponent(u)}&p=${p}${force ? '&fresh=1' : ''}`, 25000, { force }),
  prices: (ids, force = false) => fetchJson(`${API_BASE}/api/prices?ids=${ids.join(',')}&cc=CN${force ? '&fresh=1' : ''}`, 25000, { force }),
  catalog: (q, force = false) => fetchJson(`${API_BASE}/api/catalog?q=${encodeURIComponent(q)}&cc=CN&limit=10${force ? '&fresh=1' : ''}`, 25000, { force }),
};

/** 批量价格：每批最多 50 个，2 路并发；遇 400 自动二分拆批，避免单个坏 id 拖垮整批。 */
async function fetchPricesBatch(batch, map, force = false) {
  try {
    const data = await api.prices(batch, force);
    for (const entry of data?._embedded?.items ?? []) {
      const product = entry?._embedded?.product;
      if (!product?.id) continue;
      const prices = entry?._embedded?.prices;
      const cny = Array.isArray(prices) ? prices.find((p) => p?.currency?.code === 'CNY') : null;
      if (!cny) continue;
      const parse = (s) => {
        const m = String(s ?? '').trim().match(/^(-?\d+)/);
        if (!m) return null;
        const n = Number.parseInt(m[1], 10);
        return Number.isFinite(n) && n >= 0 ? n : null;
      };
      const base = parse(cny.basePrice), final = parse(cny.finalPrice);
      if (base !== null && final !== null) map.set(String(product.id), { base, final });
    }
  } catch (error) {
    if (error?.status === 400 && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      await fetchPricesBatch(batch.slice(0, mid), map, force);
      await fetchPricesBatch(batch.slice(mid), map, force);
      return;
    }
    console.warn('价格批次失败', error?.message || error);
  }
}

async function fetchPrices(ids, onProgress, force = false) {
  const map = new Map();
  const batches = [];
  for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
  let cursor = 0, doneBatches = 0;
  async function lane() {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      await fetchPricesBatch(batch, map, force);
      doneBatches += 1;
      onProgress?.(doneBatches, batches.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, batches.length) }, () => lane()));
  return map;
}

const SLUG_TAILS = /_(?:game|base|pack|goodies|amazon_prime|quad_damage)$/i;
const SLUG_DIGITS = /_\d{5,}$/i;
const ROMAN = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9' };
function slugOf(item) {
  const m = String(item.url || '').split(/[?#]/)[0].split('/').filter(Boolean).pop() || '';
  return m.toLowerCase();
}
function normalizeSlug(slug) {
  let v = String(slug || '').toLowerCase();
  for (let i = 0; i < 3; i++) {
    const n = v.replace(SLUG_TAILS, '').replace(SLUG_DIGITS, '');
    if (n === v || !n) break;
    v = n;
  }
  return v;
}
function canonicalSlug(slug) {
  const base = normalizeSlug(slug).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!base) return '';
  return base.split('_').map((p) => ROMAN[p] ?? p).join('_');
}
function parseCatalogPrice(raw) {
  const m = String(raw ?? '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  if (!m) return null;
  const yuan = Number.parseFloat(m[0]);
  return Number.isFinite(yuan) && yuan >= 0 ? Math.round(yuan * 100) : null;
}

/* ---------------- 中文名 ---------------- */

const HAN_RE = /[\u4e00-\u9fff]/;

/** 标题归一：只做大小写 / 空白，不做版本词剥离（避免不同版本互相覆盖）。 */
function zhTitleKey(title) {
  return String(title ?? '').replace(/[\u00a0\u3000]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 官方中文名有时把英文原名拼在后面（如「风暴之城 Against the Storm」）。
 * 只去掉「空白 + 拉丁字母开头」的尾段；中文名内部含英文（如「黑道圣徒3 ：复刻版」）先保留。
 */
function cleanZhName(zh) {
  if (typeof zh !== 'string') return '';
  const t = zh.trim();
  if (!t) return '';
  const m = t.match(/^(.*?[\u4e00-\u9fff）)】》」])\s+[A-Za-z][A-Za-z0-9®™:;,.!?'"()\- ]*$/);
  if (m && m[1] && HAN_RE.test(m[1])) return m[1].trim();
  return t;
}

const ZH_BY_SLUG = new Map();
for (const [slug, zh] of Object.entries(ZH?.bySlug ?? {})) {
  const key = canonicalSlug(slug);
  if (key && zh && HAN_RE.test(zh) && !ZH_BY_SLUG.has(key)) ZH_BY_SLUG.set(key, zh);
}
const ZH_BY_TITLE = new Map();
for (const [en, zh] of Object.entries(ZH?.byTitle ?? {})) {
  if (zh && HAN_RE.test(zh)) ZH_BY_TITLE.set(zhTitleKey(en), zh);
}

/** 查中文名：slug 全等优先，其次英文原标题全等；查不到返回 ''。 */
function zhNameOf(item) {
  const slugKey = canonicalSlug(slugOf(item));
  if (slugKey && ZH_BY_SLUG.has(slugKey)) return cleanZhName(ZH_BY_SLUG.get(slugKey));
  const title = ZH_BY_TITLE.get(zhTitleKey(item.title));
  return title ? cleanZhName(title) : '';
}

/**
 * 缺价兜底：把 slug 的空格化文本拿去 catalog 检索，只认 slug 全等的那一条。
 * 失败或匹配不到都保持「暂无价格」，不猜。
 */
async function fetchCatalogPrices(items, onProgress, force = false) {
  const targets = items.filter((it) => !it.price && slugOf(it)).slice(0, 100);
  const found = new Map();
  let cursor = 0, done = 0;
  async function lane() {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      const slug = normalizeSlug(slugOf(item));
      try {
        if (!slug) continue;
        const data = await api.catalog(slug.replace(/[_-]+/g, ' '), force);
        const products = Array.isArray(data?.products) ? data.products : [];
        const match = products.find((p) => p?.price?.base && canonicalSlug(p.slug) === canonicalSlug(slug));
        if (match) {
          const base = parseCatalogPrice(match.price.base);
          const final = parseCatalogPrice(match.price.final) ?? base;
          if (base !== null && final !== null) found.set(item.id, { base, final, catalogId: String(match.id ?? slug) });
        }
      } catch { /* 单条失败忽略 */ }
      done += 1;
      onProgress?.(done, targets.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => lane()));
  return found;
}

/* ---------------- 主流程 ---------------- */

function setProgress(text, fraction) {
  if (text === null) { el.loading.hidden = true; el.progress.hidden = true; return; }
  el.loading.hidden = false;
  el.loadingText.textContent = text;
  if (typeof fraction === 'number') {
    el.progress.hidden = false;
    el.progressBar.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
  } else {
    el.progress.hidden = true;
  }
}

function showError(title, text) {
  setProgress(null);
  el.loading.hidden = true;
  el.result.hidden = true;
  el.errorBox.hidden = false;
  el.errorTitle.textContent = title;
  el.errorText.textContent = text;
  el.errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function loadLibrary(username, { force = false } = {}) {
  const rid = ++state.requestId;
  state.loading = true;
  el.btn.disabled = true;
  el.heroError.hidden = true;
  el.errorBox.hidden = true;
  el.result.hidden = true;
  el.hero.hidden = false;

  try {
    setProgress('正在读取公开库…', undefined);
    let first;
    try {
      first = await api.library(username, 1, force);
    } catch (error) {
      if (rid !== state.requestId) return;
      const title = error.code === 'PRIVATE' ? '这个库没有公开' : error.code === 'NOT_FOUND' ? '没有找到这个 GOG 用户' : '查询失败';
      showError(title, error.message || '请稍后重试');
      return;
    }
    if (rid !== state.requestId) return;

    const items = [...first.items];
    const seen = new Set(items.map((it) => it.id));
    const totalPages = Math.max(1, Number(first.pages) || 1);
    let partial = false;
    let donePages = 1;

    if (totalPages > 1) {
      let nextPage = 2;
      async function lane() {
        while (nextPage <= totalPages) {
          const p = nextPage++;
          if (rid !== state.requestId) return;
          try {
            const data = await api.library(username, p, force);
            for (const it of data.items) {
              if (seen.has(it.id)) continue;
              seen.add(it.id); items.push(it);
            }
          } catch (error) {
            if (error.code !== 'NOT_FOUND') partial = true;
          }
          donePages += 1;
          setProgress(`正在读取公开库… ${items.length} / ${first.total || '?'}`, Math.min(1, donePages / totalPages));
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, totalPages - 1) }, () => lane()));
    }
    if (rid !== state.requestId) return;

    setProgress(`正在查询 ${items.length} 款游戏的价格…`, 0);
    const priceMap = await fetchPrices(items.map((it) => it.id), (done, total) => setProgress(`正在查询价格…（${done}/${total} 批）`, done / total), force);
    if (rid !== state.requestId) return;
    for (const it of items) {
      const price = priceMap.get(it.id);
      if (price) it.price = price;
    }

    const missingAll = items.filter((it) => !it.price && slugOf(it));
    const missing = missingAll.slice(0, 100);
    if (missing.length > 0) {
      const capNote = missingAll.length > missing.length ? `（仅补查前 ${missing.length} 款）` : '';
      setProgress(`有 ${missingAll.length} 款查不到价格，正在按商品标识精确补查${capNote}…`, 0);
      const catalog = await fetchCatalogPrices(missing, (done, total) => setProgress(`正在补查缺价商品${capNote}…（${done}/${total}）`, done / total), force);
      if (rid !== state.requestId) return;
      for (const it of items) {
        const p = catalog.get(it.id);
        if (p) it.price = p;
      }
    }
    if (rid !== state.requestId) return;

    state.username = username;
    state.items = items;
    state.loadedAt = new Date();
    state.shown = PAGE_SIZE;
    state.partial = partial;
    state.loading = false;

    rememberRecent(username);
    const url = new URL(location.href);
    url.searchParams.set('u', username);
    history.replaceState(null, '', url);
    document.title = `${username} 的 GOG 库 · GOG 库速览`;

    setProgress(null);
    el.loading.hidden = true;
    renderAll();
    el.result.hidden = false;
    el.result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (rid !== state.requestId) return;
    console.error(error);
    showError('查询失败', error.message || '请稍后重试');
  } finally {
    if (rid === state.requestId) {
      state.loading = false;
      el.btn.disabled = false;
    }
  }
}

/* ---------------- 渲染 ---------------- */

function sortedFiltered() {
  const q = state.filter.trim().toLowerCase();
  let list = state.items.filter((it) => {
    if (q && !it.title.toLowerCase().includes(q) && !zhNameOf(it).toLowerCase().includes(q)) return false;
    if (state.onlyPlayed && !(it.stats?.playtimeMinutes > 0)) return false;
    if (state.onlyDiscount && !(it.price && it.price.base > it.price.final)) return false;
    return true;
  });
  const by = state.sort;
  const nameKey = (it) => zhNameOf(it) || it.title;
  list = [...list].sort((a, b) => {
    if (by === 'value') return (b.price?.base ?? -1) - (a.price?.base ?? -1);
    if (by === 'discount') {
      const da = a.price && a.price.base > 0 ? (a.price.base - a.price.final) / a.price.base : -1;
      const db = b.price && b.price.base > 0 ? (b.price.base - b.price.final) / b.price.base : -1;
      return db - da;
    }
    if (by === 'title') return nameKey(a).localeCompare(nameKey(b), 'zh-Hans', { sensitivity: 'base' });
    return (b.stats?.playtimeMinutes ?? -1) - (a.stats?.playtimeMinutes ?? -1);
  });
  return list;
}

function summarize(items) {
  let base = 0, final = 0, priced = 0, missing = 0;
  let totalMin = 0, played = 0;
  const seenCat = new Set();
  for (const it of items) {
    if (it.price) {
      priced += 1;
      const catId = it.price.catalogId;
      if (!catId || !seenCat.has(catId)) {
        if (catId) seenCat.add(catId);
        base += it.price.base; final += it.price.final;
      }
    } else missing += 1;
    if (it.stats?.playtimeMinutes > 0) { totalMin += it.stats.playtimeMinutes; played += 1; }
  }
  return { base, final, priced, missing, totalMin, played };
}

function renderAll() {
  const s = summarize(state.items);
  el.resultName.textContent = state.username;
  el.resultEyebrow.textContent = `GOG 公开库 · 最近更新 ${state.loadedAt ? state.loadedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''}`;
  el.profileSub.textContent = `按当前 GOG 原价估算 · ${s.priced}/${state.items.length} 条有价格${s.missing ? `，${s.missing} 条暂无价格` : ''}${state.partial ? ' · 部分分页加载失败' : ''}`;
  el.topbarCount.textContent = `${state.items.length} 条 · ${state.username}`;

  el.statValue.textContent = formatPrice(s.base) || '—';
  el.statValueSub.textContent = s.priced ? `已计价 ${s.priced} 条${s.missing ? ` / 缺价 ${s.missing}` : ''}` : '暂无价格数据';
  el.statCount.textContent = String(state.items.length);
  el.statCountSub.textContent = `共读取 ${state.items.length} 条公开库条目`;
  el.statPlaytime.textContent = s.totalMin > 0 ? formatPlaytime(s.totalMin) : '—';
  el.statPlaytimeSub.textContent = s.played ? `玩过 ${s.played} 款` : '暂无游玩记录';
  const saved = s.base - s.final;
  el.statSave.textContent = saved > 0 ? formatPrice(saved) : '—';
  el.statSaveSub.textContent = saved > 0 ? '按当前折扣计算' : '当前没有折扣';

  renderList();
}

function renderList() {
  const list = sortedFiltered();
  const total = list.length;
  const slice = list.slice(0, state.shown);
  el.grid.innerHTML = '';

  const frag = document.createDocumentFragment();
  for (const it of slice) frag.appendChild(card(it));
  el.grid.appendChild(frag);

  el.listNote.textContent = total === 0
    ? ''
    : `显示 ${Math.min(state.shown, total)} / ${total} 款${state.filter ? `（筛选自 ${state.items.length} 款）` : ''}`;
  el.empty.hidden = total !== 0;
  el.empty.textContent = total === 0 ? (state.filter ? '没有符合筛选条件的游戏' : '这个公开库是空的') : '';
  el.moreWrap.hidden = total <= state.shown;
  el.moreInfo.textContent = total > state.shown ? `还有 ${total - state.shown} 款` : '';

  // 只给进入视口的卡片下载封面；滚动后再加载
  observeCovers();
}

function card(it) {
  const article = document.createElement('article');
  article.className = 'card';

  const cover = document.createElement('div');
  cover.className = 'card-cover';
  const ph = document.createElement('div');
  ph.className = 'ph'; ph.textContent = (it.title[0] || 'G').toUpperCase();
  cover.appendChild(ph);
  if (it.image) {
    const img = document.createElement('img');
    img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
    img.dataset.cover = it.image;
    img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    img.addEventListener('error', () => { img.remove(); }, { once: true });
    cover.appendChild(img);
  }
  const discount = it.price && it.price.base > it.price.final && it.price.base > 0
    ? Math.round((1 - it.price.final / it.price.base) * 100)
    : 0;
  if (discount > 0) {
    const b = document.createElement('span');
    b.className = 'badge-discount' + (it.price.final === 0 ? ' badge-free' : '');
    b.textContent = it.price.final === 0 ? '免费' : `-${discount}%`;
    cover.appendChild(b);
  }
  article.appendChild(cover);

  const body = document.createElement('div');
  body.className = 'card-body';

  const zh = zhNameOf(it);
  const h3 = document.createElement('h3');
  h3.className = 'card-title'; h3.textContent = zh || it.title; h3.title = zh ? `${zh} · ${it.title}` : it.title;
  body.appendChild(h3);
  if (zh) {
    const en = document.createElement('div');
    en.className = 'card-title-en'; en.textContent = it.title; en.title = it.title;
    body.appendChild(en);
  }

  const tags = document.createElement('div');
  tags.className = 'card-tags';
  if (it.stats?.achievementsPercent != null) {
    const t = document.createElement('span'); t.className = 'tag'; t.textContent = `成就 ${it.stats.achievementsPercent}%`; tags.appendChild(t);
  }
  if (it.achievements) {
    const t = document.createElement('span'); t.className = 'tag'; t.textContent = '支持成就'; tags.appendChild(t);
  }
  if (tags.childElementCount) body.appendChild(tags);

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const time = document.createElement('span');
  time.textContent = it.stats?.playtimeMinutes > 0 ? `玩了 ${formatPlaytime(it.stats.playtimeMinutes)}` : '未游玩 / 无记录';
  const price = document.createElement('span');
  if (it.price) {
    price.className = 'card-price';
    if (it.price.final === 0) {
      price.textContent = '免费';
    } else if (it.price.base > it.price.final) {
      price.innerHTML = '';
      const del = document.createElement('del'); del.textContent = formatPrice(it.price.base);
      price.appendChild(del);
      price.appendChild(document.createTextNode(formatPrice(it.price.final)));
    } else {
      price.textContent = formatPrice(it.price.final);
    }
    if (it.price.catalogId) price.title = '按合集商品匹配到的价格，合计时同一合集只计一次';
  } else {
    price.className = 'card-price missing'; price.textContent = '暂无价格';
    price.title = 'GOG 价格接口没有这个商品，或没有匹配到同款商品';
  }
  meta.appendChild(time); meta.appendChild(price);
  body.appendChild(meta);

  if (it.url) {
    const a = document.createElement('a');
    a.className = 'card-link'; a.href = it.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.textContent = 'GOG 商店页 ↗';
    body.appendChild(a);
  }
  article.appendChild(body);
  return article;
}

/** 用 IntersectionObserver 给可见卡片装封面（196 宽缩略图），避免一次请求几百张图。 */
let coverObserver = null;
function observeCovers() {
  if (coverObserver) coverObserver.disconnect();
  if (!('IntersectionObserver' in window)) {
    document.querySelectorAll('img[data-cover]').forEach(loadCover);
    return;
  }
  coverObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { loadCover(e.target); coverObserver.unobserve(e.target); }
    }
  }, { rootMargin: '300px 0px' });
  document.querySelectorAll('img[data-cover]:not([src])').forEach((img) => coverObserver.observe(img));
}
function loadCover(img) {
  const raw = img.dataset.cover;
  delete img.dataset.cover;
  if (!raw) return;
  img.src = `${API_BASE}/api/cover?u=${encodeURIComponent(raw)}&w=196`;
}

/* ---------------- 最近查询 ---------------- */

function readRecent() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').slice(0, 8) : [];
  } catch { return []; }
}
function rememberRecent(name) {
  try {
    const list = [name, ...readRecent().filter((x) => x !== name)].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch { /* 隐私模式忽略 */ }
  renderRecent();
}
function renderRecent() {
  const list = readRecent();
  el.recent.innerHTML = '';
  if (list.length === 0) { el.recent.hidden = true; return; }
  el.recent.hidden = false;
  const label = document.createElement('span');
  label.className = 'recent-label'; label.textContent = '最近查询';
  el.recent.appendChild(label);
  for (const name of list) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.textContent = name;
    b.addEventListener('click', () => { el.input.value = name; loadLibrary(name); });
    el.recent.appendChild(b);
  }
}

/* ---------------- 事件 ---------------- */

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = normalizeUsername(el.input.value);
  if (!name.ok) {
    el.heroError.textContent = name.reason; el.heroError.hidden = false;
    el.input.focus();
    return;
  }
  el.heroError.hidden = true;
  loadLibrary(name.value);
});

el.btn.disabled = false;
el.refreshBtn.addEventListener('click', () => { if (state.username) loadLibrary(state.username, { force: true }); });
el.copyLinkBtn.addEventListener('click', async () => {
  const ok = await copyText(location.href);
  toast(ok ? '链接已复制' : '复制失败，请手动复制地址栏链接');
});
el.retryBtn.addEventListener('click', () => { if (el.input.value.trim()) loadLibrary(el.input.value.trim()); });
el.backBtn.addEventListener('click', () => {
  el.errorBox.hidden = true; el.result.hidden = true; el.hero.hidden = false;
  el.input.focus(); el.input.select();
  history.replaceState(null, '', location.pathname);
  document.title = 'GOG 库速览 · 公开游戏库查询';
});

el.filterText.addEventListener('input', () => { state.filter = el.filterText.value; state.shown = PAGE_SIZE; renderList(); });
el.sortBy.addEventListener('change', () => { state.sort = el.sortBy.value; state.shown = PAGE_SIZE; renderList(); });
el.onlyPlayed.addEventListener('change', () => { state.onlyPlayed = el.onlyPlayed.checked; state.shown = PAGE_SIZE; renderList(); });
el.onlyDiscount.addEventListener('change', () => { state.onlyDiscount = el.onlyDiscount.checked; state.shown = PAGE_SIZE; renderList(); });
el.moreBtn.addEventListener('click', () => { state.shown += PAGE_SIZE; renderList(); });

/* ---------------- 启动 ---------------- */

renderRecent();
const initial = normalizeUsername(new URL(location.href).searchParams.get('u') || '');
if (initial.ok) {
  el.input.value = initial.value;
  loadLibrary(initial.value);
}
