// 雙北捷運 YouBike API proxy — Cloudflare Worker 版（獨立新專案）
// 不碰現有 bus-api-tw Worker；TDX Secret 只讀 env，絕不寫進程式碼。
//
// 前端呼叫：
//   GET /api/metro/{Station|Line|StationOfLine|LiveBoard|Alert|StationTimeTable|
//                   FirstLastTimetable|Frequency|ODFare}/{TRTC|NTMC}?$filter=...
//   GET /api/bike/{Station|Availability}/City/{Taipei|NewTaipei}?$filter=...&$spatialFilter=nearby(lat,lon,m)
//   GET /health
//
// Secrets（wrangler secret put 或 Cloudflare 後台設定）：
//   TDX_CLIENT_ID, TDX_CLIENT_SECRET
// Vars：
//   ALLOWED_ORIGINS  逗號分隔，正式站請設 "https://cpmrm.github.io"
//                    本機測試可暫加 "http://localhost:8000,http://127.0.0.1:8000"，上線後移除。
//                    未設定時只允許 https://cpmrm.github.io（不開放 *，避免被當跳板）。
// KV（強烈建議綁定，見 README 部署步驟）：
//   METRO_CACHE  Workers KV namespace（後台建 metro-cache 後綁定此名）。
//   workers.dev 上 Cache API 存不住（2026-12-13 bus-api-tw 事故實證）：
//   只靠 Cache API 時 token 幾乎每次重換、回應無快取，尖峰撞 TDX 限流 429/502。
//   綁 KV 後 token 與回應快取跨 isolate 共用；未綁定時 fallback 記憶體+Cache API，不會壞。

const TDX_TOKEN_URL =
  'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const TDX_API_BASE = 'https://tdx.transportdata.tw/api/basic/v2';
const DEFAULT_ORIGIN = 'https://cpmrm.github.io';

const METRO_RESOURCES = new Set([
  'Station', 'Line', 'StationOfLine', 'LiveBoard', 'Alert',
  'StationTimeTable', 'FirstLastTimetable', 'Frequency', 'ODFare', 'S2STravelTime',
]);
const METRO_SYSTEMS = new Set(['TRTC', 'NTMC']);
// LiveBoard 只支援 TRTC/KRTC/TYMC/KLRT（TDX 限制）；NTMC 直接擋下並回明確錯誤，
// 前端對 NTMC 只用時刻表推導，不要讓它打到上游吃 400。
const LIVEBOARD_SYSTEMS = new Set(['TRTC']);
const BIKE_RESOURCES = new Set(['Station', 'Availability']);
const BIKE_CITIES = new Set(['Taipei', 'NewTaipei']);

// 快取秒數：靜態（站/線/時刻表）長快取；即時（LiveBoard/Availability）短快取；Alert 中等。
const CACHE_TTL = {
  'metro:Station': 6 * 60 * 60,
  'metro:Line': 6 * 60 * 60,
  'metro:StationOfLine': 6 * 60 * 60,
  'metro:StationTimeTable': 6 * 60 * 60,
  'metro:FirstLastTimetable': 6 * 60 * 60,
  'metro:Frequency': 24 * 60 * 60, // 全系統班距 17KB 靜態，長快取
  'metro:ODFare': 6 * 60 * 60,
  'metro:S2STravelTime': 24 * 60 * 60,
  'metro:Alert': 10 * 60,
  'metro:LiveBoard': 15,
  'bike:Station': 6 * 60 * 60,
  'bike:Availability': 30,
};
const REALTIME_KEYS = new Set(['metro:LiveBoard', 'bike:Availability']);
const staleTtlSeconds = (key) => (REALTIME_KEYS.has(key) ? 600 : 86400);

// $filter 白名單：只允許前端會用的形式，避免 proxy 被當任意 TDX 查詢跳板燒額度。
// 支援單一條件、兩個條件以 and 連接、StationUID 以 or 連接（附近 YouBike 批次查車數）。
const FILTER_ATOMS = [
  /^StationID eq '[A-Za-z0-9_-]{1,20}'$/,
  /^StationUID eq '[A-Za-z0-9_-]{1,30}'$/,
  /^LineID eq '[A-Za-z0-9_-]{1,20}'$/,
  /^DestinationStationID eq '[A-Za-z0-9_-]{1,20}'$/,
  /^OriginStationID eq '[A-Za-z0-9_-]{1,20}'$/,
  /^ServiceStatus eq [0-9]$/,
  /^contains\(StationName\/Zh_tw,\s*'[^']{1,30}'\)$/,
];
function isAllowedFilter(filter) {
  if (!filter) return false;
  const orParts = filter.split(/\s+or\s+/);
  if (orParts.length > 1) {
    return orParts.length <= 24 &&
      orParts.every((p) => /^StationUID eq '[A-Za-z0-9_-]{1,30}'$/.test(p.trim()));
  }
  const andParts = filter.split(/\s+and\s+/);
  return andParts.length <= 2 &&
    andParts.every((p) => FILTER_ATOMS.some((re) => re.test(p.trim())));
}
// 不帶 $filter 也允許的資源（全量但有長快取，或本來就該全查）
const NO_FILTER_OK = new Set([
  'metro:Station', 'metro:Line', 'metro:StationOfLine', 'metro:Alert',
  'metro:Frequency', 'metro:LiveBoard', 'metro:S2STravelTime', 'bike:Station', 'bike:Availability',
]);

class UpstreamError extends Error {
  constructor(stage, upstreamStatus) {
    super(`Upstream ${stage} request failed${upstreamStatus ? `: HTTP ${upstreamStatus}` : ''}`);
    this.stage = stage;
    this.upstreamStatus = upstreamStatus ?? null;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function retryAfterMs(res) {
  const value = res?.headers?.get?.('Retry-After');
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.min(5000, Math.max(0, ms));
}
function edgeCache() {
  return typeof caches !== 'undefined' ? caches.default : null;
}
function kv(env) {
  const store = env?.METRO_CACHE;
  return store && typeof store.get === 'function' && typeof store.put === 'function'
    ? store : null;
}

// Token 快取：isolate 記憶體 -> KV（跨 isolate 共用，正式路徑）
// -> Cache API（未綁 KV 時的 fallback；workers.dev 上存不住，只當聊勝於無）。
const TOKEN_CACHE_KEY = 'https://metro-bike-api-tw.internal/tdx-token-v1';
const TOKEN_KV_KEY = 'tdx-token-v1';
let cachedToken = null;
let tokenExpiresAt = 0;
let tokenPromise = null;

function acceptToken(data) {
  if (data?.token && data.expiresAt > Date.now() + 60_000) {
    cachedToken = data.token;
    tokenExpiresAt = data.expiresAt;
    return cachedToken;
  }
  return null;
}
async function readTokenFromCache(env) {
  const store = kv(env);
  if (store) {
    try {
      const hit = acceptToken(await store.get(TOKEN_KV_KEY, 'json'));
      if (hit) return hit;
    } catch { /* KV 讀失敗就往下 fallback */ }
  }
  const cache = edgeCache();
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(TOKEN_CACHE_KEY));
    if (!hit) return null;
    return acceptToken(await hit.json());
  } catch { /* 當沒快取 */ }
  return null;
}
async function writeTokenToCache(env, token, expiresAt) {
  const ttl = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) - 60);
  const store = kv(env);
  if (store) {
    try {
      await store.put(TOKEN_KV_KEY, JSON.stringify({ token, expiresAt }),
        { expirationTtl: ttl });
      return;
    } catch { /* 落到 Cache API fallback */ }
  }
  const cache = edgeCache();
  if (!cache) return;
  try {
    await cache.put(
      new Request(TOKEN_CACHE_KEY),
      new Response(JSON.stringify({ token, expiresAt }), {
        headers: { 'content-type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
      }),
    );
  } catch { /* 記憶體快取還在 */ }
}
async function fetchNewToken(env) {
  const backoffs = [500, 1500];
  let lastError = null;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    let res = null;
    try {
      res = await fetch(TDX_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: env.TDX_CLIENT_ID,
          client_secret: env.TDX_CLIENT_SECRET,
        }),
      });
    } catch {
      lastError = new UpstreamError('token', null);
    }
    if (res?.ok) {
      const data = await res.json();
      cachedToken = data.access_token;
      tokenExpiresAt = Date.now() + (data.expires_in || 86400) * 1000;
      await writeTokenToCache(env, cachedToken, tokenExpiresAt);
      return cachedToken;
    }
    if (res) {
      lastError = new UpstreamError('token', res.status);
      if (res.status !== 429 && res.status < 500) throw lastError;
    }
    if (attempt < backoffs.length) {
      await sleep(retryAfterMs(res) ?? backoffs[attempt] + Math.random() * 250);
    }
  }
  throw lastError;
}
async function getAccessToken(env, forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() < tokenExpiresAt - 60_000) return cachedToken;
  if (!forceRefresh && tokenPromise) return tokenPromise;
  tokenPromise = (async () => {
    if (!forceRefresh) {
      const fromCache = await readTokenFromCache(env);
      if (fromCache) return fromCache;
    }
    return fetchNewToken(env);
  })();
  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGIN)
    .split(',').map((s) => s.trim()).filter(Boolean);
  const allowOrigin = allowed.includes(origin) ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}
function jsonResponse(request, env, status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...corsHeaders(request, env), ...extraHeaders },
  });
}

async function fetchFromTdx(env, upstreamUrl, forceRefresh = false) {
  const token = await getAccessToken(env, forceRefresh);
  let res;
  try {
    res = await fetch(upstreamUrl, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
  } catch {
    throw new UpstreamError('api', null);
  }
  if (res.status === 401 && !forceRefresh) return fetchFromTdx(env, upstreamUrl, true);
  return res;
}

const staleKey = (upstreamUrl) => new Request(`${upstreamUrl}&x-stale-copy=1`, { method: 'GET' });
function scheduleCacheWrite(ctx, promise) {
  const safe = Promise.resolve(promise).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(safe);
  return safe;
}
// KV key 上限 512 bytes，Availability 的 or-filter URL 會超過，一律 hash。
async function kvResponseKey(upstreamUrl) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(upstreamUrl));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return 'resp:' + hex;
}
// 回應快取條目：{savedAt, ttl, staleTtl, body}。KV expirationTtl 用 staleTtl
// （副本存得比新鮮期久），新鮮與否由 savedAt+ttl 判斷，過期但未過 staleTtl
// 的副本在上游 429/5xx 時當 STALE 回。未綁 KV 時 fallback Cache API
// （fresh 副本 + x-stale-copy 副本，workers.dev 上存不住、只當 fallback）。
async function readCachedEntry(env, upstreamUrl) {
  const store = kv(env);
  if (store) {
    try {
      const entry = await store.get(await kvResponseKey(upstreamUrl), 'json');
      if (entry && typeof entry.body === 'string' && Number.isFinite(entry.savedAt)) {
        return { ...entry, source: 'kv' };
      }
    } catch { /* KV 讀失敗就當沒快取 */ }
    return null;
  }
  const cache = edgeCache();
  if (!cache) return null;
  try {
    const fresh = await cache.match(new Request(upstreamUrl, { method: 'GET' }));
    if (fresh) {
      return { body: await fresh.text(), savedAt: Date.now(), ttl: Infinity,
               staleTtl: Infinity, source: 'cache-api' };
    }
    const stale = await cache.match(staleKey(upstreamUrl));
    if (stale) {
      const storedAt = Number(stale.headers.get('X-Stale-At')) || 0;
      return { body: await stale.text(), savedAt: storedAt, ttl: 0,
               staleTtl: Infinity, source: 'cache-api' };
    }
  } catch { /* 當沒快取 */ }
  return null;
}
const entryAgeSeconds = (entry) => Math.max(0, (Date.now() - entry.savedAt) / 1000);
function entryResponse(entry, request, env, cacheState) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'Cache-Control': cacheState === 'HIT'
      ? `public, max-age=${Math.max(0, Math.floor(entry.ttl - entryAgeSeconds(entry)))}`
      : 'no-store',
    'X-Cache': cacheState,
    'X-Cache-Source': entry.source || 'kv',
    ...corsHeaders(request, env),
  };
  if (cacheState === 'STALE') headers['X-Stale-Age'] = String(Math.round(entryAgeSeconds(entry)));
  return new Response(entry.body, { status: 200, headers });
}
// 即時資料 KV 寫入節流：免費 KV 每天 1000 次寫入，LiveBoard/Availability
// 每 15-30 秒一個新鮮期、全量寫會燒光額度。stale 副本最多每 5 分鐘刷新一次
// 即可（stale 上限 10 分鐘）；靜態/Alert 照常寫（次數很少）。
const REALTIME_KV_WRITE_MIN_INTERVAL = 300;
async function writeCachedEntry(env, ctx, upstreamUrl, key, ttl, bodyText, existingEntry) {
  const staleTtl = staleTtlSeconds(key);
  const store = kv(env);
  if (store) {
    if (REALTIME_KEYS.has(key) && existingEntry &&
        entryAgeSeconds(existingEntry) < REALTIME_KV_WRITE_MIN_INTERVAL) return;
    const entry = { savedAt: Date.now(), ttl, staleTtl, body: bodyText };
    await scheduleCacheWrite(ctx, store.put(
      await kvResponseKey(upstreamUrl), JSON.stringify(entry),
      { expirationTtl: Math.max(60, staleTtl) }));
    return;
  }
  const cache = edgeCache();
  if (!cache) return;
  const fresh = new Response(bodyText, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8',
               'Cache-Control': `public, max-age=${ttl}` },
  });
  const stale = new Response(bodyText, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8',
               'Cache-Control': `public, max-age=${staleTtl}`,
               'X-Stale-At': String(Date.now()) },
  });
  await scheduleCacheWrite(ctx, Promise.all([
    cache.put(new Request(upstreamUrl, { method: 'GET' }), fresh),
    cache.put(staleKey(upstreamUrl), stale),
  ]));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    if (request.method !== 'GET') {
      return jsonResponse(request, env, 405, { error: 'Method not allowed' });
    }
    if (url.pathname === '/health' || url.pathname === '/api') {
      return jsonResponse(request, env, 200, { ok: true, service: 'metro-bike-api-tw' });
    }

    let key = null;
    let upstreamPath = null;
    const metroMatch = url.pathname.match(/^\/api\/metro\/([A-Za-z0-9]+)\/([A-Za-z]+)$/);
    const bikeMatch = url.pathname.match(/^\/api\/bike\/([A-Za-z]+)\/City\/([A-Za-z]+)$/);
    if (metroMatch) {
      const [, resource, system] = metroMatch;
      if (!METRO_RESOURCES.has(resource) || !METRO_SYSTEMS.has(system)) {
        return jsonResponse(request, env, 404, { error: 'Unsupported metro resource or system' });
      }
      if (resource === 'LiveBoard' && !LIVEBOARD_SYSTEMS.has(system)) {
        return jsonResponse(request, env, 400, {
          error: 'LiveBoard not supported for this system',
          detail: 'TDX LiveBoard only supports TRTC/KRTC/TYMC/KLRT; use StationTimeTable instead.',
        });
      }
      key = `metro:${resource}`;
      upstreamPath = `/Rail/Metro/${resource}/${system}`;
    } else if (bikeMatch) {
      const [, resource, city] = bikeMatch;
      if (!BIKE_RESOURCES.has(resource) || !BIKE_CITIES.has(city)) {
        return jsonResponse(request, env, 404, { error: 'Unsupported bike resource or city' });
      }
      key = `bike:${resource}`;
      upstreamPath = `/Bike/${resource}/City/${city}`;
    } else {
      return jsonResponse(request, env, 404, { error: 'Not found' });
    }

    if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
      return jsonResponse(request, env, 500, { error: 'TDX credentials not configured' });
    }

    const filter = url.searchParams.get('$filter') || '';
    const spatial = url.searchParams.get('$spatialFilter') || '';
    const topRaw = url.searchParams.get('$top') || '';
    // 未知參數一律擋（$format 允許但忽略，一律回 JSON）
    for (const name of url.searchParams.keys()) {
      if (!['$filter', '$spatialFilter', '$top', '$format'].includes(name)) {
        return jsonResponse(request, env, 400, { error: `Unsupported parameter: ${name}` });
      }
    }
    const spatialOk = !spatial ||
      ((key === 'bike:Station' || key === 'bike:Availability' || key === 'metro:Station') &&
        /^nearby\(\d{1,3}\.\d{1,8},\s*\d{1,3}\.\d{1,8},\s*\d{1,5}\)$/.test(spatial));
    if (!spatialOk) return jsonResponse(request, env, 400, { error: 'Unsupported $spatialFilter' });
    const filterOk = filter ? isAllowedFilter(filter) : NO_FILTER_OK.has(key) || Boolean(spatial);
    if (!filterOk) return jsonResponse(request, env, 400, { error: 'Unsupported $filter' });
    let top = '';
    if (topRaw) {
      const n = Number(topRaw);
      if (!Number.isInteger(n) || n < 1 || n > 2000) {
        return jsonResponse(request, env, 400, { error: 'Unsupported $top' });
      }
      top = String(n);
    }

    const ttl = CACHE_TTL[key] ?? 30;
    const upstreamUrl = `${TDX_API_BASE}${upstreamPath}?` + [
      filter ? `$filter=${encodeURIComponent(filter)}` : '',
      spatial ? `$spatialFilter=${encodeURIComponent(spatial)}` : '',
      top ? `$top=${top}` : '',
      '$format=JSON',
    ].filter(Boolean).join('&');

    const cachedEntry = await readCachedEntry(env, upstreamUrl);
    if (cachedEntry && entryAgeSeconds(cachedEntry) < Math.min(cachedEntry.ttl, ttl)) {
      return entryResponse(cachedEntry, request, env, 'HIT');
    }
    const staleEntry = cachedEntry &&
      entryAgeSeconds(cachedEntry) <= Math.min(cachedEntry.staleTtl, staleTtlSeconds(key))
      ? cachedEntry : null;

    let upstream;
    try {
      upstream = await fetchFromTdx(env, upstreamUrl);
    } catch (err) {
      if (staleEntry) return entryResponse(staleEntry, request, env, 'STALE');
      // 明確回忙碌，不要假裝查無資料；token 被限流也帶 Retry-After 讓前端退避
      const status = err?.upstreamStatus === 429 ? 429 : 502;
      return jsonResponse(request, env, status, {
        error: 'Upstream request failed',
        upstreamStatus: err?.upstreamStatus ?? null,
        stage: err?.stage ?? 'api',
      }, { 'Retry-After': '15', 'X-Cache': 'MISS' });
    }
    if (upstream.status === 429 || upstream.status >= 500) {
      if (staleEntry) return entryResponse(staleEntry, request, env, 'STALE');
      // 沒有 stale 才透傳忙碌，並保證帶 Retry-After（上游沒給就給 30 秒）
      const bodyText = await upstream.text();
      return new Response(bodyText, {
        status: upstream.status,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Cache': 'MISS',
          'Retry-After': upstream.headers.get('Retry-After') || '30',
          ...corsHeaders(request, env),
        },
      });
    }

    const bodyText = await upstream.text();
    const response = new Response(bodyText, {
      status: upstream.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'Cache-Control': upstream.ok ? `public, max-age=${ttl}` : 'no-store',
        'X-Cache': 'MISS',
        'X-Cache-Source': kv(env) ? 'kv' : 'cache-api',
        ...corsHeaders(request, env),
      },
    });
    if (upstream.ok) {
      await writeCachedEntry(env, ctx, upstreamUrl, key, ttl, bodyText, cachedEntry);
    }
    return response;
  },
};
