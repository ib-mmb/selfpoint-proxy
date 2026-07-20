'use strict';

/**
 * SelfPoint (Stor.ai) Cloudflare-bypass proxy — managed-unblocker edition.
 *
 * Instead of driving a headless browser (which Cloudflare blocks from
 * datacenter IPs), this forwards each SelfPoint /v2 API call through a
 * managed unblocker (ScraperAPI) that uses residential IPs and solves the
 * Cloudflare challenge, then returns a single normalized product feed.
 */

const express = require('express');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || '3000', 10);
const PROXY_API_KEY = process.env.PROXY_API_KEY || '';
// ScraperAPI credentials (accepts SCRAPERAPI_API_KEY; falls back to legacy name).
const SCRAPERAPI_API_KEY = process.env.SCRAPERAPI_API_KEY || process.env.SCRAPINGBEE_API_KEY || '';
const SCRAPERAPI_ENDPOINT = 'https://api.scraperapi.com/';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const STORES = {
  // SelfPoint / Stor.ai stores (behind Cloudflare, fetched via ScraperAPI).
  shlomies: { host: 'www.shlomies.com', retailerId: 1180, branchId: 1355, platform: 'selfpoint' },
  refresh: { host: 'www.refreshsupermarket.com', retailerId: 1336, branchId: 1990, platform: 'selfpoint' },
  gesheft: { host: 'www.gesheftkosher.com', retailerId: 1574, branchId: 3450, platform: 'selfpoint' },
  // Landau's runs on mycloudgrocer (no Cloudflare) — fetched directly, fast.
  landaus: { host: 'landauskj.com', platform: 'mycloudgrocer' },
};

const LANG = 2; // languageId 2 = English
const APP_ID = 4; // web storefront

// ---------------------------------------------------------------------------
// Unblocker fetch
// ---------------------------------------------------------------------------

/**
 * Fetch a SelfPoint API URL through ScraperAPI and return parsed JSON.
 * ScraperAPI solves Cloudflare (render=true) from residential IPs
 * (ultra_premium=true — its strongest anti-bot mode). The response for a
 * JSON endpoint is the JSON, sometimes wrapped in <pre>…</pre>, so we recover
 * it defensively.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Keep total time under the caller's (Base44) function timeout. Configurable.
const MAX_ATTEMPTS = Math.max(1, parseInt(process.env.MAX_ATTEMPTS || '2', 10));

// SCRAPERAPI_TIER: "ultra" (default) | "premium" | "free".
// "free" omits the premium proxy flags (needed on ScraperAPI's free plan,
// though datacenter IPs may not beat hard Cloudflare).
const SCRAPERAPI_TIER = (process.env.SCRAPERAPI_TIER || 'ultra').toLowerCase();

function scraperApiUrl(targetUrl) {
  const u = new URL(SCRAPERAPI_ENDPOINT);
  u.searchParams.set('api_key', SCRAPERAPI_API_KEY);
  u.searchParams.set('url', targetUrl);
  u.searchParams.set('render', 'true');
  if (SCRAPERAPI_TIER === 'ultra') u.searchParams.set('ultra_premium', 'true');
  else if (SCRAPERAPI_TIER === 'premium') u.searchParams.set('premium', 'true');
  u.searchParams.set('country_code', 'us');
  return u.toString();
}

async function fetchViaUnblocker(targetUrl, opts = {}, attempt = 0) {
  const { maxAttempts = MAX_ATTEMPTS } = opts;

  let text = '';
  let status = 0;
  try {
    const r = await fetch(scraperApiUrl(targetUrl), {
      headers: { Accept: 'application/json,text/html' },
    });
    status = r.status;
    text = await r.text();
    if (status === 200) return extractJson(text);
  } catch (e) {
    text = String((e && e.message) || e);
  }

  // 401 = out of credits / bad key: don't retry, surface immediately.
  if (status === 401) {
    const err = new Error(`unblocker status 401: ${text.slice(0, 200)}`);
    err.status = 401;
    throw err;
  }

  // Transient errors (500/429) and parse failures: retry with backoff.
  if (attempt < maxAttempts - 1) {
    await sleep(1500 * (attempt + 1));
    return fetchViaUnblocker(targetUrl, opts, attempt + 1);
  }
  const err = new Error(`unblocker status ${status}: ${text.slice(0, 200)}`);
  err.status = status || 502;
  throw err;
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, '&');
}

/** Recover a JSON object from a raw body that may be wrapped in HTML. */
function extractJson(text) {
  // 1. Already clean JSON.
  try { return JSON.parse(text); } catch (_) {}
  // 2. Wrapped in <pre>…</pre> (browser JSON view).
  const pre = text.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
  if (pre) {
    try { return JSON.parse(decodeEntities(pre[1])); } catch (_) {}
  }
  // 3. Grab the largest {...} span and decode entities.
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const candidate = decodeEntities(text.slice(first, last + 1));
    return JSON.parse(candidate); // throws if still not JSON
  }
  throw new Error('no JSON found in unblocker response');
}

function buildUrls(cfg, query, size) {
  const q = encodeURIComponent(query);
  const now = new Date().toISOString();
  const specialsFilter = encodeURIComponent(
    JSON.stringify({
      must: {
        lessThan: { startDate: now },
        greaterThan: { endDate: now },
        term: { displayOnWeb: true, isCoupon: false },
      },
    })
  );

  const retailer =
    `https://${cfg.host}/v2/retailers/${cfg.retailerId}/products` +
    `?appId=${APP_ID}&query=${q}&languageId=${LANG}&from=0&size=${size}&minScore=0`;

  const branch =
    `https://${cfg.host}/v2/retailers/${cfg.retailerId}/branches/${cfg.branchId}/products` +
    `?appId=${APP_ID}&query=${q}&languageId=${LANG}&from=0&size=${size}&minScore=0`;

  const specials =
    `https://${cfg.host}/v2/retailers/${cfg.retailerId}/branches/${cfg.branchId}/specials` +
    `?appId=${APP_ID}&languageId=${LANG}&from=0&size=100&filters=${specialsFilter}`;

  return { retailer, branch, specials };
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function pickName(p) {
  if (!p) return null;
  if (p.localName) return p.localName;
  const n = p.names && p.names[LANG];
  return (n && (n.long || n.short)) || null;
}

function pickBrand(p) {
  const b = p && p.brand && p.brand.names;
  return (b && b[LANG]) || null;
}

/** SelfPoint category: department (broad) then family (specific). */
function pickCategory(p) {
  if (!p) return null;
  if (p.department && p.department.name) return p.department.name;
  const f = p.family && p.family.names && p.family.names[LANG];
  return (f && f.name) || null;
}

function pickSize(p) {
  if (!p) return null;
  const uom = p.unitOfMeasure && p.unitOfMeasure.names && p.unitOfMeasure.names[LANG];
  if (p.weight != null && uom) return `${p.weight} ${uom}`;
  if (uom) return uom;
  return p.weight != null ? String(p.weight) : null;
}

function pickImage(p) {
  const url = p && p.image && p.image.url;
  if (!url) return null;
  return url
    .replace(/\{\{\s*size[^}]*\}\}/g, 'medium')
    .replace(/\{\{\s*extension[^}]*\}\}/g, 'jpg');
}

function specialPrice(special) {
  let best = null;
  const levels = (special && special.levels) || [];
  for (const level of levels) {
    const gifts = (level && level.gifts) || [];
    for (const g of gifts) {
      if (g && typeof g.total === 'number') {
        best = best == null ? g.total : Math.min(best, g.total);
      }
    }
  }
  return best;
}

function normalize(store, retailerData, branchData, specialsData) {
  const host = (STORES[store] && STORES[store].host) || '';
  const retailerById = new Map();
  for (const p of (retailerData && retailerData.products) || []) {
    retailerById.set(p.id, p);
  }

  const saleById = new Map();
  for (const s of (specialsData && specialsData.specials) || []) {
    const item = s && s.item;
    if (!item || item.id == null) continue;
    const price = specialPrice(s);
    if (price == null) continue;
    const prev = saleById.get(item.id);
    saleById.set(item.id, prev == null ? price : Math.min(prev, price));
  }

  const branchProducts = (branchData && branchData.products) || [];
  const products = branchProducts.map((bp) => {
    const rp = retailerById.get(bp.id) || null;
    const branch = bp.branch || {};
    const regularPrice = typeof branch.regularPrice === 'number' ? branch.regularPrice : null;
    const salePrice = saleById.has(bp.id) ? saleById.get(bp.id) : null;

    return {
      storeProductId: bp.id,
      name: pickName(bp) || pickName(rp),
      brand: pickBrand(bp) || pickBrand(rp),
      size: pickSize(bp) || pickSize(rp),
      barcode: (rp && (rp.barcode || rp.localBarcode)) || null,
      category: pickCategory(rp) || pickCategory(bp),
      regularPrice,
      salePrice,
      isOnSale: salePrice != null && (regularPrice == null || salePrice < regularPrice),
      isOutOfStock: !!branch.isOutOfStock,
      aisleName: branch.aisleName || null,
      imageUrl: pickImage(bp) || pickImage(rp),
      productUrl: host ? `https://${host}/?catalogProduct=${bp.id}` : null,
    };
  });

  const total =
    (branchData && branchData.total) != null
      ? branchData.total
      : (retailerData && retailerData.total) || products.length;

  return { store, total, products };
}

// ---------------------------------------------------------------------------
// Core search
// ---------------------------------------------------------------------------

async function runSearch(store, query, size) {
  const cfg = STORES[store];
  if (cfg.platform === 'mycloudgrocer') return runSearchMycloudgrocer(store, query, size);

  const { retailer, branch, specials } = buildUrls(cfg, query, size);

  // Retailer (barcode) and branch (price) are required and get full retries.
  // Specials (sale prices) are best-effort: one attempt, never block the result.
  const [retailerData, branchData, specialsResult] = await Promise.all([
    fetchViaUnblocker(retailer, { maxAttempts: MAX_ATTEMPTS }),
    fetchViaUnblocker(branch, { maxAttempts: MAX_ATTEMPTS }),
    fetchViaUnblocker(specials, { maxAttempts: 1 }).catch(() => ({ specials: [] })),
  ]);

  return normalize(store, retailerData, branchData, specialsResult);
}

// ---------------------------------------------------------------------------
// mycloudgrocer adapter (Landau's) — not behind Cloudflare, fetched directly.
// ---------------------------------------------------------------------------

function parseMoney(s) {
  if (typeof s === 'number') return s;
  if (!s) return null;
  const n = parseFloat(String(s).replace(/[^0-9.]/g, ''));
  return isNaN(n) ? null : n;
}

// Landau's category tree (id -> readable name), fetched once and cached.
const catMaps = new Map(); // host -> { map, at }
async function getMycloudgrocerCatMap(host) {
  const cached = catMaps.get(host);
  if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.map;
  const map = {};
  try {
    const r = await fetch(
      `https://${host}/api/AjaxFilter/GetCategoryTreeJSON?filterMode=00000000`,
      { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } }
    );
    const tree = await r.json();
    (function walk(nodes) {
      for (const n of nodes || []) {
        if (n && n.Id != null) map[n.Id] = n.N;
        if (n && n.List) walk(n.List);
      }
    })(Array.isArray(tree) ? tree : []);
  } catch (_) { /* leave empty on failure */ }
  catMaps.set(host, { map, at: Date.now() });
  return map;
}

/** Readable category from a mycloudgrocer product: top-level of the Cat path. */
function mycloudgrocerCategory(p, catMap) {
  if (p.Cat) {
    const m = String(p.Cat).match(/c\/(\d+)-/); // first (top-level) id
    if (m && catMap[m[1]]) return catMap[m[1]];
  }
  if (p.CatId != null && catMap[p.CatId]) return catMap[p.CatId];
  return null;
}

async function runSearchMycloudgrocer(store, query, size) {
  const cfg = STORES[store];
  const catMap = await getMycloudgrocerCatMap(cfg.host);
  const url =
    `https://${cfg.host}/api/AjaxFilter/JsonProductsList` +
    `?pageNumber=1&q=${encodeURIComponent(query)}&filterMode=00000000`;

  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: '{}',
  });
  if (r.status !== 200) {
    const err = new Error(`mycloudgrocer status ${r.status}`);
    err.status = r.status === 403 || r.status === 429 ? 502 : 500;
    throw err;
  }
  const j = await r.json();
  let pj = j.productsJson;
  if (typeof pj === 'string') {
    try { pj = JSON.parse(pj); } catch (_) { pj = []; }
  }
  const arr = Array.isArray(pj) ? pj : [];

  const products = arr.slice(0, size).map((p) => {
    const regularPrice = parseMoney(p.O) || parseMoney(p.P); // O = original when on sale
    let salePrice = null;
    if (p.SP === true || (typeof p.SPR === 'number' && p.SPR > 0)) {
      salePrice = p.SPR > 0 ? p.SPR : parseMoney(p.P);
    }
    if (salePrice != null && regularPrice != null && salePrice >= regularPrice) salePrice = null;

    let imageUrl = null;
    if (p.iU) {
      if (/^https?:\/\//.test(p.iU)) imageUrl = p.iU;
      else if (p.iU.includes('/')) imageUrl = `https://${cfg.host}${p.iU.startsWith('/') ? '' : '/'}${p.iU}`;
      else imageUrl = `https://${cfg.host}/api/content/images/thumbs/${p.iU}`; // bare filename
    }

    return {
      storeProductId: p.Id,
      name: p.N || null,
      brand: null, // mycloudgrocer bakes brand into the name
      size: null, // and size too
      barcode: p.SKU ? String(p.SKU) : null,
      category: mycloudgrocerCategory(p, catMap),
      regularPrice: regularPrice != null ? regularPrice : parseMoney(p.P),
      salePrice,
      isOnSale: salePrice != null,
      isOutOfStock: p.iS === false || p.StcQ === 0, // in-stock flag / stock qty; default available
      aisleName: null,
      imageUrl,
      productUrl: `https://${cfg.host}/product/${p.Id}`,
    };
  });

  return { store, total: j.productsCount != null ? j.productsCount : products.length, products };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.use((req, res, next) => {
  if (!PROXY_API_KEY) {
    return res.status(500).json({ error: 'PROXY_API_KEY is not configured on the server' });
  }
  if (req.get('x-proxy-key') !== PROXY_API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!SCRAPERAPI_API_KEY) {
    return res.status(500).json({ error: 'SCRAPERAPI_API_KEY is not configured on the server' });
  }
  next();
});

// Temporary diagnostics: fetch each upstream URL once (no retries) and report
// exactly what ScrapingBee returned for each. Remove once debugging is done.
app.get('/debug', async (req, res) => {
  const store = String(req.query.store || '').toLowerCase();
  const query = String(req.query.query || 'milk').trim();
  if (!STORES[store]) {
    return res.status(400).json({ error: `unknown store '${store}'` });
  }
  const cfg = STORES[store];
  const urls = buildUrls(cfg, query, 2);
  const out = {};
  for (const [name, target] of Object.entries(urls)) {
    const t0 = Date.now();
    try {
      const r = await fetch(scraperApiUrl(target));
      const text = await r.text();
      let total = null;
      let count = null;
      let parseError = null;
      try {
        const j = extractJson(text);
        total = j.total;
        count = (j.products || j.specials || []).length;
      } catch (e) {
        parseError = String((e && e.message) || e);
      }
      out[name] = {
        target,
        status: r.status,
        ms: Date.now() - t0,
        parsedOk: parseError == null,
        total,
        count,
        parseError,
        bodyHead: text.slice(0, 250),
      };
    } catch (e) {
      out[name] = { target, error: String((e && e.message) || e), ms: Date.now() - t0 };
    }
  }
  res.json(out);
});

// Server-side result cache. The slow SelfPoint fetches often exceed the
// caller's (Base44) timeout, but the fetch keeps running here and caches the
// result — so the NEXT identical request returns instantly and succeeds.
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const resultCache = new Map(); // key -> { t, data }
const inflight = new Map(); // key -> Promise (shared so one fetch serves many)

function cacheKey(store, query, size) {
  return `${store}|${query.toLowerCase()}|${size}`;
}

/** Run (or reuse an in-flight) search and cache the result on completion. */
function getSearch(store, query, size) {
  const key = cacheKey(store, query, size);
  const cached = resultCache.get(key);
  if (cached && Date.now() - cached.t < CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  let p = inflight.get(key);
  if (!p) {
    // NB: this promise runs to completion (and caches) even if the HTTP
    // response is abandoned by a client timeout.
    p = runSearch(store, query, size)
      .then((data) => {
        resultCache.set(key, { t: Date.now(), data });
        inflight.delete(key);
        return data;
      })
      .catch((e) => {
        inflight.delete(key);
        throw e;
      });
    inflight.set(key, p);
  }
  return p;
}

app.get('/search', async (req, res) => {
  const store = String(req.query.store || '').toLowerCase();
  const query = String(req.query.query || '').trim();
  let size = parseInt(req.query.size, 10);
  if (!Number.isFinite(size) || size <= 0) size = 32;
  if (size > 200) size = 200;
  const noCache = req.query.fresh === '1' || req.query.nocache === '1';

  if (!STORES[store]) {
    return res
      .status(400)
      .json({ error: `unknown store '${store}'`, validStores: Object.keys(STORES) });
  }
  if (!query) {
    return res.status(400).json({ error: "missing required 'query' param" });
  }

  if (noCache) resultCache.delete(cacheKey(store, query, size));

  try {
    const data = await getSearch(store, query, size);
    res.json(data);
  } catch (err) {
    const code = err && err.status ? 502 : 500;
    res.status(code).json({ error: (err && err.message) || 'proxy error' });
  }
});

// Warm the cache without waiting for the full result — returns immediately.
// Base44 can call this first, then call /search shortly after for a fast hit.
app.get('/warm', (req, res) => {
  const store = String(req.query.store || '').toLowerCase();
  const query = String(req.query.query || '').trim();
  let size = parseInt(req.query.size, 10);
  if (!Number.isFinite(size) || size <= 0) size = 32;
  if (size > 200) size = 200;
  if (!STORES[store] || !query) {
    return res.status(400).json({ error: 'store and query required' });
  }
  getSearch(store, query, size).catch(() => {}); // fire and forget
  res.json({ warming: true, store, query });
});

if (require.main === module) {
  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`SelfPoint proxy (unblocker) listening on :${PORT}`);
    if (!PROXY_API_KEY) console.warn('WARNING: PROXY_API_KEY is not set.');
    if (!SCRAPERAPI_API_KEY) console.warn('WARNING: SCRAPERAPI_API_KEY is not set.');
  });
}

module.exports = { app, normalize, buildUrls, extractJson, STORES };
