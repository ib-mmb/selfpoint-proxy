# SelfPoint Cloudflare-bypass proxy

A tiny Node.js + Playwright service that solves the Cloudflare "Under Attack"
challenge for SelfPoint/Stor.ai grocery storefronts and forwards their `/v2`
API calls from **inside the browser context**, so the IP-bound `cf_clearance`
cookie stays valid. Your Base44/Deno backend calls this proxy instead of
hitting SelfPoint directly.

It does one thing: **solve Cloudflare and forward SelfPoint API calls.**

## What it returns

One normalized product feed per search, merging three upstream calls:

- retailer-level products (barcode/UPC),
- branch-level products (price + stock),
- specials feed (sale prices).

```jsonc
{
  "store": "shlomies",
  "total": 844,
  "products": [
    {
      "storeProductId": 9284027,
      "name": "Devash Vanilla Milk - 1/2 Gallon",
      "brand": "Devash Farms",
      "size": "1.89 Liter",       // derived: weight + " " + unitOfMeasure.names[2]
      "barcode": "856182002222",  // from the retailer-level index
      "regularPrice": 3.99,       // from branch.regularPrice
      "salePrice": null,          // from the specials map, or null
      "isOnSale": false,
      "isOutOfStock": false,
      "aisleName": "Milk Fridge",
      "imageUrl": "https://d226b0iufwcjmj.cloudfront.net/.../medium.jpg"
    }
  ]
}
```

## Endpoints

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| GET | `/health` | none | `{ "status": "ok" }` |
| GET | `/search?store=&query=&size=` | `x-proxy-key` | main endpoint |

`store` is `shlomies` or `refresh`. `query` is the search term (required).
`size` defaults to 32 (capped at 200).

### Call it

```bash
curl "https://your-proxy.example.com/search?store=shlomies&query=milk&size=32" \
  -H "x-proxy-key: YOUR_SECRET"

curl "https://your-proxy.example.com/search?store=refresh&query=milk&size=32" \
  -H "x-proxy-key: YOUR_SECRET"
```

## Stores

| Store | Host | Retailer ID | Branch ID |
|-------|------|-------------|-----------|
| Shlomie's | www.shlomies.com | 1180 | 1355 |
| Refresh | www.refreshsupermarket.com | 1336 | 1990 |

## Environment variables

| Var | Default | Purpose |
|-----|---------|---------|
| `PORT` | `3000` | listen port |
| `PROXY_API_KEY` | *(required)* | shared secret checked against the `x-proxy-key` header. If unset, `/search` returns 500. |

Copy `.env.example` to `.env` for local dev and set a strong key
(`openssl rand -hex 32`).

## Run locally

```bash
npm install
npx playwright install chromium   # runs automatically via postinstall
PROXY_API_KEY=dev-secret npm start
# in another shell:
curl "http://localhost:3000/search?store=shlomies&query=milk" -H "x-proxy-key: dev-secret"
```

Playwright's own machine may also need OS libraries. On a bare Linux box:

```bash
npx playwright install-deps chromium
```

## Run with Docker

The image is based on `mcr.microsoft.com/playwright`, which already contains
Chromium and every system dependency — nothing else to install.

```bash
docker build -t selfpoint-proxy .
docker run -p 3000:3000 -e PROXY_API_KEY=your-secret selfpoint-proxy
```

## Deploy

The container needs a real Chromium, so pick a host that runs Docker images (a
plain "Node buildpack" won't have the browser libraries).

### Fly.io
```bash
fly launch --no-deploy          # generates fly.toml; keep internal_port = 3000
fly secrets set PROXY_API_KEY=your-secret
fly deploy
```
Give it enough RAM — Chromium is memory-hungry. Use a `shared-cpu-1x` with at
least **512MB–1GB** (`fly scale memory 1024`).

### Render
- New → **Web Service** → **Deploy from a Dockerfile**.
- Health check path: `/health`.
- Add env var `PROXY_API_KEY`.
- Instance type: at least 512MB RAM (1GB recommended).

### Railway
- New Project → Deploy from repo (Railway auto-detects the `Dockerfile`).
- Variables → add `PROXY_API_KEY`.
- Railway sets `PORT` automatically; the server already reads it.

> Tip: on any host, set memory to ~1GB. If you see the browser get OOM-killed,
> that's the cause. The `--disable-dev-shm-usage` flag is already set to avoid
> the small `/dev/shm` crashes common in containers.

## Notes on Cloudflare handling

- One persistent browser **context per store** is created lazily on first use
  and **reused** across requests, so the challenge is solved only once.
- Before trusting a session, the proxy probes a cheap API call and confirms a
  200.
- If any upstream call later returns **403** (clearance expired), the session
  is torn down and rebuilt, then the search is retried **once** automatically.
- A per-store lock ensures two concurrent first-requests don't both try to
  solve the challenge.

## Wiring into Base44

From your Base44 backend function, call:

```
GET {PROXY_URL}/search?store=shlomies&query={term}&size=32
header: x-proxy-key: {PROXY_API_KEY}
```

and use the normalized `products[]` directly — no further joining needed.
