// api/lib/geo.js — best-effort geolocation with a source chain and provenance.
//
// Why a chain: every free geo source drops in some way — rate limits (ip-api is
// 45/min), outages, or fields silently going missing. A single provider is a
// single point of failure for the map AND for abuse detection. So we try several
// and RECORD WHICH ONE ANSWERED, because a location you cannot attribute is a
// location you should not act on.
//
// Privacy posture (deliberate):
//   * coordinates are rounded to 2dp (~1.1 km) — enough for a map, not a house
//   * the raw IP is NOT stored here; callers keep it where they already keep it
//   * every value carries `source`, and `country_only` marks a coarse answer so
//     nobody mistakes "Cloudflare said FR" for "this node is in Paris"
//
// A MaxMind GeoLite2 .mmdb reader is the intended local backend (no rate limits,
// no outbound call) — it slots in first when GEOLITE2_DB is configured. It is
// not implemented here rather than half-implemented: without a .mmdb parser
// dependency it would be a lie.

const { clientIp } = require('./config');

const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;   // an IP's city basically never moves
const TIMEOUT_MS = 4000;
const cache = new Map();                      // ip -> { geo, at }

const FIELDS = 'status,message,country,countryCode,region,regionName,city,lat,lon,isp,org,as,query';

// Ordered: cheapest & most reliable first. Each returns normalized geo or null.
const SOURCES = [
  {
    id: 'ip-api',
    url: (ip) => `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${FIELDS}`,
    parse: (d) => (d && d.status !== 'fail') ? norm('ip-api', {
      lat: d.lat, lon: d.lon, city: d.city, region: d.regionName,
      country: d.country, asn: d.as, isp: d.isp,
    }) : null,
  },
  {
    id: 'ipwho',
    url: (ip) => `https://ipwho.is/${encodeURIComponent(ip)}`,
    parse: (d) => (d && d.success !== false) ? norm('ipwho', {
      lat: d.latitude, lon: d.longitude, city: d.city, region: d.region,
      country: d.country, asn: d.connection && d.connection.asn,
      isp: d.connection && d.connection.isp,
    }) : null,
  },
];

function norm(source, v) {
  const r2 = (n) => (typeof n === 'number' && Number.isFinite(n))
    ? Math.round(n * 100) / 100 : null;   // ~1.1 km — a map dot, not an address
  return {
    lat: r2(v.lat), lon: r2(v.lon),
    city: str(v.city, 64), region: str(v.region, 64),
    country: str(v.country, 64),
    asn: str(v.asn, 48), isp: str(v.isp, 64),
    country_only: !r2(v.lat),
    source,                 // the SOURCE ID — never the raw payload: ip-api's
                            // response contains `query` = the client's full IP,
                            // and this table backs a public endpoint.
    fetched_at: Math.floor(Date.now() / 1000),
  };
}

function str(v, n) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, n) : null;
}

// RFC1918 / loopback / link-local — never worth an outbound lookup.
function isPublicIp(ip) {
  if (!ip) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return false;
    if (a === 0 || a >= 224) return false;
    return true;
  }
  return /^[0-9a-fA-F:]+$/.test(ip) && !ip.startsWith('fe80') && !ip.startsWith('::1');
}

async function fromHeader(req) {
  // Cloudflare sets this when the zone is proxied — free, instant, no call.
  // Country only, so it is explicitly marked country_only.
  const cc = req && (req.headers['cf-ipcountry'] || req.headers['cf-ipcountry']);
  if (!cc || cc === 'XX' || cc === 'T1') return null;
  return {
    lat: null, lon: null, city: null, region: null, country: cc,
    asn: null, isp: null, country_only: true,
    source: 'cloudflare-header', fetched_at: Math.floor(Date.now() / 1000),
  };
}

async function fetchJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'blnq/geo' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Resolve an IP, in source order, with a per-IP cache.
 * Returns `{ lat, lon, city, region, country, asn, isp, country_only, source }`
 * or `{ unavailable: true, source, reason }` — never throws, never invents.
 */
async function lookup(ip, req) {
  if (!isPublicIp(ip)) {
    return { unavailable: true, source: 'none', reason: 'not a public address' };
  }
  const hit = cache.get(ip);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.geo;

  const hdr = await fromHeader(req);

  for (const src of SOURCES) {
    try {
      const data = await fetchJson(src.url(ip));
      const geo = src.parse(data);
      if (geo && (geo.lat || geo.country)) {
        // Header country only wins if the API gave us nothing better.
        const out = (geo.lat ? geo : { ...geo, country: geo.country || (hdr && hdr.country) });
        cache.set(ip, { geo: out, at: Date.now() });
        return out;
      }
    } catch (_e) {
      continue;   // this source dropped — try the next, that is the whole point
    }
  }

  if (hdr) {                       // degraded, but real and attributed
    cache.set(ip, { geo: hdr, at: Date.now() });
    return hdr;
  }
  const out = { unavailable: true, source: 'all', reason: 'every geo source failed' };
  // Do NOT cache failures at full TTL — a transient outage would otherwise hide
  // a city for 30 days.
  cache.set(ip, { geo: out, at: Date.now() - (CACHE_TTL_MS - 5 * 60 * 1000) });
  return out;
}

function ipOf(req) {
  return clientIp(req) || (req.socket && req.socket.remoteAddress) || null;
}

function cacheSize() { return cache.size; }

module.exports = { lookup, ipOf, isPublicIp, cacheSize, SOURCES: SOURCES.map((s) => s.id) };
