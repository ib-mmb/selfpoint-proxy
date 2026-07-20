'use strict';

/**
 * SelfPoint (Stor.ai) Cloudflare-bypass proxy.
 *
 * Launches a headless Chromium browser, solves each store's Cloudflare
 * "Just a moment..." challenge once, and then forwards SelfPoint /v2 API
 * requests from inside that browser context so the IP-bound cf_clearance
 * cookie stays valid. Returns a single normalized product feed.
 */

const express = require('express');
const { chromium } = require('playwright');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || '3000', 10);
const PROXY_API_KEY = process.env.PROXY_API_KEY || '';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const STORES = {
  shlomies: { host: 'www.shlomies.com', retailerId: 1180, branchId: 1355 },
  refresh: { host: 'www.refreshsupermarket.com', retailerId: 1336, branchId: 1990 },
};

const LANG = 2; // languageId 2 = English
const APP_ID = 4; // web storefront

// ---------------------------------------------------------------------------
// Browser session management (one persistent context + page per store)
// ---------------------------------------------------------------------------

let browserPromise = null;
const sessions = new Map(); // store -> { context, page }
const locks = new Map(); // store -> Promise (serializes challenge solving)

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    });
  }
  return browserPromise;
}

/** Run `fn` under a per-store lock so we never solve a challenge twice at once. */
function withLock(store, fn) {
  const prev = locks.get(store) || Promise.resolve();
  const next = prev.then(fn, fn);
  // Keep the chain alive but swallow errors so one failure doesn't poison it.
  locks.set(store, next.catch(() => {}));
  return next;
}

async function createSession(store) {
  const cfg = STORES[store];
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
  });
  const page = await context.newPage();
  const session = { context, page };
  await solveChallenge(session, cfg);
  sessions.set(store, session);
  return session;
}

/** Navigate to the store home and wait for Cloudflare to clear. */
async function solveChallenge(session, cfg) {
  const { page } = session;
  await page.goto(`https://${cfg.host}/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });

  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const title = await page.title().catch(() => '');
    const challenged = /just a moment|attention required|checking your browser/i.test(title);
    if (!challenged) {
      // Confirm the API is actually reachable before we trust the session.
      const ok = await probe(page, cfg);
      if (ok) return;
    }
    await page.waitForTimeout(1500);
  }
  throw new Error(`Cloudflare challenge not solved for ${cfg.host}`);
}

/** Quick 200-check against a cheap API call. */
async function probe(page, cfg) {
  const url =
    `https://${cfg.host}/v2/retailers/${cfg.retailerId}/products` +
    `?appId=${APP_ID}&query=milk&languageId=${LANG}&from=0&size=1&minScore=0`;
  try {
    const status = await page.evaluate(async (u) => {
      const r = await fetch(u, { headers: { Accept: 'application/json' }, credentials: 'include' });
      return r.status;
    }, url);
    return status === 200;
  } catch (_) {
    return false;
  }
}

async function getSession(store) {
  const existing = sessions.get(store);
  if (existing) return existing;
  return withLock(store, async () => {
    // Another request may have created it while we waited for the lock.
    const again = sessions.get(store);
    if (again) return again;
    return createSession(store);
  });
}

/** Discard a dead session so the next call rebuilds it. */
async function resetSession(store) {
  const s = sessions.get(store);
  sessions.delete(store);
  if (s) {
    try { await s.context.close(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// In-browser fetching
// ---------------------------------------------------------------------------

/**
 * Fetch several URLs in parallel from inside the browser context.
 * Returns an array of { status, body }.
 */
async function fetchAll(page, urls) {
  return page.evaluate(async (list) => {
    const results = await Promise.all(
      list.map(async (u) => {
        try {
          const r = await fetch(u, {
            headers: { Accept: 'application/json' },
            credentials: 'include',
          });
          return { status: r.status, body: await r.text() };
        } catch (e) {
          return { status: 0, body: String((e && e.message) || e) };
        }
      })
    );
    return results;
  }, urls);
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
  // Templates look like: .../{{size}}.{{extension||'jpg'}}
  return url
    .replace(/\{\{\s*size[^}]*\}\}/g, 'medium')
    .replace(/\{\{\s*extension[^}]*\}\}/g, 'jpg');
}

/** Lowest promo price across all levels/gifts of a special. */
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
      regularPrice,
      salePrice,
      isOnSale: salePrice != null && (regularPrice == null || salePrice < regularPrice),
      isOutOfStock: !!branch.isOutOfStock,
      aisleName: branch.aisleName || null,
      imageUrl: pickImage(bp) || pickImage(rp),
    };
  });

  const total =
    (branchData && branchData.total) != null
      ? branchData.total
      : (retailerData && retailerData.total) || products.length;

  return { store, total, products };
}

// ---------------------------------------------------------------------------
// Core search (with one automatic retry on 403 / expired clearance)
// ---------------------------------------------------------------------------

function parseJson(res, label) {
  if (!res || res.status !== 200) {
    const err = new Error(`${label} returned status ${res ? res.status : 'none'}`);
    err.status = res ? res.status : 0;
    throw err;
  }
  try {
    return JSON.parse(res.body);
  } catch (_) {
    const err = new Error(`${label} returned non-JSON body`);
    err.status = res.status;
    throw err;
  }
}

async function runSearch(store, query, size, attempt = 0) {
  const cfg = STORES[store];
  const session = await getSession(store);
  const { retailer, branch, specials } = buildUrls(cfg, query, size);

  const [retailerRes, branchRes, specialsRes] = await fetchAll(session.page, [
    retailer,
    branch,
    specials,
  ]);

  const anyForbidden = [retailerRes, branchRes, specialsRes].some((r) => r && r.status === 403);
  if (anyForbidden && attempt === 0) {
    // Clearance likely expired — rebuild the session and retry once.
    await resetSession(store);
    return runSearch(store, query, size, attempt + 1);
  }

  const retailerData = parseJson(retailerRes, 'retailer products');
  const branchData = parseJson(branchRes, 'branch products');
  // Specials are best-effort: if they fail, continue with no sale prices.
  let specialsData = { specials: [] };
  if (specialsRes && specialsRes.status === 200) {
    try { specialsData = JSON.parse(specialsRes.body); } catch (_) {}
  }

  return normalize(store, retailerData, branchData, specialsData);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Shared-secret auth for everything except /health.
app.use((req, res, next) => {
  if (!PROXY_API_KEY) {
    return res.status(500).json({ error: 'PROXY_API_KEY is not configured on the server' });
  }
  if (req.get('x-proxy-key') !== PROXY_API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

app.get('/search', async (req, res) => {
  const store = String(req.query.store || '').toLowerCase();
  const query = String(req.query.query || '').trim();
  let size = parseInt(req.query.size, 10);
  if (!Number.isFinite(size) || size <= 0) size = 32;
  if (size > 200) size = 200;

  if (!STORES[store]) {
    return res
      .status(400)
      .json({ error: `unknown store '${store}'`, validStores: Object.keys(STORES) });
  }
  if (!query) {
    return res.status(400).json({ error: "missing required 'query' param" });
  }

  try {
    const data = await runSearch(store, query, size);
    res.json(data);
  } catch (err) {
    const code = err && err.status === 403 ? 502 : 500;
    res.status(code).json({ error: (err && err.message) || 'proxy error' });
  }
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

function startShutdownHandlers(server) {
  async function shutdown() {
    try { server.close(); } catch (_) {}
    for (const [store] of sessions) {
      await resetSession(store);
    }
    if (browserPromise) {
      try { (await browserPromise).close(); } catch (_) {}
    }
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Only start the HTTP server when run directly (`node server.js`), so the
// module can be imported for testing without binding a port.
if (require.main === module) {
  const server = app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`SelfPoint proxy listening on :${PORT}`);
    if (!PROXY_API_KEY) {
      // eslint-disable-next-line no-console
      console.warn('WARNING: PROXY_API_KEY is not set — /search will reject all requests.');
    }
  });
  startShutdownHandlers(server);
}

module.exports = { app, normalize, buildUrls, pickSize, pickImage, specialPrice, STORES };
