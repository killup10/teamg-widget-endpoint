// API del sistema OTT: login de clientes, registro de dispositivos,
// entrega de playlists asignadas y panel admin. Sin dependencias externas.
const crypto = require('crypto');
const store = require('./ott-store');
const artworkFill = require('./artwork-fill');

const iconBufferCache = new Map();
const MAX_ICON_BUFFER_CACHE = 800;
const MAX_ICON_BUFFER_BYTES = 40 * 1024 * 1024;
let iconBufferTotalBytes = 0;

function cacheIconRow(iconId, rawData) {
  if (!iconId || !rawData || iconBufferCache.has(iconId)) return iconBufferCache.get(iconId) || null;
  try {
    const parts = String(rawData).split(',');
    const mime = (parts[0] && parts[0].match(/:(.*?);/)) ? parts[0].match(/:(.*?);/)[1] : 'image/png';
    const buf = Buffer.from(parts[1] || parts[0], 'base64');
    if (buf.length > 2 * 1024 * 1024) return { mime, buf };
    while ((iconBufferCache.size >= MAX_ICON_BUFFER_CACHE || (iconBufferTotalBytes + buf.length) > MAX_ICON_BUFFER_BYTES) && iconBufferCache.size > 0) {
      const oldestKey = iconBufferCache.keys().next().value;
      const oldestVal = iconBufferCache.get(oldestKey);
      if (oldestVal && oldestVal.buf) iconBufferTotalBytes = Math.max(0, iconBufferTotalBytes - oldestVal.buf.length);
      iconBufferCache.delete(oldestKey);
    }
    const entry = { mime, buf };
    iconBufferCache.set(iconId, entry);
    iconBufferTotalBytes += buf.length;
    return entry;
  } catch (e) {
    return null;
  }
}

function prewarmPlaylistIcons(cols, m3uText) {
  if (!cols || cols.mode !== 'mongo' || !cols.icons || typeof cols.icons.find !== 'function' || !m3uText) return;
  try {
    const missing = [];
    const seen = new Set();
    const re = /\/api\/ott\/icon\/([A-Za-z0-9_-]+)/g;
    let m;
    while ((m = re.exec(m3uText)) !== null && missing.length < 600) {
      const id = m[1];
      if (!seen.has(id) && !iconBufferCache.has(id)) {
        seen.add(id);
        missing.push(id);
      }
    }
    if (!missing.length) return;
    const batchSize = 150;
    (async () => {
      for (let b = 0; b < missing.length; b += batchSize) {
        const chunk = missing.slice(b, b + batchSize);
        const rows = await Promise.resolve(cols.icons.find({ _id: { $in: chunk } }));
        if (!Array.isArray(rows)) continue;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i] && rows[i]._id && rows[i].data) {
            cacheIconRow(String(rows[i]._id), rows[i].data);
          }
        }
      }
    })().catch(() => {});
  } catch (e) {}
}

const secret = () => process.env.TOKEN_SECRET || process.env.ADMIN_KEY || 'dev-secret';
const ADMIN = () => process.env.ADMIN_KEY || '';

function safeEqualStrings(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || !s2 || s1.length !== s2.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(s1, 'utf8'), Buffer.from(s2, 'utf8'));
  } catch (e) {
    return false;
  }
}

const loginFailures = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

function clientIpOf(req) {
  if (!req || !req.headers) return 'local';
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(Array.isArray(cf) ? cf[0] : cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(Array.isArray(xff) ? xff[0] : xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || 'local';
}

function isLoginRateLimited(req, scope) {
  const key = scope + ':' + clientIpOf(req);
  const entry = loginFailures.get(key);
  if (!entry) return false;
  const now = Date.now();
  if (entry.lockedUntil && now < entry.lockedUntil) return true;
  if (now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILS;
}

function recordLoginFailure(req, scope) {
  const key = scope + ':' + clientIpOf(req);
  const now = Date.now();
  let entry = loginFailures.get(key);
  if (!entry || (now - entry.firstAt > LOGIN_WINDOW_MS && (!entry.lockedUntil || now >= entry.lockedUntil))) {
    entry = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_FAILS) {
    entry.lockedUntil = now + LOGIN_LOCK_MS;
  }
  if (loginFailures.size > 4000) {
    const oldest = loginFailures.keys().next().value;
    if (oldest) loginFailures.delete(oldest);
  }
  loginFailures.set(key, entry);
}

function clearLoginFailures(req, scope) {
  loginFailures.delete(scope + ':' + clientIpOf(req));
}

function isProdRuntime() {
  return Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === 'production' || process.env.MONGODB_URI);
}

function isBlockedIpv4Octets(a, b, blockLoopback) {
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || a > 255 || b < 0 || b > 255) return true;
  if (a === 0 || a === 10 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (blockLoopback && a === 127) return true;
  return false;
}

function isBlockedIpAddress(rawIp, blockLoopback) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!ip) return true;
  const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (m4) {
    const oct = [Number(m4[1]), Number(m4[2]), Number(m4[3]), Number(m4[4])];
    if (oct.some(n => n > 255)) return true;
    return isBlockedIpv4Octets(oct[0], oct[1], blockLoopback);
  }
  if (ip === '::') return true;
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return Boolean(blockLoopback);
  if (/^fe[89ab][0-9a-f]:/i.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^ff[0-9a-f]{2}:/i.test(ip)) return true;
  const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
  if (mappedDot) {
    const oct = [Number(mappedDot[1]), Number(mappedDot[2]), Number(mappedDot[3]), Number(mappedDot[4])];
    if (oct.some(n => n > 255)) return true;
    return isBlockedIpv4Octets(oct[0], oct[1], blockLoopback);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, blockLoopback);
  }
  return false;
}

function unwrapNestedStreamUrl(rawUrl) {
  let cur = String(rawUrl || '').trim();
  for (let depth = 0; depth < 5; depth++) {
    if (cur.indexOf('api/ott/stream') === -1 || cur.indexOf('url=') === -1) break;
    try {
      const u = new URL(cur, 'http://localhost');
      const inner = u.searchParams.get('url');
      if (!inner || inner === cur) break;
      cur = String(inner).trim();
    } catch (e) {
      break;
    }
  }
  return cur;
}

function isBlockedInternalUrl(rawUrl, options) {
  try {
    const unwrapped = unwrapNestedStreamUrl(rawUrl);
    if (!unwrapped) return true;
    if (/^https?:\/\/(?:[^/@?#]+@)?(?:\d+|0x[0-9a-f]+|0[0-7]+(?:\.0[0-7]+)*)(?::\d+)?(?:[/?#]|$)/i.test(unwrapped)) return true;
    const parsed = new URL(unwrapped);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    const blockLoopback = Boolean((options && options.alwaysBlockLoopback) || isProdRuntime());
    if (host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata.google.internal' || host === 'metadata') return true;
    if (host === 'localhost' || host.endsWith('.localhost')) return blockLoopback;
    if (host.indexOf(':') !== -1 || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
      if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
      return isBlockedIpAddress(host, blockLoopback);
    }
    return false;
  } catch (e) {
    return true;
  }
}

function safeDnsLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const isLocalLiteral = cleanHost === '127.0.0.1' || cleanHost === 'localhost' || cleanHost === '::1';
  const blockLoopback = isLocalLiteral ? isProdRuntime() : true;
  if (isLocalLiteral && blockLoopback) {
    const err = new Error('Dirección interna bloqueada');
    err.code = 'EBLOCKED';
    return callback(err);
  }
  require('node:dns').lookup(hostname, Object.assign({}, options, { all: true }), (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : (addresses ? [{ address: addresses, family: 4 }] : []);
    if (!list.length) {
      const noAddr = new Error('Sin dirección IP válida');
      noAddr.code = 'ENOTFOUND';
      return callback(noAddr);
    }
    for (let i = 0; i < list.length; i++) {
      if (isBlockedIpAddress(list[i].address, blockLoopback)) {
        const blocked = new Error('Dirección privada o interna bloqueada');
        blocked.code = 'EBLOCKED';
        return callback(blocked);
      }
    }
    if (options && options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family || 4);
  });
}

async function assertSafeRemoteUrl(rawUrl) {
  const clean = unwrapNestedStreamUrl(rawUrl);
  if (isBlockedInternalUrl(clean)) throw new Error('Dirección interna o privada no permitida');
  const parsed = new URL(clean);
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    if (isProdRuntime()) throw new Error('Dirección interna no permitida');
    return clean;
  }
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.indexOf(':') !== -1) {
    if (isBlockedIpAddress(host, true)) throw new Error('Dirección privada no permitida');
    return clean;
  }
  let records;
  try {
    records = await require('node:dns').promises.lookup(host, { all: true });
  } catch (dnsErr) {
    if (dnsErr && dnsErr.code === 'EBLOCKED') throw dnsErr;
    return clean;
  }
  for (const r of (records || [])) {
    if (isBlockedIpAddress(r.address, true)) {
      throw new Error('El dominio resuelve a una dirección privada bloqueada');
    }
  }
  return clean;
}

function sanitizeDeviceId(raw) {
  return String(raw || '').trim().replace(/[\u0000-\u001f\u007f<>'"]/g, '').slice(0, 128);
}

function sanitizeDeviceText(raw, fallback) {
  const cleaned = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
  return cleaned || (fallback || '');
}

function isRecoverableTlsCertError(err) {
  if (!err || process.env.STRICT_UPSTREAM_TLS === '1') return false;
  const code = String(err.code || '');
  return code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID';
}

function sign(uid) {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 90; // 90 días
  const body = Buffer.from(JSON.stringify({ u: uid, e: exp })).toString('base64');
  const sig = crypto.createHmac('sha256', secret()).update(body).digest('hex');
  return 'v1.' + body + '.' + sig;
}
function verify(token) {
  try {
    const p = String(token || '').split('.');
    if (p.length !== 3 || p[0] !== 'v1') return null;
    const sig = crypto.createHmac('sha256', secret()).update(p[1]).digest('hex');
    if (!safeEqualStrings(sig, p[2])) return null;
    const d = JSON.parse(Buffer.from(p[1], 'base64').toString());
    if (!d.u || d.e < Date.now()) return null;
    return d.u;
  } catch (e) { return null; }
}

const OTT_DEVICE_COOKIE = 'ott_device_auth';
function setDeviceAuthCookie(res, deviceId, token, login) {
  if (!res || typeof res.setHeader !== 'function' || !deviceId || !token) return;
  try {
    const payload = encodeURIComponent(JSON.stringify({
      d: String(deviceId),
      t: String(token),
      l: String(login || '')
    }));
    res.setHeader('Set-Cookie', OTT_DEVICE_COOKIE + '=' + payload + '; Path=/; Max-Age=31536000; SameSite=Lax');
  } catch (e) {}
}

function clearDeviceAuthCookie(res) {
  if (!res || typeof res.setHeader !== 'function') return;
  try {
    res.setHeader('Set-Cookie', OTT_DEVICE_COOKIE + '=; Path=/; Max-Age=0; SameSite=Lax');
  } catch (e) {}
}

function parseDeviceAuthCookie(req) {
  const rawHeader = req && req.headers && req.headers.cookie;
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  const parts = rawHeader.split(';');
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].trim();
    if (kv.indexOf(OTT_DEVICE_COOKIE + '=') === 0) {
      const rawVal = kv.slice(OTT_DEVICE_COOKIE.length + 1).trim();
      if (!rawVal) return null;
      try {
        const parsed = JSON.parse(decodeURIComponent(rawVal));
        if (parsed && typeof parsed === 'object' && parsed.d && parsed.t) {
          return {
            deviceId: String(parsed.d),
            token: String(parsed.t),
            login: String(parsed.l || '')
          };
        }
      } catch (e) {
        return null;
      }
    }
  }
  return null;
}

const BOOT_PROXY_SALT = crypto.randomBytes(16).toString('hex');
function getProxySecretKey() {
  const material = process.env.OTT_PROXY_SECRET || process.env.TOKEN_SECRET || process.env.ADMIN_KEY || process.env.MONGODB_URI || BOOT_PROXY_SALT;
  return crypto.createHash('sha256').update('teamg-proxy-v1:' + material).digest();
}

function signProxyTicket(scope = 'stream', ttlSec = 43200) {
  const cleanScope = String(scope || 'stream').replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'stream';
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(Number(ttlSec) || 43200));
  const payload = exp + '.' + cleanScope;
  const mac = crypto.createHmac('sha256', getProxySecretKey()).update(payload).digest('hex').slice(0, 24);
  return payload + '.' + mac;
}

function verifyProxyTicket(ticket, allowedScopes) {
  const raw = String(ticket || '').trim();
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 3) return false;
  const exp = parseInt(parts[0], 10);
  const scope = parts[1];
  const sig = parts[2];
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  if (!/^[a-f0-9]{24}$/i.test(sig)) return false;
  if (Array.isArray(allowedScopes) && allowedScopes.length > 0 && !allowedScopes.includes(scope)) return false;
  const expected = crypto.createHmac('sha256', getProxySecretKey()).update(parts[0] + '.' + scope).digest('hex').slice(0, 24);
  return safeEqualStrings(sig.toLowerCase(), expected.toLowerCase());
}

const proxyAuthCache = new Map();
const PROXY_AUTH_TTL_MS = 3 * 60 * 1000;

async function verifyProxyClientToken(req, query = {}) {
  if (query && query.pt && verifyProxyTicket(query.pt, ['stream', 'media', 'img', 'music'])) {
    return { ok: true, clientKey: 'pt:' + String(query.pt).slice(-12) };
  }
  const authHeader = (req && req.headers && req.headers.authorization) ? String(req.headers.authorization) : '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const token = String((query && query.token) || bearerToken || '').trim();
  const deviceId = sanitizeDeviceId((query && query.deviceId) || '');
  if (token) {
    const cacheKey = token + '|' + deviceId;
    const cached = proxyAuthCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < PROXY_AUTH_TTL_MS) {
      return cached.ok ? { ok: true, clientKey: cached.clientKey } : { ok: false };
    }
    const uid = verify(token);
    if (uid) {
      try {
        const cols = await store.init();
        const user = await findById(cols.users, uid);
        let valid = Boolean(user && !expired(user));
        if (valid && deviceId) {
          const dev = await findById(cols.devices, deviceId);
          valid = Boolean(dev && (String(dev.userId) === String(uid) || String(dev.reassignedFrom || '') === String(uid)));
        }
        const clientKey = valid ? ('dev:' + (deviceId || String(uid))) : '';
        if (proxyAuthCache.size >= 1000) proxyAuthCache.delete(proxyAuthCache.keys().next().value);
        proxyAuthCache.set(cacheKey, { ok: valid, clientKey, ts: Date.now() });
        if (valid) return { ok: true, clientKey };
      } catch (eAuth) {}
    }
  }
  if (req && await isAdminRequest(req)) {
    return { ok: true, clientKey: 'admin' };
  }
  return { ok: false };
}

let catalogHostIndexCache = { ts: 0, mediaHosts: new Set(), imageHosts: new Set() };
const CATALOG_HOST_INDEX_TTL_MS = 5 * 60 * 1000;
const SAFE_PUBLIC_IMAGE_HOST_RE = /(?:^|\.)(?:unsplash\.com|mzstatic\.com|sndcdn\.com|tmdb\.org|ytimg\.com|ggpht\.com|dropbox\.com|dropboxusercontent\.com|imgur\.com|wikimedia\.org)$/i;

function extractHostsIntoSets(m3uText, mediaHosts, imageHosts) {
  if (!m3uText || typeof m3uText !== 'string') return;
  const logoRe = /tvg-logo="([^"]+)"/gi;
  let lm;
  while ((lm = logoRe.exec(m3uText)) !== null) {
    try {
      const h = new URL(lm[1]).hostname.toLowerCase();
      if (h) imageHosts.add(h);
    } catch (e) {}
  }
  const lines = m3uText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.charAt(0) === '#') continue;
    try {
      const clean = unwrapNestedStreamUrl(line);
      const h = new URL(clean).hostname.toLowerCase();
      if (h) mediaHosts.add(h);
    } catch (e) {}
  }
}

async function getCatalogHostIndex() {
  const now = Date.now();
  if (catalogHostIndexCache.ts > 0 && (now - catalogHostIndexCache.ts) < CATALOG_HOST_INDEX_TTL_MS) {
    return catalogHostIndexCache;
  }
  const mediaHosts = new Set();
  const imageHosts = new Set();
  try {
    const cols = await store.init();
    const pls = await cols.playlists.find({}, { _id: 1, url: 1, expiresAt: 1, customM3u: 1 });
    for (const pl of (pls || [])) {
      if (!pl || playlistExpired(pl)) continue;
      if (pl.url) {
        try { mediaHosts.add(new URL(pl.url).hostname.toLowerCase()); } catch (e) {}
      }
      const cached = playlistContentCache.get(String(pl._id));
      const text = (cached && cached.text) || pl.customM3u || '';
      if (text) extractHostsIntoSets(text, mediaHosts, imageHosts);
    }
    for (const extEntry of m3uCache.values()) {
      if (extEntry && extEntry.text) extractHostsIntoSets(extEntry.text, mediaHosts, imageHosts);
    }
  } catch (eIdx) {}
  catalogHostIndexCache = { ts: now, mediaHosts, imageHosts };
  return catalogHostIndexCache;
}

function invalidateCatalogHostIndex() {
  catalogHostIndexCache.ts = 0;
}

function hasSameSiteReferer(req) {
  if (!req || !req.headers) return false;
  const ref = String(req.headers.referer || req.headers.origin || '').trim();
  if (!ref) return false;
  try {
    const refHost = new URL(ref).hostname.toLowerCase();
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].split(':')[0].trim().toLowerCase();
    if (reqHost && refHost === reqHost) return true;
    return /(?:^|\.)(?:teamg\.store|onrender\.com|localhost|127\.0\.0\.1)$/i.test(refHost);
  } catch (e) {
    return false;
  }
}

async function authorizeMediaProxyRequest(req, query, targetUrl) {
  const auth = await verifyProxyClientToken(req, query);
  if (auth.ok) return { ok: true, authed: true, clientKey: auth.clientKey };
  // Zero-disruption fallback for TVs running cached pre-update UI:
  // allow ONLY upstream hosts that belong to this OTT's own active playlists.
  try {
    const host = new URL(unwrapNestedStreamUrl(targetUrl)).hostname.toLowerCase();
    if (!host) return { ok: false };
    const idx = await getCatalogHostIndex();
    if (idx.mediaHosts.has(host) || ((idx.mediaHosts.has('www.dropbox.com') || idx.mediaHosts.has('dl.dropboxusercontent.com')) && /(?:^|\.)dropbox(?:usercontent)?\.com$/i.test(host))) {
      return { ok: true, authed: false, clientKey: 'cat:' + clientIpOf(req) };
    }
  } catch (e) {}
  return { ok: false };
}

async function authorizeImgProxyRequest(req, query, targetUrl) {
  const auth = await verifyProxyClientToken(req, query);
  if (auth.ok) return { ok: true };
  try {
    const host = new URL(targetUrl).hostname.toLowerCase();
    if (!host) return { ok: false };
    if (SAFE_PUBLIC_IMAGE_HOST_RE.test(host) || hasSameSiteReferer(req)) {
      return { ok: true };
    }
    const idx = await getCatalogHostIndex();
    if (idx.imageHosts.has(host) || idx.mediaHosts.has(host)) {
      return { ok: true };
    }
  } catch (e) {}
  return { ok: false };
}

// Admin real con usuario+password (vive en la misma colección users con role).
// Se crea solo desde variables de entorno ADMIN_LOGIN/ADMIN_PASS (nunca en el repo).
let adminEnsured = false;
async function ensureAdmin(cols) {
  if (adminEnsured) return;
  const login = (process.env.ADMIN_LOGIN || '').trim();
  const pass = process.env.ADMIN_PASS || '';
  if (!login || !pass) return;
  const prev = await cols.users.findOne({ login });
  if (prev) {
    if (prev.role !== 'admin') await cols.users.updateOne({ _id: prev._id }, { $set: { role: 'admin' } });
    adminEnsured = true;
    return;
  }
  const salt = crypto.randomBytes(8).toString('hex');
  await cols.users.insertOne({ _id: store.uid(), login, salt, pass: store.hashPass(pass, salt), role: 'admin', active: true, created: store.nowIso() });
  console.log('[OTT] admin creado: ' + login);
  adminEnsured = true;
}
function admSign(uid) {
  const exp = Date.now() + 1000 * 60 * 60 * 12; // 12h
  const body = Buffer.from(JSON.stringify({ u: uid, e: exp, a: 1 })).toString('base64');
  const sig = crypto.createHmac('sha256', secret()).update(body).digest('hex');
  return 'adm.' + body + '.' + sig;
}
const adminAuthCache = new Map();
const ADMIN_CACHE_TTL = 30 * 1000; // 30s cache para evitar consultas DB continuas

async function adminAuthed(cols, req) {
  const h = (req && req.headers && req.headers['x-admin-key']) || '';
  if (ADMIN() && safeEqualStrings(h, ADMIN())) return true; // compatibilidad: ADMIN_KEY
  try {
    const p = String(h).split('.');
    if (p.length !== 3 || p[0] !== 'adm') return false;
    const sig = crypto.createHmac('sha256', secret()).update(p[1]).digest('hex');
    if (!safeEqualStrings(sig, p[2])) return false;
    const d = JSON.parse(Buffer.from(p[1], 'base64').toString());
    if (!d.u || !d.a || d.e < Date.now()) return false;
    const cached = adminAuthCache.get(d.u);
    if (cached && (Date.now() - cached.ts < ADMIN_CACHE_TTL)) {
      return cached.role === 'admin' && cached.active !== false;
    }
    const u = await findById(cols.users, d.u);
    if (u) {
      adminAuthCache.set(d.u, { role: u.role, active: u.active, ts: Date.now() });
    }
    return !!(u && u.role === 'admin' && u.active !== false);
  } catch (e) { return false; }
}

async function isAdminRequest(req) {
  try {
    const cols = await store.init();
    return await adminAuthed(cols, req);
  } catch (e) {
    return false;
  }
}
function expired(u) {
  if (u.active === false) return 'desactivada';
  if (u.expires) { const t = Date.parse(u.expires); if (!isNaN(t) && t < Date.now()) return 'vencida'; }
  return null;
}

async function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
async function fetchText(url) {
  let currentUrl = unwrapNestedStreamUrl(url);
  for (let hop = 0; hop <= 5; hop++) {
    await assertSafeRemoteUrl(currentUrl);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(currentUrl, { signal: ctl.signal, redirect: 'manual', headers: { 'User-Agent': 'OTT-TV/1.0' } });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        if (hop === 5) throw new Error('Demasiadas redirecciones');
        currentUrl = new URL(r.headers.get('location'), currentUrl).toString();
        continue;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } finally { clearTimeout(t); }
  }
  throw new Error('Demasiadas redirecciones');
}

const m3uCache = new Map(); // key: url, value: { text, ts }
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos en memoria para apertura instantánea en TV

async function getCachedOrFetchText(url, forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && m3uCache.has(url)) {
    const entry = m3uCache.get(url);
    if (now - entry.ts < CACHE_TTL_MS) {
      return entry.text;
    }
  }
  const text = await fetchText(url);
  if (m3uCache.size >= 64) {
    const oldest = m3uCache.keys().next().value;
    if (oldest) m3uCache.delete(oldest);
  }
  m3uCache.set(url, { text, ts: now });
  return text;
}

function parseM3uText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const channels = [];
  const groupsSet = new Set();
  let current = null;
  let chId = 1;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) continue;
    if (ln.indexOf('#EXTINF') === 0) {
      const mDelim = ln.match(/^#EXTINF:(?:[^",]|"[^"]*")*,/i);
      const fallbackName = ln.replace(/^#EXTINF:\s*/i, '').replace(/^-?\d+(?:\.\d+)?(?:\s+|$)/, '').trim();
      let name = (mDelim ? ln.slice(mDelim[0].length) : fallbackName || 'Canal').trim();
      const leakedAttrRe = /^[^"]*"(?:\s+[a-z-]+="[^"]*")*,\s*/i;
      while (leakedAttrRe.test(name)) {
        name = name.replace(leakedAttrRe, '').trim();
      }
      let logo = '';
      let group = 'General';
      let adult = false;

      const mLogo = ln.match(/tvg-logo="([^"]*)"/i);
      if (mLogo) logo = mLogo[1];
      const mGroup = ln.match(/group-title="([^"]*)"/i);
      if (mGroup && mGroup[1].trim()) group = mGroup[1].trim();
      if (/adult="1"|censored="1"/i.test(ln) || /18\+|adult/i.test(group)) adult = true;

      const mSubs = ln.match(/sub-tracks="([^"]*)"/i);
      let subs = mSubs ? mSubs[1] : '';

      const mSeriesLogo = ln.match(/series-logo="([^"]*)"/i);
      const seriesLogo = mSeriesLogo ? mSeriesLogo[1] : '';
      const mPoster = ln.match(/(?:series-poster|tvg-poster|poster|tvg-cover)="([^"]*)"/i);
      const seriesPoster = mPoster ? mPoster[1] : '';
      const mAdded = ln.match(/added-at="([^"]*)"/i);
      current = { addedAt: mAdded ? mAdded[1] : '', id: 'c_' + (chId++), name, logo, seriesLogo, seriesPoster, group, adult, subs };
      groupsSet.add(group);
    } else if (ln.indexOf('#EXTGRP:') === 0) {
      if (current) {
        const grp = ln.replace('#EXTGRP:', '').trim();
        if (grp) {
          current.extgrp = grp;
          current.group = grp;
          groupsSet.add(grp);
        }
      }
    } else if (ln.indexOf('#EXTIMG:') === 0) {
      if (current) {
        const img = ln.replace('#EXTIMG:', '').trim();
        if (img) current.logo = img;
      }
    } else if (ln.indexOf('#EXTSUB:') === 0) {
      if (current) {
        const sub = ln.replace('#EXTSUB:', '').trim();
        if (sub) current.subs = sub;
      }
    } else if (ln.charAt(0) !== '#') {
      if (current) {
        current.url = ln;
        channels.push(current);
        current = null;
      }
    }
  }
  return { channels, groups: Array.from(groupsSet) };
}

function mergePlaylistSource(existing, incoming) {
  const result = existing.map(c => ({ ...c }));
  const fresh = [];
  let added = 0, updated = 0;
  const byUrl = new Map(), byName = new Map(), covers = new Map();
  const key = c => String(c.group || '').trim().toLowerCase() + '\n' + String(c.name || '').trim().toLowerCase();
  for (const c of result) {
    if (c.url) byUrl.set(c.url, c);
    const k = key(c); byName.set(k, byName.has(k) ? null : c);
    if (c.seriesLogo || c.seriesPoster) {
      const cover = covers.get(c.group) || {};
      covers.set(c.group, {seriesLogo:c.seriesLogo || cover.seriesLogo || '', seriesPoster:c.seriesPoster || cover.seriesPoster || ''});
    }
  }
  for (const source of incoming) {
    const old = byUrl.get(source.url) || byName.get(key(source));
    const cover = covers.get(source.group) || {};
    if (old) {
      if (old.url !== source.url) { old.url = source.url; updated++; }
      if (!old.logo) old.logo = source.logo || '';
      if (!old.seriesLogo) old.seriesLogo = cover.seriesLogo || source.seriesLogo || '';
      if (!old.seriesPoster) old.seriesPoster = cover.seriesPoster || source.seriesPoster || '';
    } else {
      const c = { ...source, addedAt: new Date().toISOString(), seriesLogo:cover.seriesLogo || source.seriesLogo || '', seriesPoster:cover.seriesPoster || source.seriesPoster || '' };
      fresh.push(c); if (c.url) byUrl.set(c.url, c); byName.set(key(c), c); added++;
    }
  }
  const existingGroups = [...new Set(existing.map(c => c.group))];
  const groups = [...new Set(fresh.map(c => c.group).filter(group => !existingGroups.includes(group)))].concat(existingGroups);
  const buckets = new Map(groups.map(group => [group, []]));
  // Keep each title's existing episodes first; movie recency is a catalog view.
  for (const c of result.concat(fresh)) buckets.get(c.group).push(c);
  return { channels: groups.flatMap(group => buckets.get(group)), added, updated };
}

function sanitizeM3uAttr(v) {
  return String(v || '').replace(/"/g, '%22').replace(/[\r\n]/g, '').trim();
}

function sanitizeM3uLine(v) {
  return String(v || '').replace(/[\r\n]+/g, ' ').trim();
}

function serializeChannelsToM3u(channels) {
  let m3u = '#EXTM3U\n';
  const leakedAttrRe = /^[^"]*"(?:\s+[a-z-]+="[^"]*")*,\s*/i;
  for (const c of (channels || [])) {
    let cleanName = sanitizeM3uLine(c.name || 'Canal');
    while (leakedAttrRe.test(cleanName)) {
      cleanName = cleanName.replace(leakedAttrRe, '').trim();
    }
    const cleanLogo = sanitizeM3uAttr(c.logo);
    const cleanGroup = sanitizeM3uLine(c.group).replace(/"/g, "'");
    const cleanSubs = sanitizeM3uAttr(c.subs);
    const cleanUrl = sanitizeM3uLine(c.url);
    if (!cleanUrl) continue;
    const addedAttr = c.addedAt && Number.isFinite(Date.parse(c.addedAt)) ? ` added-at="${new Date(c.addedAt).toISOString()}"` : '';
    const logoAttr = cleanLogo ? ` tvg-logo="${cleanLogo}"` : '';
    const seriesLogoAttr = c.seriesLogo ? ` series-logo="${sanitizeM3uAttr(c.seriesLogo)}"` : '';
    const seriesPosterAttr = c.seriesPoster ? ` series-poster="${sanitizeM3uAttr(c.seriesPoster)}"` : '';
    const groupAttr = cleanGroup ? ` group-title="${cleanGroup}"` : '';
    const adultAttr = c.adult ? ' adult="1"' : '';
    const subAttr = cleanSubs ? ` sub-tracks="${cleanSubs}"` : '';
    m3u += `#EXTINF:-1${addedAttr}${logoAttr}${seriesLogoAttr}${seriesPosterAttr}${groupAttr}${adultAttr}${subAttr},${cleanName}\n`;
    if (cleanGroup) m3u += `#EXTGRP:${cleanGroup}\n`;
    if (cleanLogo) m3u += `#EXTIMG:${cleanLogo}\n`;
    if (cleanSubs) m3u += `#EXTSUB:${cleanSubs}\n`;
    m3u += `${cleanUrl}\n`;
  }
  return m3u;
}


const HALLOWEEN_ORANGE = '#ff6a00';
const NAVIDAD_RED = '#e11d48';

function normalizeColor(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
  }
  return '';
}

function normalizeBadge(v) {
  return String(v || '').trim().slice(0, 18);
}

function normalizeExpires(v) {
  const s = String(v || '').trim().slice(0, 10);
  if (!s) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const t = Date.parse(s + 'T23:59:59Z');
  if (isNaN(t)) return '';
  return s;
}

function playlistExpired(p, nowMs) {
  if (!p || !p.expiresAt) return false;
  const t = Date.parse(String(p.expiresAt).slice(0, 10) + 'T23:59:59Z');
  if (isNaN(t)) return false;
  return t < (nowMs || Date.now());
}

async function findById(col, id, projection) {
  if (!col || !id) return null;
  const sId = String(id).trim();
  if (!sId) return null;
  let doc = await col.findOne({ _id: sId }, projection);
  if (doc) return doc;
  const { ObjectId } = require('mongodb');
  if (ObjectId.isValid(sId)) {
    doc = await col.findOne({ _id: new ObjectId(sId) }, projection);
    if (doc) return doc;
  }
  const all = await col.find({}, projection);
  return all.find((x) => x && String(x._id) === sId) || null;
}

const isHalloween = (p) => /halloween/i.test((p && p.name) || '') || /halloween/i.test((p && p.badge) || '');
const isNavidad = (p) => /navidad/i.test((p && p.name) || '') || /navidad/i.test((p && p.badge) || '');
const isAutoAllPlansPlaylist = (p) => Boolean(p && !playlistExpired(p) && (p.allPlans === true || isNavidad(p)));
const RECENT_ADDITIONS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SERIES_LATEST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const PLAYLIST_METADATA_PROJECTION = { _id: 1, name: 1, epgUrl: 1, color: 1, badge: 1, expiresAt: 1, allPlans: 1, seriesCovers: 1, recentAdditions: 1, seriesLatest: 1 };
let playlistsMetaCache = { ts: 0, rows: null, mode: '' };
const PLAYLISTS_META_CACHE_TTL_MS = 30 * 1000;
function invalidatePlaylistsMetadataCache() {
  playlistsMetaCache = { ts: 0, rows: null, mode: '' };
}
async function getCachedPlaylistsMetadata(cols) {
  const mode = (cols && cols.mode) || '';
  const now = Date.now();
  if (mode === 'mongo' && playlistsMetaCache.rows && playlistsMetaCache.mode === mode && (now - playlistsMetaCache.ts) < PLAYLISTS_META_CACHE_TTL_MS) {
    return playlistsMetaCache.rows;
  }
  const rows = await cols.playlists.find({}, PLAYLIST_METADATA_PROJECTION);
  if (mode === 'mongo') {
    playlistsMetaCache = { ts: now, rows, mode };
  }
  return rows;
}

function summaryStrHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function summaryCleanTitleKey(str) {
  if (!str) return '';
  return String(str).toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\b(?:tr[aá]iler|trailer|serie|series|temporada|season)\b/gi, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function isSummaryGenericGroup(str) {
  if (!str) return true;
  const s = String(str).trim().toLowerCase();
  return s === 'general' || s === 'todos' || s === '__all' || s === '__fav' ||
    s === 'canales' || s === 'tv' || s === 'en vivo' || s === 'live' ||
    s === 'iptv' || s === 'canales en vivo' || s === 'radio';
}

function extractSummarySeriesFromUrl(url) {
  try {
    const clean = String(url || '').split('?')[0].split('#')[0];
    const parts = clean.split('/');
    const file = (parts[parts.length - 1] || '').replace(/\.[a-zA-Z0-9]+$/, '');
    const m = file.match(/^(.*?)(?:[-_.]|(?=\d+x\d+)|(?=[sStT]\d+[eE]?\d+))(?:\d+x\d+|[sStT]\d+[eE]?\d+|\d{2,4})/i);
    if (m && m[1] && m[1].length > 2) {
      const s = m[1].replace(/[-_.]+/g, ' ').trim();
      return s.charAt(0).toUpperCase() + s.slice(1);
    }
  } catch (e) {}
  return '';
}

function parseSummarySeriesInfo(c) {
  const name = String((c && c.name) || '').trim();
  const group = String((c && c.group) || '').trim();
  const extgrp = String((c && c.extgrp) || '').trim();
  const url = String((c && c.url) || '');
  if (!name || !/\d/.test(name)) return null;

  const resolveTitle = (rawPrefix) => {
    const cleaned = String(rawPrefix || '').replace(/^\[SERIE\]\s*/i, '').replace(/[-_:\s]+$/, '').trim();
    if (cleaned && cleaned.length > 1) return cleaned;
    if (extgrp && !isSummaryGenericGroup(extgrp)) return extgrp;
    if (group && !isSummaryGenericGroup(group)) return group;
    return extractSummarySeriesFromUrl(url) || 'Serie';
  };

  let m = /(?:^|[\s\-_:\[\(])([sStT])\s*(\d{1,3})\s*[-_:/xX\s]?\s*(?:[eE]|cap|capitulo|capítulo|ep|episodio)\s*(\d{1,4})\]?\s*[-_:]?\s*(.*)$/i.exec(name);
  if (m) return { seriesTitle: resolveTitle(name.slice(0, m.index)), season: parseInt(m[2], 10) || 1, episode: parseInt(m[3], 10) || 1 };

  m = /(?:^|[\s\-_:\[\(])(?:Temporada|Season|Temp)\s*(\d{1,3})\s*[-_:/xX\s]?\s*(?:Episodio|Capitulo|Capítulo|Episode|Cap|Ep)\s*(\d{1,4})\s*[-_:]?\s*(.*)$/i.exec(name);
  if (m) return { seriesTitle: resolveTitle(name.slice(0, m.index)), season: parseInt(m[1], 10) || 1, episode: parseInt(m[2], 10) || 1 };

  m = /(?:^|[\s\-_:\[\(])(\d{1,2})[xX](\d{1,4})\]?\s*[-_:]?\s*(.*)$/.exec(name);
  if (m && parseInt(m[1], 10) < 60) return { seriesTitle: resolveTitle(name.slice(0, m.index)), season: parseInt(m[1], 10) || 1, episode: parseInt(m[2], 10) || 1 };

  m = /(?:^|[\s\-_:\[\(])(?:Capitulo|Capítulo|Cap\.|Cap|Episodio|Ep\.|Ep)\s*(\d{1,4})\s*[-_:]?\s*(.*)$/i.exec(name);
  if (m) return { seriesTitle: resolveTitle(name.slice(0, m.index)), season: 1, episode: parseInt(m[1], 10) || 1 };

  m = /(?:^|[\s\-_:\[\(])E\s*(\d{1,4})\s*[-_:]?\s*(.*)$/i.exec(name);
  if (m) return { seriesTitle: resolveTitle(name.slice(0, m.index)), season: 1, episode: parseInt(m[1], 10) || 1 };

  const sGroup = !isSummaryGenericGroup(extgrp) ? extgrp : (!isSummaryGenericGroup(group) ? group : '');
  if (sGroup) {
    const isSeriesGrp = /serie|anime|novela|dorama|drama|kdrama|temporada/i.test(group) || /serie|anime|novela|dorama|drama|kdrama|temporada/i.test(extgrp);
    if (isSeriesGrp || extgrp) {
      const m6 = name.match(/^(\d{1,4})\s*[-_.:]\s*(.+)$/);
      if (m6) return { seriesTitle: sGroup, season: 1, episode: parseInt(m6[1], 10) || 1 };
      const m7 = name.match(/^([sStT])\s*(\d{1,3})\s*[-_:\s]+(.*)$/i);
      if (m7) return { seriesTitle: sGroup, season: parseInt(m7[2], 10) || 1, episode: 99 };
    }
  }
  return null;
}

function summarizePlaylistAdditions(channels, playlistName, nowMs) {
  const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const isLiveList = /gplay|premium|sports|en vivo|tv en vivo|\bcanales\b|deportes/i.test(String(playlistName || ''));
  const movieItems = [];
  const seriesBuckets = new Map();

  for (const c of (channels || [])) {
    if (!c || !c.name) continue;
    if (c.adult || /18\+|adult/i.test(c.group || '') || /18\+|adult/i.test(c.name || '')) continue;
    if (/tr[aá]iler/i.test(c.name)) continue;

    const sInfo = parseSummarySeriesInfo(c);
    const addedMs = c.addedAt ? Date.parse(c.addedAt) : NaN;
    const hasValidAdded = Number.isFinite(addedMs) && addedMs > 0;

    if (sInfo) {
      const sKey = summaryCleanTitleKey(sInfo.seriesTitle);
      if (!sKey) continue;
      let bucket = seriesBuckets.get(sKey);
      if (!bucket) {
        bucket = {
          seriesId: 'series_' + summaryStrHash(sKey),
          seriesTitle: sInfo.seriesTitle,
          group: c.group || 'Series',
          logo: '',
          maxSeason: 0,
          maxEpisode: 0,
          latestAddedMs: 0,
          recentCount: 0,
          recentMaxSeason: 0,
          recentMaxEpisode: 0,
          recentBySeason: new Map(),
          recentSeasons: new Set()
        };
        seriesBuckets.set(sKey, bucket);
      }
      const cover = c.seriesLogo || c.seriesPoster || c.logo || '';
      if (c.seriesLogo || c.seriesPoster) bucket.logo = c.seriesLogo || c.seriesPoster;
      else if (!bucket.logo && cover) bucket.logo = cover;
      if (sInfo.season > bucket.maxSeason || (sInfo.season === bucket.maxSeason && sInfo.episode > bucket.maxEpisode)) {
        bucket.maxSeason = sInfo.season;
        bucket.maxEpisode = sInfo.episode;
      }
      if (hasValidAdded) {
        if (addedMs > bucket.latestAddedMs) bucket.latestAddedMs = addedMs;
        if ((refNow - addedMs) <= RECENT_ADDITIONS_WINDOW_MS) {
          bucket.recentCount++;
          bucket.recentSeasons.add(sInfo.season);
          let sStat = bucket.recentBySeason.get(sInfo.season);
          if (!sStat) {
            sStat = { minEp: sInfo.episode, maxEp: sInfo.episode, count: 0 };
            bucket.recentBySeason.set(sInfo.season, sStat);
          }
          if (sInfo.episode < sStat.minEp) sStat.minEp = sInfo.episode;
          if (sInfo.episode > sStat.maxEp) sStat.maxEp = sInfo.episode;
          sStat.count++;
          if (sInfo.season > bucket.recentMaxSeason || (sInfo.season === bucket.recentMaxSeason && sInfo.episode > bucket.recentMaxEpisode)) {
            bucket.recentMaxSeason = sInfo.season;
            bucket.recentMaxEpisode = sInfo.episode;
          }
        }
      }
    } else if (hasValidAdded && (refNow - addedMs) <= RECENT_ADDITIONS_WINDOW_MS) {
      if (isLiveList && !/\.(?:mp4|mkv|avi|mov)(?:$|[?#])/i.test(String(c.url || ''))) continue;
      const is4k = /\b4\s*k\b|\buhd\b/i.test(c.name + ' ' + (c.group || '') + ' ' + String(playlistName || ''));
      movieItems.push({
        _ts: addedMs,
        kind: 'movie',
        id: c.id || '',
        name: c.name,
        title: c.name,
        group: c.group || '',
        url: c.url || '',
        logo: c.logo || c.seriesPoster || c.seriesLogo || '',
        badge: is4k ? '4K' : 'NUEVO',
        addedAt: new Date(addedMs).toISOString()
      });
    }
  }

  const combined = movieItems.slice();
  const seriesLatest = [];
  for (const b of seriesBuckets.values()) {
    if (b.latestAddedMs > 0 && (refNow - b.latestAddedMs) <= SERIES_LATEST_WINDOW_MS) {
      seriesLatest.push({
        id: b.seriesId,
        title: b.seriesTitle,
        s: b.maxSeason || 1,
        e: b.maxEpisode || 1,
        addedAt: new Date(b.latestAddedMs).toISOString(),
        _ts: b.latestAddedMs
      });
    }
    if (b.recentCount > 0) {
      const sNum = b.recentMaxSeason || 1;
      const sStat = b.recentBySeason.get(sNum);
      const epMax = (sStat && sStat.maxEp) ? sStat.maxEp : (b.recentMaxEpisode || 1);
      const epMin = (sStat && sStat.minEp) ? sStat.minEp : epMax;
      const epLabel = (epMin > 0 && epMin < epMax)
        ? `T${sNum} E${epMin}-E${epMax}`
        : `T${sNum} E${epMax}`;
      const title = `${b.seriesTitle} · ${epLabel}`;
      const badge = epLabel;
      combined.push({
        _ts: b.latestAddedMs,
        kind: 'series',
        seriesId: b.seriesId,
        name: b.seriesTitle,
        title,
        group: b.group,
        logo: b.logo,
        season: sNum,
        episode: epMax,
        episodeFrom: epMin,
        addedCount: b.recentCount,
        badge,
        addedAt: new Date(b.latestAddedMs).toISOString()
      });
    }
  }

  combined.sort((a, b) => b._ts - a._ts);
  seriesLatest.sort((a, b) => b._ts - a._ts);

  return {
    recentAdditions: combined.slice(0, 25).map(({ _ts, ...rest }) => rest),
    seriesLatest: seriesLatest.slice(0, 60).map(({ _ts, ...rest }) => rest)
  };
}
const playlistContentCache = new Map();
const CONTENT_CACHE_LIMIT = 64 * 1024 * 1024;
let contentCacheBytes = 0;
function cachePlaylistContent(id, revision, text) {
  const old = playlistContentCache.get(id);
  if (old) { contentCacheBytes -= old.bytes; playlistContentCache.delete(id); }
  const bytes = Buffer.byteLength(text);
  if (bytes > CONTENT_CACHE_LIMIT) return null;
  while (contentCacheBytes + bytes > CONTENT_CACHE_LIMIT && playlistContentCache.size) {
    const oldest = playlistContentCache.keys().next().value;
    contentCacheBytes -= playlistContentCache.get(oldest).bytes;
    playlistContentCache.delete(oldest);
  }
  const entry = { revision, text, bytes, ts: Date.now(), gzip: null, parsed: null };
  playlistContentCache.set(id, entry);
  contentCacheBytes += bytes;
  require('node:zlib').gzip(text, (err, data) => {
    if (!err && playlistContentCache.get(id) === entry) entry.gzip = data;
  });
  return entry;
}

async function deviceSubscription(cols, dev, user) {
  const ledger = require('./payment-ledger');
  const today = ledger.limaDate();
  const rows = cols.payments ? await cols.payments.find({ deviceId: String(dev._id) }) : [];
  const payments = rows.filter(p => !p.voided && ledger.validDate(p.date) && p.date <= today);
  payments.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.created || '').localeCompare(String(a.created || '')));
  const latest = payments[0];
  const plan = latest && ledger.plans.find(p => p.id === latest.planId);
  const dates = [dev.paymentDueDate, user && user.expires].filter(d => ledger.validDate(d));
  dates.sort();
  return { planName: plan ? plan.name : '', months: plan ? plan.months : 0, expiresOn: dates[0] || '' };
}

function normalizeRecentAdditionItem(item) {
  if (!item || typeof item !== 'object') return item;
  const isSeries = item.kind === 'series' || Boolean(item.seriesId);
  const sNum = Number(item.season) || 0;
  const epMax = Number(item.episode) || 0;
  if (!isSeries || sNum <= 0 || epMax <= 0) return item;
  const epMin = Number(item.episodeFrom) || 0;
  const epLabel = (epMin > 0 && epMin < epMax)
    ? `T${sNum} E${epMin}-E${epMax}`
    : `T${sNum} E${epMax}`;
  const baseName = String(item.name || item.title || '')
    .replace(/\s*[·\-:]\s*(?:t\d+|\d+×\d+|\+\d+\s*eps?).*$/i, '')
    .replace(/\s*\(\+\d+\s*eps?\)\s*$/i, '')
    .trim() || String(item.name || item.title || '');
  return {
    ...item,
    name: baseName,
    title: `${baseName} · ${epLabel}`,
    badge: epLabel
  };
}

const pub = (p) => {
  const isHw = isHalloween(p);
  const isNav = isNavidad(p);
  let color = normalizeColor(p.color);
  let badge = normalizeBadge(p.badge);
  if (!isHw) {
    if (color === HALLOWEEN_ORANGE || color === '#ff6a00') color = '';
    if (/halloween/i.test(badge)) badge = '';
  } else {
    color = color || HALLOWEEN_ORANGE;
    badge = badge || 'HALLOWEEN';
  }
  if (!isNav) {
    if (color === NAVIDAD_RED || color === '#e11d48') color = '';
    if (/navidad/i.test(badge)) badge = '';
  } else if (!isHw) {
    color = color || NAVIDAD_RED;
    badge = badge || 'NAVIDAD';
  }
  const seriesCovers = Array.isArray(p.seriesCovers) ? p.seriesCovers : [];
  if (seriesCovers.length === 0 && p.customM3u && typeof p.customM3u === 'string' && p.customM3u.length < 500000) {
    try {
      const seen = new Set();
      const parsed = parseM3uText(p.customM3u);
      if (parsed && Array.isArray(parsed.channels)) {
        for (const c of parsed.channels) {
          if (c.seriesLogo && !seen.has(c.group)) {
            seriesCovers.push({ group: c.group, logo: c.seriesLogo });
            seen.add(c.group);
          }
        }
      }
    } catch (eCov) {}
  }
  const nowMs = Date.now();
  let rawRecent = Array.isArray(p.recentAdditions) ? p.recentAdditions : null;
  let rawSeriesLatest = Array.isArray(p.seriesLatest) ? p.seriesLatest : null;
  if ((!rawRecent || !rawSeriesLatest) && p.customM3u && typeof p.customM3u === 'string' && p.customM3u.length < 500000) {
    try {
      const parsed = parseM3uText(p.customM3u);
      const summary = summarizePlaylistAdditions(parsed && parsed.channels, p.name, nowMs);
      if (!rawRecent) rawRecent = summary.recentAdditions;
      if (!rawSeriesLatest) rawSeriesLatest = summary.seriesLatest;
    } catch (eRec) {}
  }
  const recentAdditions = (rawRecent || []).filter((item) => {
    const t = item && item.addedAt ? Date.parse(item.addedAt) : NaN;
    return Number.isFinite(t) && (nowMs - t) <= RECENT_ADDITIONS_WINDOW_MS;
  }).map(normalizeRecentAdditionItem);
  const seriesLatest = (rawSeriesLatest || []).filter((item) => {
    const t = item && item.addedAt ? Date.parse(item.addedAt) : NaN;
    return Number.isFinite(t) && (nowMs - t) <= SERIES_LATEST_WINDOW_MS;
  });
  return {
    id: String(p._id),
    name: String(p.name || ''),
    epg: p.epgUrl || '',
    color,
    badge,
    expiresAt: normalizeExpires(p.expiresAt),
    expired: playlistExpired(p),
    seriesCovers,
    recentAdditions,
    seriesLatest,
  };
};

async function ensurePlaylistRecentMetadata(cols, pls, devPls) {
  if (!cols || !cols.playlists || !Array.isArray(pls)) return;
  const assignedIds = new Set((devPls || []).map(String));
  for (const p of pls) {
    if (!p || (!assignedIds.has(String(p._id)) && !isAutoAllPlansPlaylist(p)) || playlistExpired(p)) continue;
    if (Array.isArray(p.recentAdditions) && Array.isArray(p.seriesLatest)) continue;
    try {
      const full = await findById(cols.playlists, p._id, { _id: 1, name: 1, customM3u: 1 });
      const parsed = full && full.customM3u ? parseM3uText(full.customM3u) : { channels: [] };
      const summary = summarizePlaylistAdditions(parsed.channels, p.name || (full && full.name) || '');
      p.recentAdditions = summary.recentAdditions;
      p.seriesLatest = summary.seriesLatest;
      await cols.playlists.updateOne({ _id: p._id }, { $set: { recentAdditions: summary.recentAdditions, seriesLatest: summary.seriesLatest } });
    } catch (eMeta) {
      p.recentAdditions = p.recentAdditions || [];
      p.seriesLatest = p.seriesLatest || [];
    }
  }
}

function buildCatalogShowcase(pls, devPls) {
  const assignedIds = new Set((devPls || []).map((x) => String((x && typeof x === 'object') ? (x._id || x.id || '') : x)));
  const perPl = [];
  const all = [];
  const seen = new Set();

  for (const rawPl of (pls || [])) {
    if (!rawPl || rawPl.isMusic || playlistExpired(rawPl) || isAutoAllPlansPlaylist(rawPl)) continue;
    const pid = String(rawPl._id || rawPl.id || '');
    if (!pid || pid === '__music' || assignedIds.has(pid)) continue;
    if (/\b(canales|tv\s*en\s*vivo|live\s*tv)\b/i.test(String(rawPl.name || ''))) continue;
    const pubPl = pub({ ...rawPl, _id: pid });
    const additions = Array.isArray(pubPl.recentAdditions) ? pubPl.recentAdditions : [];
    if (!additions.length) continue;
    const bucket = [];
    for (const item of additions) {
      if (!item || !(item.title || item.name)) continue;
      const ts = item.addedAt ? Date.parse(item.addedAt) : 0;
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const dedupKey = String(item.seriesId || summaryCleanTitleKey(item.name || item.title)).toLowerCase();
      if (!dedupKey || seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const safeItem = {
        _ts: ts,
        locked: true,
        playlistId: pubPl.id,
        playlistName: pubPl.name,
        kind: item.kind || (item.seriesId ? 'series' : 'movie'),
        name: item.name || item.title || '',
        title: item.title || item.name || '',
        group: item.group || '',
        logo: item.logo || '',
        seriesId: item.seriesId || '',
        season: item.season || 0,
        episode: item.episode || 0,
        episodeFrom: item.episodeFrom || 0,
        badge: item.badge || 'NUEVO',
        addedAt: item.addedAt
      };
      bucket.push(safeItem);
      all.push(safeItem);
    }
    if (bucket.length) {
      bucket.sort((a, b) => b._ts - a._ts);
      perPl.push({ topTs: bucket[0]._ts, items: bucket });
    }
  }

  all.sort((a, b) => b._ts - a._ts);
  perPl.sort((a, b) => b.topTs - a.topTs);

  const picked = new Set();
  const out = [];
  for (let i = 0; i < perPl.length && out.length < 16; i++) {
    const first = perPl[i].items[0];
    picked.add(first);
    out.push(first);
  }
  for (let j = 0; j < all.length && out.length < 16; j++) {
    if (picked.has(all[j])) continue;
    picked.add(all[j]);
    out.push(all[j]);
  }
  return out.map(({ _ts, ...rest }) => rest);
}

function buildAssignedPlaylists(pls, devPls) {
  const ids = (devPls || []).map(String);
  const mine = pls.filter((p) => (ids.indexOf(String(p._id)) > -1 || isAutoAllPlansPlaylist(p)) && !playlistExpired(p)).map(pub);
  if (ids.indexOf('__music') > -1) {
    mine.push({
      id: '__music',
      name: '🎵 TeamG Music',
      isMusic: true,
      epg: '',
      color: '',
      badge: '',
      expiresAt: '',
      expired: false,
      seriesCovers: [],
      recentAdditions: [],
      seriesLatest: [],
    });
  }
  return mine;
}

async function authedDevice(body, query) {
  const cols = await store.init();
  const uid = verify(body.token || query.token);
  if (!uid) return { err: 'no-auth' };
  const user = await findById(cols.users, uid);
  if (!user) return { err: 'no-user' };
  if (expired(user)) return { err: 'blocked' };
  const devId = String(body.deviceId || query.deviceId || '').trim();
  if (!devId) return { err: 'no-device' };
  const dev = await findById(cols.devices, devId);
  if (!dev) return { err: 'no-device' };
  if (String(dev.userId) !== String(uid)) {
    if (dev.reassignedFrom && String(dev.reassignedFrom) === String(uid)) {
      const newOwner = await findById(cols.users, dev.userId);
      if (newOwner && !expired(newOwner)) {
        return { cols, user: newOwner, dev, reassignedToken: sign(newOwner._id), reassignedLogin: newOwner.login };
      }
    }
    return { err: 'no-device' };
  }
  return { cols, user, dev };
}

async function isYouTubeTrailerEmbeddable(videoId) {
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return false;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 3500);
  try {
    const oembedUrl = 'https://www.youtube.com/oembed?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId) + '&format=json';
    const r = await fetch(oembedUrl, {
      signal: ctl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    if (!r.ok) return false;
    const data = await r.json().catch(() => null);
    if (data && /\bvevo\b/i.test(String(data.author_name || ''))) return false;
    return true;
  } catch (e) {
    return null; // indeterminado por red
  } finally {
    clearTimeout(t);
  }
}

async function searchYouTubeTrailerCandidates(title) {
  const searchUrl = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(title + ' trailer');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(searchUrl, {
      signal: ctl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
      }
    });
    if (!r.ok) return [];
    const text = await r.text();
    const seen = new Set();
    const rawIds = [];
    for (const m of text.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"/g)) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        rawIds.push(m[1]);
        if (rawIds.length >= 8) break;
      }
    }
    if (rawIds.length === 0) {
      const fallback = text.match(/\/watch\?v=([a-zA-Z0-9_-]{11})/);
      if (fallback) rawIds.push(fallback[1]);
    }
    if (rawIds.length === 0) return [];
    const checks = await Promise.all(rawIds.map((id) => isYouTubeTrailerEmbeddable(id)));
    const verified = rawIds.filter((id, idx) => checks[idx] === true);
    if (verified.length > 0) return verified;
    const nonBlocked = rawIds.filter((id, idx) => checks[idx] !== false);
    return nonBlocked.length > 0 ? nonBlocked : rawIds;
  } catch (e) {
    return [];
  } finally {
    clearTimeout(t);
  }
}

async function searchYouTubeTrailer(title) {
  const candidates = await searchYouTubeTrailerCandidates(title);
  return candidates[0] || null;
}

async function handle(req, res, pathname, query, body) {
  const requestStarted = Date.now();
  const cols = await store.init();
  if ((pathname === '/api/ott/android-audio/prepare' || pathname === '/api/ott/android-audio/stop') && req.method === 'POST') {
    const a = await authedDevice(body, query);
    if (a.err) return json(res, 401, { ok: false, error: a.err });
    const owner = String(a.user._id) + '/' + String(a.dev._id);
    const audio = require('./android-audio');
    if (pathname.endsWith('/stop')) {
      await audio.stop(owner, String(body.sessionId || ''));
      return json(res, 200, { ok: true });
    }
    const pl = await findById(cols.playlists, body.playlistId, { _id: 1, name: 1, badge: 1, allPlans: 1, url: 1, expiresAt: 1, updatedAt: 1, created: 1 });
    if (!pl || (!(a.dev.playlists || []).map(String).includes(String(pl._id)) && !isAutoAllPlansPlaylist(pl))) return json(res, 403, { ok: false, error: 'Lista no asignada' });
    if (playlistExpired(pl)) return json(res, 410, { ok: false, error: 'Lista expirada' });
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url) || url.length > 4096) return json(res, 400, { ok: false, error: 'Señal inválida' });
    const cached = playlistContentCache.get(String(pl._id));
    let text;
    if (cached && cached.revision === String(pl.updatedAt || pl.created || '')) text = cached.text;
    else {
      const content = await findById(cols.playlists, pl._id, { _id: 1, customM3u: 1 });
      text = content?.customM3u || (pl.url ? await getCachedOrFetchText(pl.url) : '');
    }
    if (!parseM3uText(text).channels.some(channel => channel.url === url)) return json(res, 403, { ok: false, error: 'Señal no asignada' });
    try { return json(res, 200, { ok: true, ...(await audio.prepare(owner, url, body.forceHls === true)) }); }
    catch (err) { return json(res, 503, { ok: false, error: err.message || 'Audio compatible no disponible' }); }
  }

  // ---- TV: buscar trailer oficial de película o serie ----
  if (pathname === '/api/ott/trailer' && req.method === 'GET') {
    const q = String(query.q || '').trim();
    if (!q) return json(res, 400, { ok: false, error: 'Falta parametro q' });
    const videoIds = await searchYouTubeTrailerCandidates(q);
    const videoId = videoIds[0] || null;
    if (videoId) {
      return json(res, 200, {
        ok: true,
        videoId: videoId,
        videoIds: videoIds,
        embedUrl: 'https://www.youtube.com/embed/' + videoId + '?autoplay=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1',
        watchUrl: 'https://www.youtube.com/watch?v=' + videoId
      });
    }
    return json(res, 404, { ok: false, error: 'No se encontro trailer para ' + q });
  }

  // ---- TV: GENERAR O CONSULTAR CÓDIGO DE ACTIVACIÓN DE 12 HORAS ----
  if (pathname === '/api/ott/code/generate' && req.method === 'POST') {
    const devId = sanitizeDeviceId(body.deviceId);
    if (!devId) return json(res, 400, { ok: false, error: 'Falta deviceId' });
    const name = sanitizeDeviceText(body.name || body.platform, 'SmartTV');
    const platform = sanitizeDeviceText(body.platform, '');

    // Recuperación automática para WebViews de Android (MSX, Downloader, salto HTTP<->HTTPS)
    // donde localStorage se perdió al retroceder pero la cookie HTTP persiste con un dispositivo válido.
    if (!body.forceNewCode) {
      const ck = parseDeviceAuthCookie(req);
      const ckUid = ck && ck.token ? verify(ck.token) : null;
      const ckDevId = ck && ck.deviceId ? sanitizeDeviceId(ck.deviceId) : '';
      if (ckUid && ckDevId) {
        const [ckDev, reqDev] = await Promise.all([
          findById(cols.devices, ckDevId),
          ckDevId !== devId ? findById(cols.devices, devId) : Promise.resolve(null)
        ]);
        if (!reqDev && ckDev) {
          let activeOwner = null;
          let activeToken = ck.token;
          if (String(ckDev.userId) === String(ckUid)) {
            const u = await findById(cols.users, ckUid);
            if (u && !expired(u)) activeOwner = u;
          } else if (ckDev.reassignedFrom && String(ckDev.reassignedFrom) === String(ckUid)) {
            const u = await findById(cols.users, ckDev.userId);
            if (u && !expired(u)) {
              activeOwner = u;
              activeToken = sign(u._id);
            }
          }
          if (activeOwner) {
            const playlists = await cols.playlists.find({}, PLAYLIST_METADATA_PROJECTION);
            const ids = (ckDev.playlists || []).map(String);
            setDeviceAuthCookie(res, String(ckDev._id), activeToken, activeOwner.login);
            return json(res, 200, {
              ok: true,
              restored: true,
              activated: true,
              deviceId: String(ckDev._id),
              token: activeToken,
              user: { id: activeOwner._id, login: activeOwner.login },
              playlists: buildAssignedPlaylists(playlists, ids),
              showcaseAdditions: buildCatalogShowcase(playlists, ids),
              paymentDueDate: ckDev.paymentDueDate || '',
              subscription: await deviceSubscription(cols, ckDev, activeOwner),
              serverDate: require('./payment-ledger').limaDate()
            });
          }
        }
        if (!ckDev) clearDeviceAuthCookie(res);
      } else if (ck) {
        clearDeviceAuthCookie(res);
      }
    }

    const now = Date.now();
    const allCodes = await cols.codes.find({});
    const existing = allCodes.filter((c) => c && c.deviceId === devId && !c.activated && c.expiresAt > (now + 60 * 1000));
    if (existing.length > 0) {
      existing.sort((a, b) => b.expiresAt - a.expiresAt);
      const chosen = existing[0];
      return json(res, 200, {
        ok: true,
        code: chosen.code,
        expiresAt: chosen.expiresAt,
        expiresInHours: 12,
        reused: true
      });
    }

    let codeStr = '';
    let codeRaw = '';
    let tries = 0;
    while (tries < 10) {
      const num = Math.floor(100000 + Math.random() * 900000);
      codeRaw = String(num);
      codeStr = codeRaw.slice(0, 3) + '-' + codeRaw.slice(3);
      const dup = allCodes.find((c) => c && c.codeRaw === codeRaw && c.expiresAt > now);
      if (!dup) break;
      tries++;
    }

    const expiresAt = now + 12 * 60 * 60 * 1000; // 12 horas exactas
    const doc = {
      _id: store.uid(),
      code: codeStr,
      codeRaw: codeRaw,
      deviceId: devId,
      deviceName: name,
      platform: platform,
      createdAt: store.nowIso(),
      expiresAt: expiresAt,
      activated: false
    };
    await cols.codes.insertOne(doc);
    return json(res, 200, {
      ok: true,
      code: codeStr,
      expiresAt: expiresAt,
      expiresInHours: 12
    });
  }

  // ---- TV: CONSULTAR ESTADO DE ACTIVACIÓN POR CÓDIGO (POLLING) ----
  if (pathname === '/api/ott/code/status' && req.method === 'GET') {
    const devId = String(query.deviceId || '').trim();
    const raw = String(query.code || '').replace(/[\s-]/g, '').trim();
    if (!devId && !raw) return json(res, 400, { ok: false, error: 'Falta parametro' });

    const allCodes = await cols.codes.find({});
    let item = null;
    if (raw) {
      const matches = allCodes.filter((c) => c && (!devId || String(c.deviceId) === devId) &&
        (c.codeRaw === raw || String(c.code).replace(/[\s-]/g, '') === raw));
      matches.sort((a, b) => b.expiresAt - a.expiresAt);
      item = matches[0] || null;
    }
    if (!raw && devId) {
      const devCodes = allCodes.filter((c) => c && c.deviceId === devId);
      devCodes.sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0));
      item = devCodes[0] || null;
    }

    if (!item) return json(res, 404, { ok: false, error: 'Código no encontrado' });
    if (item.expiresAt < Date.now()) {
      return json(res, 200, { ok: false, expired: true, error: 'Código expirado' });
    }

    if (item.activated) {
      const dev = await findById(cols.devices, item.deviceId);
      if (!dev || String(dev.userId) !== String(item.userId)) {
        const ck = parseDeviceAuthCookie(req);
        if (ck && ck.deviceId === String(item.deviceId)) clearDeviceAuthCookie(res);
        return json(res, 401, { ok: false, error: 'no-device' });
      }
      const user = await findById(cols.users, item.userId);
      if (!user || expired(user)) {
        const ck = parseDeviceAuthCookie(req);
        if (ck && ck.deviceId === String(item.deviceId)) clearDeviceAuthCookie(res);
        return json(res, 401, { ok: false, error: 'blocked' });
      }
      const playlists = await cols.playlists.find({}, PLAYLIST_METADATA_PROJECTION);
      const ids = (dev.playlists || []).map(String);
      setDeviceAuthCookie(res, String(dev._id), item.token, user.login);
      return json(res, 200, {
        ok: true,
        activated: true,
        token: item.token,
        user: item.user,
        playlists: buildAssignedPlaylists(playlists, ids),
        showcaseAdditions: buildCatalogShowcase(playlists, ids),
        paymentDueDate: dev.paymentDueDate || '',
        subscription: await deviceSubscription(cols, dev, user),
        serverDate: require('./payment-ledger').limaDate()
      });
    }

    return json(res, 200, {
      ok: true,
      activated: false,
      code: item.code,
      expiresAt: item.expiresAt
    });
  }

  // ---- TV: login con usuario/password que crea el admin ----
  if (pathname === '/api/ott/login' && req.method === 'POST') {
    if (isLoginRateLimited(req, 'user')) {
      return json(res, 429, { ok: false, error: 'Demasiados intentos fallidos. Espera unos minutos.' });
    }
    const u = await cols.users.findOne({ login: String(body.login || '').trim() });
    if (!u) {
      recordLoginFailure(req, 'user');
      return json(res, 401, { ok: false, error: 'Credenciales inválidas' });
    }
    const h = store.hashPass(body.password || '', u.salt);
    if (!safeEqualStrings(h, u.pass)) {
      recordLoginFailure(req, 'user');
      return json(res, 401, { ok: false, error: 'Credenciales inválidas' });
    }
    clearLoginFailures(req, 'user');
    const block = expired(u);
    if (block) return json(res, 403, { ok: false, error: 'Cuenta ' + block + '. Contacta a tu proveedor.' });
    return json(res, 200, { ok: true, token: sign(u._id), name: u.login });
  }

  // ---- TV: NEW DEVICE (registra o actualiza nombre del TV) ----
  if (pathname === '/api/ott/device' && req.method === 'POST') {
    const uid = verify(body.token);
    if (!uid) return json(res, 401, { ok: false, error: 'no-auth' });
    const user = await findById(cols.users, uid);
    if (!user) return json(res, 401, { ok: false, error: 'no-user' });
    const block = expired(user);
    if (block) return json(res, 403, { ok: false, error: 'Cuenta ' + block + '. Contacta a tu proveedor.' });
    const devId = sanitizeDeviceId(body.deviceId);
    if (!devId) return json(res, 400, { ok: false, error: 'Falta deviceId' });
    const name = sanitizeDeviceText(body.name || body.platform, 'SmartTV');
    const platform = sanitizeDeviceText(body.platform, '');
    const prev = await findById(cols.devices, devId);
    if (prev && String(prev.userId) !== String(uid)) return json(res, 403, { ok: false, error: 'Dispositivo de otro usuario. Contacta a tu proveedor para reasignarlo.' });

    // Si este usuario ya tenía otro registro de dispositivo con listas asignadas (por ej. al regenerarse deviceId en Tizen/MSX), heredar sus listas
    let inheritedPlaylists = [];
    let inheritedDueDate = '';
    if (!prev || !Array.isArray(prev.playlists) || prev.playlists.length === 0) {
      const allDevs = await cols.devices.find({});
      const sibling = allDevs
        .filter((d) => d && String(d.userId) === String(uid) && String(d._id) !== devId && Array.isArray(d.playlists) && d.playlists.length > 0)
        .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')))[0];
      if (sibling) {
        inheritedPlaylists = sibling.playlists.map(String);
        if (!prev?.paymentDueDate && sibling.paymentDueDate) inheritedDueDate = sibling.paymentDueDate;
      }
    }

    if (prev) {
      const nowIso = store.nowIso();
      const updSet = { name, platform, lastSeen: nowIso };
      if ((!prev.playlists || prev.playlists.length === 0) && inheritedPlaylists.length > 0) {
        updSet.playlists = inheritedPlaylists;
        if (!prev.activatedAt) updSet.activatedAt = nowIso;
      }
      if (!prev.paymentDueDate && inheritedDueDate) {
        updSet.paymentDueDate = inheritedDueDate;
      }
      await cols.devices.updateOne({ _id: prev._id }, { $set: updSet });
    } else {
      const nowIso = store.nowIso();
      await cols.devices.insertOne({
        _id: devId,
        userId: uid,
        name,
        platform,
        playlists: inheritedPlaylists,
        ...(inheritedDueDate ? { paymentDueDate: inheritedDueDate } : {}),
        ...(inheritedPlaylists.length > 0 ? { activatedAt: nowIso } : {}),
        created: nowIso,
        lastSeen: nowIso
      });
    }

    // Etiquetar cualquier código pendiente de esta TV con el usuario que acaba de iniciar sesión
    const allCodes = await cols.codes.find({});
    for (const c of allCodes) {
      if (c && c.deviceId === devId && !c.activated) {
        await cols.codes.updateOne({ _id: c._id }, { $set: { userId: user._id, user: { id: user._id, login: user.login } } });
      }
    }

    const dev = await findById(cols.devices, devId);
    const pls = await cols.playlists.find({}, PLAYLIST_METADATA_PROJECTION);
    const devPls = (dev && dev.playlists ? dev.playlists : []).map(String);
    const mine = buildAssignedPlaylists(pls, devPls);
    const showcaseAdditions = buildCatalogShowcase(pls, devPls);
    setDeviceAuthCookie(res, String(dev._id), body.token, user.login);
    return json(res, 200, { ok: true, device: { id: dev._id, name: dev.name }, playlists: mine, showcaseAdditions,
      paymentDueDate: dev.paymentDueDate || '', subscription: await deviceSubscription(cols, dev, user), serverDate: require('./payment-ledger').limaDate() });
  }

  // ---- TV: botón rojo = refrescar carpetas asignadas ----
  if (pathname === '/api/ott/feed' && req.method === 'GET') {
    const a = await authedDevice(body, query);
    if (a.err) {
      const ck = parseDeviceAuthCookie(req);
      const reqDevId = String(body.deviceId || query.deviceId || '').trim();
      if (ck && (!reqDevId || ck.deviceId === reqDevId)) clearDeviceAuthCookie(res);
      return json(res, 401, { ok: false, error: a.err });
    }
    setDeviceAuthCookie(res, String(a.dev._id), a.reassignedToken || body.token || query.token, a.reassignedLogin || a.user.login);
    let devPls = (a.dev.playlists || []).map(String);
    if (devPls.length === 0) {
      const allDevs = await a.cols.devices.find({});
      const sibling = allDevs
        .filter((d) => d && String(d.userId) === String(a.user._id) && String(d._id) !== String(a.dev._id) && Array.isArray(d.playlists) && d.playlists.length > 0)
        .sort((x, y) => String(y.lastSeen || '').localeCompare(String(x.lastSeen || '')))[0];
      if (sibling) {
        devPls = sibling.playlists.map(String);
        a.dev.playlists = devPls;
        const nowIso = store.nowIso();
        const syncSet = { playlists: devPls, lastSeen: nowIso };
        if (!a.dev.activatedAt) {
          syncSet.activatedAt = a.dev.created || nowIso;
          a.dev.activatedAt = syncSet.activatedAt;
        }
        if (!a.dev.paymentDueDate && sibling.paymentDueDate) {
          a.dev.paymentDueDate = sibling.paymentDueDate;
          syncSet.paymentDueDate = sibling.paymentDueDate;
        }
        await a.cols.devices.updateOne({ _id: a.dev._id }, { $set: syncSet });
      } else {
        Promise.resolve(a.cols.devices.updateOne({ _id: a.dev._id }, { $set: { lastSeen: store.nowIso() } })).catch(() => {});
      }
    } else {
      Promise.resolve(a.cols.devices.updateOne({ _id: a.dev._id }, { $set: { lastSeen: store.nowIso() } })).catch(() => {});
    }
    const [pls, subscription] = await Promise.all([
      getCachedPlaylistsMetadata(a.cols),
      deviceSubscription(a.cols, a.dev, a.user)
    ]);
    const mine = buildAssignedPlaylists(pls, devPls);
    const showcaseAdditions = buildCatalogShowcase(pls, devPls);
    const resp = { ok: true, playlists: mine, showcaseAdditions, paymentDueDate: a.dev.paymentDueDate || '', subscription,
      serverDate: require('./payment-ledger').limaDate() };
    if (a.reassignedToken) {
      resp.token = a.reassignedToken;
      resp.userLogin = a.reassignedLogin || '';
    }
    const encoding = (req.headers && req.headers['accept-encoding']) || '';
    const bodyStr = JSON.stringify(resp);
    if (/\bgzip\b/i.test(encoding) && !/gzip\s*;\s*q=0(?:\.0*)?(?:\s*[,;]|\s*$)/i.test(encoding) && bodyStr.length > 1024) {
      try {
        const gz = await new Promise((resolve, reject) => require('node:zlib').gzip(bodyStr, (err, data) => err ? reject(err) : resolve(data)));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(gz);
      } catch (eGz) {}
    }
    return json(res, 200, resp);
  }

  // ---- TV: descargar M3U / EPG asignados (proxy, evita CORS) ----
  if ((pathname.indexOf('/api/ott/music/stream') === 0 || pathname.indexOf('/api/ott/music/radio') === 0) && (req.method === 'GET' || req.method === 'HEAD')) {
    return require('./ott-music').handleMusicStream(req, res, pathname, query);
  }
  if ((pathname === '/api/ott/music/m3u' || (pathname === '/api/ott/m3u' && query.pid === '__music')) && req.method === 'GET') {
    const a = await authedDevice(body, query);
    if (a.err) return json(res, 401, { ok: false, error: a.err });
    const ottMusic = require('./ott-music');
    if ((a.dev.playlists || []).map(String).indexOf('__music') < 0) return json(res, 403, { ok: false, error: 'TeamG Music no habilitado en este dispositivo' });
    const isNetcast = (req.headers && req.headers['user-agent'] && req.headers['user-agent'].indexOf('NetCast') !== -1 && req.headers['user-agent'].indexOf('Web0S') === -1);
    const fwdProto = isNetcast ? 'http' : ((req.headers && req.headers['x-forwarded-proto']) ? String(req.headers['x-forwarded-proto']).split(',')[0].trim() : ((req.connection && req.connection.encrypted) ? 'https' : 'http'));
    const fwdHost = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) ? String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0].trim() : 'ott.teamg.store';
    const baseUrl = fwdProto + '://' + fwdHost;
    const isFresh = (query.refresh === '1' || !!query._cb);
    const musicTicket = signProxyTicket('music', 86400);
    const m3uText = await ottMusic.buildMusicM3u(baseUrl, query.q || '', isFresh, musicTicket);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    return res.end(m3uText);
  }
  if ((pathname === '/api/ott/m3u' || pathname === '/api/ott/epg') && req.method === 'GET') {
    const a = await authedDevice(body, query);
    if (a.err) return json(res, 401, { ok: false, error: a.err });
    const pl = await findById(a.cols.playlists, query.pid, { _id: 1, name: 1, badge: 1, allPlans: 1, url: 1, epgUrl: 1, expiresAt: 1, recentAdditions: 1, updatedAt: 1, created: 1 });
    const devPls = (a.dev.playlists || []).map(String);
    if (!pl || (devPls.indexOf(String(pl._id)) < 0 && !isAutoAllPlansPlaylist(pl))) return json(res, 403, { ok: false, error: 'No asignada' });
    if (playlistExpired(pl)) return json(res, 410, { ok: false, error: 'Lista expirada' });
    const isFresh = (query.refresh === '1' || !!query._cb);
    if (pathname === '/api/ott/m3u') {
      const id = String(pl._id), revision = String(pl.updatedAt || pl.created || '');
      let cached = playlistContentCache.get(id);
      let text = null;
      if (!isFresh && cached && cached.revision === revision) {
        cached.ts = Date.now();
        text = cached.text;
      } else {
        const content = await findById(a.cols.playlists, query.pid, { _id: 1, url: 1, customM3u: 1, updatedAt: 1, created: 1 });
        if (content && content.customM3u) {
          text = content.customM3u;
          const rev = String(content.updatedAt || content.created || '');
          cached = cachePlaylistContent(id, rev, text);
          if (!Array.isArray(pl.recentAdditions)) {
            try {
              const summary = summarizePlaylistAdditions(parseM3uText(text).channels, pl.name || '');
              Promise.resolve(a.cols.playlists.updateOne({ _id: pl._id }, { $set: { recentAdditions: summary.recentAdditions, seriesLatest: summary.seriesLatest } })).catch(() => {});
            } catch (eBackfill) {}
          }
        }
      }
      if (text) {
        prewarmPlaylistIcons(a.cols, text);
        const headers = {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Vary': 'Accept-Encoding'
        };
        let payload = text;
        const encoding = req.headers['accept-encoding'] || '';
        if (/\bgzip\b/i.test(encoding) && !/gzip\s*;\s*q=0(?:\.0*)?(?:\s*[,;]|\s*$)/i.test(encoding)) {
          if (cached && cached.gzip) {
            payload = cached.gzip;
          } else {
            payload = await new Promise((resolve, reject) => require('node:zlib').gzip(text, (err, data) => err ? reject(err) : resolve(data)));
            if (cached) cached.gzip = payload;
          }
          headers['Content-Encoding'] = 'gzip';
        }
        res.writeHead(200, headers);
        res.end(payload);
        return;
      }
    }
    let target = pathname === '/api/ott/m3u' ? pl.url : (pl.epgUrl || '');
    if (!target) return json(res, 404, { ok: false, error: 'Sin URL' });
    try {
      const text = await getCachedOrFetchText(target, isFresh);
      if (pathname === '/api/ott/m3u' && text) {
        prewarmPlaylistIcons(a.cols, text);
      }
      const headers = {
        'Content-Type': pathname === '/api/ott/m3u' ? 'text/plain; charset=utf-8' : 'application/xml; charset=utf-8',
        'Cache-Control': pathname === '/api/ott/m3u' ? 'no-cache, no-store, must-revalidate' : 'public, max-age=300',
        'Vary': 'Accept-Encoding'
      };
      let payload = text;
      const encoding = (req.headers && req.headers['accept-encoding']) || '';
      if (pathname === '/api/ott/m3u' && /\bgzip\b/i.test(encoding) && !/gzip\s*;\s*q=0(?:\.0*)?(?:\s*[,;]|\s*$)/i.test(encoding)) {
        payload = await new Promise((resolve, reject) => require('node:zlib').gzip(text, (err, data) => err ? reject(err) : resolve(data)));
        headers['Content-Encoding'] = 'gzip';
      }
      res.writeHead(200, headers);
      res.end(payload);
    } catch (e) { return json(res, 502, { ok: false, error: 'No se pudo descargar: ' + e.message }); }
    return;
  }

// Helper para realizar peticiones HTTP/HTTPS siguiendo redirecciones (301, 302, 307, 308)
function fetchWithRedirects(targetUrl, options, maxRedirects, callback) {
  if (typeof maxRedirects === 'function') {
    callback = maxRedirects;
    maxRedirects = 5;
  }
  if (maxRedirects <= 0) {
    return callback(new Error('Demasiadas redirecciones'));
  }

  const cleanUrl = unwrapNestedStreamUrl(targetUrl);
  if (isBlockedInternalUrl(cleanUrl)) {
    return callback(new Error('URL interna o privada no permitida'));
  }

  try {
    const parsed = new URL(cleanUrl);
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? require('https') : require('http');
    const reqHeaders = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    }, (options && options.headers) || {});

    const sendReq = (allowInsecureTls) => {
      let settled = false;
      const done = (err, upRes, upReq, finalUrl) => {
        if (settled) return;
        settled = true;
        callback(err, upRes, upReq, finalUrl);
      };
      const req = mod.request(cleanUrl, {
        method: (options && options.method) || 'GET',
        headers: reqHeaders,
        lookup: safeDnsLookup,
        rejectUnauthorized: !allowInsecureTls,
        timeout: (options && options.timeout) || 30000
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = new URL(res.headers.location, cleanUrl).toString();
          res.resume();
          if (isBlockedInternalUrl(redirectUrl)) {
            return done(new Error('Redirección interna bloqueada'));
          }
          settled = true;
          return fetchWithRedirects(redirectUrl, options, maxRedirects - 1, callback);
        }
        done(null, res, req, cleanUrl);
      });

      req.on('error', (err) => {
        if (isHttps && !allowInsecureTls && isRecoverableTlsCertError(err)) {
          settled = true;
          return sendReq(true);
        }
        done(err);
      });
      req.on('timeout', () => {
        try { req.destroy(); } catch (e) {}
        done(new Error('Timeout de conexion'));
      });
      req.end();
    };
    sendReq(false);
  } catch (err) {
    callback(err);
  }
}

  // Embedded subtitle extraction is an offline/admin operation, never a playback request.
  if (pathname === '/api/ott/tracks' && req.method === 'GET') {
    return json(res, 200, {ok:true, tracks:[], audioTracks:[], nativeOnly:true});
  }
  if (pathname === '/api/ott/audio-tracks' && req.method === 'GET') {
    const target = unwrapNestedStreamUrl(query.url || '');
    if (!target) return json(res, 400, { ok: false, error: 'Falta url' });
    if (isBlockedInternalUrl(target)) return json(res, 400, { ok: false, error: 'URL no permitida' });
    const access = await authorizeMediaProxyRequest(req, query, target);
    if (!access.ok) return json(res, 403, { ok: false, audioTracks: [], duration: 0, error: 'Acceso no autorizado' });
    try {
      const result = await require('./android-audio').probeTracks(target);
      return json(res, 200, { ok: true, audioTracks: result.audioTracks || [], duration: result.duration || 0 });
    } catch (err) {
      return json(res, 200, { ok: false, audioTracks: [], duration: 0, error: err.message });
    }
  }
  if (pathname.indexOf('/api/ott/subtitle/') === 0 && req.method === 'GET') {
    const id = pathname.slice('/api/ott/subtitle/'.length).replace(/\.vtt$/, '');
    const saved = await cols.icons.findOne({_id:id});
    if (!saved || saved.type !== 'subtitle') return json(res, 404, {ok:false});
    res.writeHead(200, {'Content-Type':'text/vtt; charset=utf-8', 'Access-Control-Allow-Origin':'*', 'Cache-Control':'public, max-age=86400'});
    return res.end(saved.text);
  }
  if (pathname === '/api/ott/subtitles' && req.method === 'GET') {
    const target = unwrapNestedStreamUrl(query.url || '');
    let parsed;
    try { parsed = new URL(target); } catch (e) { return json(res, 400, {ok:false,error:'URL inválida'}); }
    if (!/^https?:$/.test(parsed.protocol) || !/\.(srt|vtt)$/i.test(parsed.pathname)) {
      return json(res, 422, {ok:false,error:'Usa una pista nativa de la TV o un archivo externo SRT/VTT preparado.'});
    }
    if (isBlockedInternalUrl(target)) {
      return json(res, 400, {ok:false,error:'URL no permitida'});
    }
    const subAccess = await authorizeMediaProxyRequest(req, query, target);
    if (!subAccess.ok) {
      return json(res, 403, {ok:false,error:'Acceso no autorizado'});
    }
    let finished = false, request, upstream, chunks = [], bytes = 0;
    function fail(code) {
      if (finished) return;
      finished = true; clearTimeout(deadline);
      if (upstream) upstream.destroy(); if (request) request.destroy();
      return json(res, code, {ok:false,error:'No se pudo cargar el subtítulo externo.'});
    }
    const deadline = setTimeout(() => fail(504), 15000);
    res.on && res.on('close', () => { if (!finished) { finished=true; clearTimeout(deadline); if (upstream) upstream.destroy(); if (request) request.destroy(); } });
    fetchWithRedirects(target, {timeout:12000}, 5, (err, upRes, upReq) => {
      if (finished) { if (upRes) upRes.destroy(); if (upReq) upReq.destroy(); return; }
      request = upReq; upstream = upRes;
      if (err || !upRes || upRes.statusCode !== 200) return fail(502);
      upRes.on('data', chunk => { bytes += chunk.length; if (bytes > 2097152) return fail(413); chunks.push(chunk); });
      upRes.on('error', () => fail(502));
      upRes.on('end', () => {
        if (finished) return;
        let vtt;
        try { vtt = require('./subtitle-utils').toVtt(Buffer.concat(chunks).toString('utf8')); } catch(e) { return fail(422); }
        finished = true; clearTimeout(deadline);
        res.writeHead(200, {'Content-Type':'text/vtt; charset=utf-8','Access-Control-Allow-Origin':'*','Cache-Control':'public, max-age=86400'});
        res.end(vtt);
      });
    });
    return;
  }

  if (pathname.indexOf('/api/ott/icon/') === 0 && req.method === 'GET') {
    const iconId = pathname.replace('/api/ott/icon/', '').trim();
    if (!iconId) return json(res, 404, { ok: false });
    const etag = '"' + iconId + '"';
    const inm = (req && req.headers && req.headers['if-none-match']) ? String(req.headers['if-none-match']) : '';
    if (inm && inm.indexOf(iconId) !== -1) {
      res.writeHead(304, {
        'ETag': etag,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      return res.end();
    }
    if (iconBufferCache.has(iconId)) {
      const cached = iconBufferCache.get(iconId);
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Length': String(cached.buf.length),
        'ETag': etag,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Expires': new Date(Date.now() + 31536000000).toUTCString()
      });
      return res.end(cached.buf);
    }
    const icon = await cols.icons.findOne({ _id: iconId });
    if (!icon || !icon.data) return json(res, 404, { ok: false });
    try {
      const cached = cacheIconRow(iconId, icon.data);
      if (!cached) return json(res, 500, { ok: false });
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Length': String(cached.buf.length),
        'ETag': etag,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Expires': new Date(Date.now() + 31536000000).toUTCString()
      });
      res.end(cached.buf);
      return;
    } catch (e) {
      return json(res, 500, { ok: false });
    }
  }

  // ---- ADMIN: login con usuario+password (no ADMIN_KEY) ----
  if (pathname.indexOf('/api/ott/admin/') === 0) {
    await ensureAdmin(cols);
    const sub = pathname.replace('/api/ott/admin/', '');
    if (sub === 'login' && req.method === 'POST') {
      if (isLoginRateLimited(req, 'admin')) {
        return json(res, 429, { ok: false, error: 'Demasiados intentos fallidos. Espera unos minutos.' });
      }
      const u = await cols.users.findOne({ login: String(body.login || '').trim() });
      if (!u || u.role !== 'admin') {
        recordLoginFailure(req, 'admin');
        return json(res, 401, { ok: false, error: 'Credenciales inválidas' });
      }
      const h = store.hashPass(body.password || '', u.salt);
      if (!safeEqualStrings(h, u.pass)) {
        recordLoginFailure(req, 'admin');
        return json(res, 401, { ok: false, error: 'Credenciales inválidas' });
      }
      clearLoginFailures(req, 'admin');
      if (u.active === false) return json(res, 403, { ok: false, error: 'Desactivado' });
      return json(res, 200, { ok: true, token: admSign(u._id), name: u.login });
    }
    if (!(await adminAuthed(cols, req))) return json(res, 403, { ok: false, error: 'admin' });
    if (sub === 'payments' && req.method === 'GET') {
      const ledger = require('./payment-ledger');
      try {
        return json(res, 200, { ok: true, ...ledger.summary(await cols.payments.find({}), query.month || ledger.limaDate().slice(0, 7)) });
      } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    }
    if (sub === 'payments' && req.method === 'POST') {
      let record;
      try { record = require('./payment-ledger').validate(body); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (record.deviceId) {
        const device = await findById(cols.devices, record.deviceId);
        if (!device) return json(res, 404, { ok: false, error: 'Dispositivo no encontrado' });
        record.clientName = device.note || device.name || record.deviceId;
      }
      const existing = await cols.payments.findOne({ _id: record._id });
      if (existing) {
        if (['date', 'amountCents', 'deviceId', 'description', 'method', 'planId'].some(k => existing[k] !== record[k])) {
          return json(res, 409, { ok: false, error: 'Esta operación ya se registró con otros datos. Actualiza para registrar un pago nuevo.' });
        }
        return json(res, 200, { ok: true, id: existing._id, duplicate: true });
      }
      try { await cols.payments.insertOne(record); }
      catch (e) { if (e.code !== 11000) throw e; }
      return json(res, 200, { ok: true, id: record._id });
    }
    if (sub === 'payments/void' && req.method === 'POST') {
      const record = await cols.payments.findOne({ _id: String(body.id || '') });
      if (!record) return json(res, 404, { ok: false, error: 'Movimiento no encontrado' });
      await cols.payments.updateOne({ _id: record._id }, { $set: { voided: true, voidedAt: store.nowIso() } });
      return json(res, 200, { ok: true });
    }
    if (sub === 'overview' && req.method === 'GET') {
      try {
        const readStarted = Date.now();
        const readTimings = [];
        async function readOverview(name, col, projection) {
          const started = Date.now();
          const rows = await col.find({}, projection);
          readTimings.push(name + ';dur=' + (Date.now() - started));
          return rows;
        }
        const [users, devices, playlists, codes] = await Promise.all([
          readOverview('users', cols.users, { _id: 1, role: 1, login: 1, active: 1, expires: 1, created: 1 }),
          readOverview('devices', cols.devices, { _id: 1, userId: 1, name: 1, note: 1, paymentDueDate: 1, platform: 1, playlists: 1, created: 1, activatedAt: 1, lastSeen: 1 }),
          readOverview('playlists', cols.playlists, { _id: 1, name: 1, url: 1, epgUrl: 1, color: 1, badge: 1, expiresAt: 1, allPlans: 1 }),
          cols.codes ? readOverview('codes', cols.codes, { _id: 1, deviceId: 1, userId: 1, activated: 1, activatedAt: 1 }) : Promise.resolve([]),
        ]);
        const userList = Array.isArray(users) ? users : [];
        const deviceList = Array.isArray(devices) ? devices : [];
        const playlistList = Array.isArray(playlists) ? playlists : [];
        const codeList = Array.isArray(codes) ? codes : [];
        const codeActivatedByOwner = new Map();
        const codeActivatedByDev = new Map();
        for (const c of codeList) {
          if (!c || !c.activated || !c.activatedAt || !c.deviceId) continue;
          const actStr = String(c.activatedAt);
          const devKey = String(c.deviceId);
          const prevDevAct = codeActivatedByDev.get(devKey);
          if (!prevDevAct || actStr > prevDevAct) codeActivatedByDev.set(devKey, actStr);
          if (c.userId) {
            const ownerKey = devKey + '|' + String(c.userId);
            const prevOwnerAct = codeActivatedByOwner.get(ownerKey);
            if (!prevOwnerAct || actStr > prevOwnerAct) codeActivatedByOwner.set(ownerKey, actStr);
          }
        }
        if (res.setHeader) res.setHeader('Server-Timing', 'auth;dur=' + (readStarted - requestStarted) + ', db;dur=' + (Date.now() - readStarted) + ', ' + readTimings.join(', '));
        return json(res, 200, {
          ok: true, mode: cols.mode, serverDate: require('./payment-ledger').limaDate(),
          users: userList.filter((u) => u && u.role !== 'admin').map((u) => ({ id: u._id, login: u.login, active: u.active !== false, expires: u.expires || '', created: u.created })),
          devices: deviceList.filter(Boolean).map((d) => {
            const devKey = String(d._id);
            const ownerKey = devKey + '|' + String(d.userId || '');
            const activatedAt = d.activatedAt || codeActivatedByOwner.get(ownerKey) || (!d.created ? codeActivatedByDev.get(devKey) : '') || d.created || '';
            return { id: d._id, userId: d.userId, name: d.name, note: d.note || '', paymentDueDate: d.paymentDueDate || '', platform: d.platform, playlists: d.playlists || [], created: d.created || '', activatedAt, lastSeen: d.lastSeen };
          }),
          playlists: playlistList.filter(Boolean).map((p) => {
            const isHw = isHalloween(p);
            const isNav = isNavidad(p);
            let color = normalizeColor(p && p.color);
            let badge = normalizeBadge(p && p.badge);
            if (!isHw) {
              if (color === HALLOWEEN_ORANGE || color === '#ff6a00') color = '';
              if (/halloween/i.test(badge)) badge = '';
            } else {
              color = color || HALLOWEEN_ORANGE;
              badge = badge || 'HALLOWEEN';
            }
            if (!isNav) {
              if (color === NAVIDAD_RED || color === '#e11d48') color = '';
              if (/navidad/i.test(badge)) badge = '';
            } else if (!isHw) {
              color = color || NAVIDAD_RED;
              badge = badge || 'NAVIDAD';
            }
            return { id: p._id, name: p.name, url: p.url, epgUrl: p.epgUrl || '', color, badge, allPlans: Boolean(p.allPlans || isNav), expiresAt: normalizeExpires(p.expiresAt), expired: playlistExpired(p) };
          }).sort((aPl, bPl) => {
            const aSp = (!aPl.expired && (aPl.badge === 'NAVIDAD' || aPl.badge === 'HALLOWEEN')) ? 1 : 0;
            const bSp = (!bPl.expired && (bPl.badge === 'NAVIDAD' || bPl.badge === 'HALLOWEEN')) ? 1 : 0;
            return bSp - aSp;
          }),
        });
      } catch (errOverview) {
        console.error('[Admin Overview Error]:', errOverview);
        return json(res, 500, { ok: false, error: (errOverview && errOverview.message) || 'Error al obtener datos' });
      }
    }
    if (sub === 'user' && req.method === 'POST') {
      // crear (sin id) o actualizar (con id): active, expires, password
      if (body.id) {
        const prev = await findById(cols.users, body.id);
        if (!prev) return json(res, 404, { ok: false, error: 'Usuario no encontrado' });
        const upd = {};
        if (typeof body.active === 'boolean') upd.active = body.active;
        if (typeof body.expires === 'string') upd.expires = body.expires.slice(0, 10);
        if (body.password) {
          const salt = crypto.randomBytes(8).toString('hex');
          upd.salt = salt; upd.pass = store.hashPass(body.password, salt);
        }
        await cols.users.updateOne({ _id: prev._id }, { $set: upd });
        adminAuthCache.delete(String(prev._id));
        return json(res, 200, { ok: true });
      }
      const login = String(body.login || '').trim();
      if (!login || !body.password) return json(res, 400, { ok: false, error: 'login+password' });
      if (await cols.users.findOne({ login })) return json(res, 409, { ok: false, error: 'Existe' });
      const salt = crypto.randomBytes(8).toString('hex');
      const u = { _id: store.uid(), login, salt, pass: store.hashPass(body.password, salt), role: 'fake', active: body.active !== false, expires: String(body.expires || '').slice(0, 10), created: store.nowIso() };
      await cols.users.insertOne(u);
      return json(res, 200, { ok: true, id: u._id });
    }
    if (sub === 'user' && req.method === 'DELETE') {
      await cols.users.deleteOne({ _id: String(query.id || '') });
      return json(res, 200, { ok: true });
    }
    if (sub === 'playlist' && req.method === 'POST') {
      // crear (sin id) o actualizar (con id): nombre + color/badge/expires para especiales como Halloween / Navidad
      const isHw = /halloween/i.test(body.name || '') || /halloween/i.test(body.badge || '');
      const isNav = /navidad/i.test(body.name || '') || /navidad/i.test(body.badge || '');
      const navRed = '#e11d48';
      let color = normalizeColor(body.color);
      let badge = normalizeBadge(body.badge);
      if (!isHw) {
        if (color === HALLOWEEN_ORANGE || color === '#ff6a00') color = '';
        if (/halloween/i.test(badge)) badge = '';
      } else {
        color = color || HALLOWEEN_ORANGE;
        badge = badge || 'HALLOWEEN';
      }
      if (!isNav) {
        if (color === navRed) color = '';
        if (/navidad/i.test(badge)) badge = '';
      } else if (!isHw) {
        color = color || navRed;
        badge = badge || 'NAVIDAD';
      }
      const expiresAt = normalizeExpires(body.expiresAt || body.expires);
      if (body.id) {
        const prev = await findById(cols.playlists, body.id);
        if (!prev) return json(res, 404, { ok: false, error: 'Playlist no encontrada' });
        const upd = { updatedAt: store.nowIso() };
        if (typeof body.name === 'string' && body.name.trim()) upd.name = String(body.name).trim().slice(0, 80);
        if (typeof body.url === 'string' && body.url.trim()) upd.url = String(body.url).trim();
        if (typeof body.epgUrl === 'string') upd.epgUrl = String(body.epgUrl || '');
        if (body.color !== undefined) upd.color = color;
        if (body.badge !== undefined) upd.badge = badge;
        if (body.expiresAt !== undefined || body.expires !== undefined) upd.expiresAt = expiresAt;
        if (body.allPlans !== undefined) upd.allPlans = Boolean(body.allPlans);
        await cols.playlists.updateOne({ _id: prev._id }, { $set: upd });
        invalidatePlaylistsMetadataCache();
        return json(res, 200, { ok: true, id: String(prev._id), name: upd.name || prev.name });
      }
      if (!body.name || !body.url) return json(res, 400, { ok: false, error: 'name+url' });
      const p = { _id: store.uid(), name: String(body.name).trim().slice(0, 80), url: String(body.url), epgUrl: String(body.epgUrl || ''), color, badge, expiresAt, allPlans: Boolean(body.allPlans || isNav), created: store.nowIso() };
      await cols.playlists.insertOne(p);
      invalidatePlaylistsMetadataCache();
      return json(res, 200, { ok: true, id: p._id });
    }
    if (sub === 'playlist/halloween' && req.method === 'POST') {
      // Atajo: crea o actualiza la playlist especial Halloween en naranja #ff6a00 con caducidad 02-nov.
      const year = new Date().getFullYear();
      const expiresAt = normalizeExpires(body.expiresAt) || (year + '-11-02');
      const url = String(body.url || '').trim();
      if (!url) return json(res, 400, { ok: false, error: 'url' });
      const name = String(body.name || '🎃 Halloween').trim().slice(0, 80) || '🎃 Halloween';
      const prev = (await cols.playlists.find({})).filter((x) => /halloween/i.test(x.name || '') || normalizeBadge(x.badge) === 'HALLOWEEN')[0] || null;
      if (prev) {
        await cols.playlists.updateOne({ _id: prev._id }, { $set: { name, url, color: HALLOWEEN_ORANGE, badge: 'HALLOWEEN', expiresAt, updatedAt: store.nowIso() } });
        return json(res, 200, { ok: true, id: prev._id, reused: true });
      }
      const p = { _id: store.uid(), name, url, epgUrl: String(body.epgUrl || ''), color: HALLOWEEN_ORANGE, badge: 'HALLOWEEN', expiresAt, created: store.nowIso() };
      await cols.playlists.insertOne(p);
      return json(res, 200, { ok: true, id: p._id });
    }
    if (sub === 'playlist/navidad' && req.method === 'POST') {
      // Atajo: crea o actualiza la playlist Especial Navidad en rojo #e11d48 para todos los planes con caducidad 07-ene.
      const now = new Date();
      const targetYear = now.getMonth() >= 9 ? now.getFullYear() + 1 : now.getFullYear();
      const expiresAt = normalizeExpires(body.expiresAt) || (targetYear + '-01-07');
      const url = String(body.url || 'https://ott.teamg.store/hosted/especial-navidad.m3u8').trim();
      const name = String(body.name || '🎄 Especial Navidad').trim().slice(0, 80) || '🎄 Especial Navidad';
      const prev = (await cols.playlists.find({})).filter((x) => /navidad/i.test(x.name || '') || normalizeBadge(x.badge) === 'NAVIDAD')[0] || null;
      if (prev) {
        await cols.playlists.updateOne({ _id: prev._id }, { $set: { name, url, color: NAVIDAD_RED, badge: 'NAVIDAD', allPlans: true, expiresAt, updatedAt: store.nowIso() } });
        return json(res, 200, { ok: true, id: prev._id, reused: true });
      }
      const p = { _id: store.uid(), name, url, epgUrl: String(body.epgUrl || ''), color: NAVIDAD_RED, badge: 'NAVIDAD', allPlans: true, expiresAt, created: store.nowIso() };
      await cols.playlists.insertOne(p);
      return json(res, 200, { ok: true, id: p._id });
    }
    if (sub === 'playlist' && req.method === 'DELETE') {
      await cols.playlists.deleteOne({ _id: String(query.id || '') });
      invalidatePlaylistsMetadataCache();
      return json(res, 200, { ok: true });
    }
    if (sub === 'assign' && req.method === 'POST') {
      if (!body.deviceId || !Array.isArray(body.playlistIds)) return json(res, 400, { ok: false, error: 'deviceId+playlistIds' });
      const dev = await findById(cols.devices, body.deviceId);
      if (!dev) return json(res, 404, { ok: false, error: 'Dispositivo no encontrado' });
      const ids = body.playlistIds.map(String);
      if (ids.length) {
        const available = new Set((await cols.playlists.find({}, { _id: 1 })).map((p) => String(p._id)));
        available.add('__music');
        if (ids.some((id) => !available.has(id))) return json(res, 404, { ok: false, error: 'Lista no encontrada' });
      }
      const assignSet = { playlists: ids };
      if (ids.length > 0 && !dev.activatedAt && (!Array.isArray(dev.playlists) || dev.playlists.length === 0)) {
        assignSet.activatedAt = store.nowIso();
      }
      await cols.devices.updateOne({ _id: dev._id }, { $set: assignSet });
      return json(res, 200, { ok: true });
    }
    if (sub === 'device' && req.method === 'DELETE') {
      const dev = await findById(cols.devices, String(query.id || ''));
      if (!dev) return json(res, 404, { ok: false, error: 'Dispositivo no encontrado' });
      await cols.devices.deleteOne({ _id: dev._id });
      return json(res, 200, { ok: true });
    }
    if (sub === 'device' && req.method === 'PUT') {
      // edición admin: nota interna (no afecta al cliente) y/o reasignar fake-user
      if (!body.id) return json(res, 400, { ok: false, error: 'id' });
      const dev = await findById(cols.devices, body.id);
      if (!dev) return json(res, 404, { ok: false, error: 'Dispositivo no encontrado' });
      const upd = {};
      if (typeof body.note === 'string') upd.note = body.note.slice(0, 120);
      // Reminder metadata only; account access remains independent.
      if (body.paymentDueDate !== undefined) {
        const value = body.paymentDueDate;
        if (typeof value !== 'string' || (value !== '' &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0, 4) === '0000' ||
           !Number.isFinite(Date.parse(value + 'T00:00:00Z')) ||
           new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value))) {
          return json(res, 400, { ok: false, error: 'Fecha de vencimiento inválida. Usa AAAA-MM-DD o déjala vacía.' });
        }
        upd.paymentDueDate = value;
      }
      if (typeof body.name === 'string' && body.name.trim()) upd.name = body.name.trim().slice(0, 60);
      if (typeof body.userId === 'string') {
        const nu = await findById(cols.users, body.userId);
        if (!nu) return json(res, 404, { ok: false, error: 'usuario' });
        if (dev.userId && String(dev.userId) !== String(body.userId)) {
          upd.reassignedFrom = String(dev.userId);
        }
        upd.userId = body.userId;
      }
      await cols.devices.updateOne({ _id: dev._id }, { $set: upd });
      return json(res, 200, { ok: true });
    }

    if (sub === 'code/activate' && req.method === 'POST') {
      const rawCode = String(body.code || '').replace(/[\s-]/g, '').trim();
      if (!rawCode) return json(res, 400, { ok: false, error: 'Ingresa el código de activación' });
      if (!body.userId) return json(res, 400, { ok: false, error: 'Selecciona un fake-user (cliente)' });

      const allCodes = await cols.codes.find({});
      const record = allCodes.find((c) => c && (c.codeRaw === rawCode || String(c.code).replace(/[\s-]/g, '') === rawCode));
      if (!record) return json(res, 404, { ok: false, error: 'Código no encontrado. Verifica los dígitos en la pantalla de la TV.' });
      if (record.expiresAt < Date.now()) return json(res, 400, { ok: false, error: 'El código ha expirado (límite de 12 horas).' });
      if (record.activated) return json(res, 400, { ok: false, error: 'Este código ya fue activado previamente.' });

      const user = await findById(cols.users, body.userId);
      if (!user || user.role === 'admin') return json(res, 400, { ok: false, error: 'Usuario cliente no válido' });
      const block = expired(user);
      if (block) return json(res, 400, { ok: false, error: 'La cuenta ' + user.login + ' está ' + block });

      const playlistIds = Array.isArray(body.playlistIds) ? body.playlistIds.map(String) : [];
      if (playlistIds.length > 0) {
        const available = new Set((await cols.playlists.find({}, { _id: 1 })).map((p) => String(p._id)));
        available.add('__music');
        if (playlistIds.some((id) => !available.has(id))) {
          return json(res, 404, { ok: false, error: 'Una de las listas asignadas no existe' });
        }
      }

      const devId = record.deviceId;
      const prevDev = await findById(cols.devices, devId);
      const note = (typeof body.note === 'string' && body.note.trim()) ? body.note.trim().slice(0, 120) : (prevDev?.note || '');
      const devName = record.deviceName || (prevDev ? prevDev.name : 'Smart TV');
      const platform = record.platform || (prevDev ? prevDev.platform : '');

      const nowIso = store.nowIso();
      if (prevDev) {
        const setFields = {
          userId: user._id,
          name: devName,
          platform: platform,
          note: note,
          playlists: playlistIds,
          activatedAt: nowIso,
          lastSeen: nowIso
        };
        if (prevDev.userId && String(prevDev.userId) !== String(user._id)) {
          setFields.reassignedFrom = String(prevDev.userId);
        }
        await cols.devices.updateOne({ _id: prevDev._id }, {
          $set: setFields
        });
      } else {
        await cols.devices.insertOne({
          _id: devId,
          userId: user._id,
          name: devName,
          platform: platform,
          note: note,
          playlists: playlistIds,
          created: nowIso,
          activatedAt: nowIso,
          lastSeen: nowIso
        });
      }

      const devToken = sign(user._id);
      const pls = await cols.playlists.find({}, PLAYLIST_METADATA_PROJECTION);
      const mine = buildAssignedPlaylists(pls, playlistIds);

      await cols.codes.updateOne({ _id: record._id }, {
        $set: {
          activated: true,
          activatedAt: nowIso,
          userId: user._id,
          token: devToken,
          user: { id: user._id, login: user.login },
          playlists: mine
        }
      });

      return json(res, 200, {
        ok: true,
        message: '¡TV activada con éxito!',
        deviceId: devId,
        user: user.login,
        playlistsCount: mine.length
      });
    }

    if (sub === 'codes' && req.method === 'GET') {
      const all = await cols.codes.find({});
      const now = Date.now();
      const recent = all.filter((c) => c && (c.expiresAt > (now - 12 * 3600 * 1000) || c.activated));
      recent.sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0));
      return json(res, 200, {
        ok: true,
        codes: recent.slice(0, 50).map((c) => ({
          id: c._id,
          code: c.code,
          deviceId: c.deviceId,
          deviceName: c.deviceName,
          platform: c.platform,
          createdAt: c.createdAt,
          expiresAt: c.expiresAt,
          expired: c.expiresAt < now,
          activated: !!c.activated,
          activatedAt: c.activatedAt || null,
          userId: c.userId ? String(c.userId) : '',
          user: c.user || null
        }))
      });
    }
    if (sub === 'playlist/channels' && req.method === 'GET') {
      const pl = await findById(cols.playlists, query.id, { _id: 1, name: 1, url: 1, customM3u: 1, updatedAt: 1, created: 1 });
      if (!pl) return json(res, 404, { ok: false, error: 'Lista no encontrada' });
      const id = String(pl._id), revision = String(pl.updatedAt || pl.created || '');
      const isFresh = query.refresh === '1';
      let cached = !isFresh && pl.customM3u ? playlistContentCache.get(id) : null;
      if (cached && cached.revision === revision && cached.parsed) {
        cached.ts = Date.now();
        return json(res, 200, {
          ok: true,
          playlist: { id: pl._id, name: pl.name, url: pl.url },
          channels: cached.parsed.channels,
          groups: cached.parsed.groups
        });
      }
      let text = pl.customM3u || '';
      if (text) {
        if (!cached || cached.revision !== revision) {
          cached = cachePlaylistContent(id, revision, text);
        }
      } else if (pl.url) {
        try {
          text = await getCachedOrFetchText(pl.url, isFresh);
        } catch (e) {
          return json(res, 502, { ok: false, error: 'No se pudo descargar la lista original: ' + e.message });
        }
      }
      const parsed = parseM3uText(text || '');
      if (cached && cached.revision === revision) cached.parsed = parsed;
      return json(res, 200, {
        ok: true,
        playlist: { id: pl._id, name: pl.name, url: pl.url },
        channels: parsed.channels,
        groups: parsed.groups
      });
    }

    if (sub === 'playlist/export' && req.method === 'POST') {
      const pl = await cols.playlists.findOne({ _id: String(body.id || '') });
      if (!pl) return json(res, 404, { ok: false, error: 'Lista no encontrada' });
      const text = pl.customM3u || (pl.url ? await getCachedOrFetchText(pl.url, false) : '#EXTM3U\n');
      return json(res, 200, { ok: true, name: pl.name, content: text, revision: artworkFill.revision(text) });
    }
    if (sub === 'playlist/fill-artwork' && req.method === 'POST') {
      const pl = await cols.playlists.findOne({ _id: String(body.id || '') });
      if (!pl || !Array.isArray(body.entries) || body.entries.length > 100) return json(res, 400, { ok: false, error: 'Lote inválido' });
      const text = pl.customM3u || (pl.url ? await getCachedOrFetchText(pl.url, false) : '#EXTM3U\n');
      if (artworkFill.revision(text) !== body.revision) return json(res, 409, { ok: false, error: 'La lista cambió; vuelve a cargarla' });
      const images = new Map();
      const hostHeader = req.headers.host || 'ott.teamg.store';
      for (const entry of body.entries) {
        if (!entry.data) continue;
        if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(entry.data) || entry.data.length > 150000) return json(res, 400, {ok:false,error:'Imagen inválida o demasiado grande'});
        const bytes = Buffer.from(entry.data.split(',')[1], 'base64');
        if (bytes[0] !== 255 || bytes[1] !== 216) return json(res, 400, {ok:false,error:'Formato JPEG inválido'});
        const id = 'artwork_' + crypto.createHash('sha256').update(bytes).digest('hex');
        images.set(id, entry.data);
        entry.logo = 'https://' + hostHeader + '/api/ott/icon/' + id;

        if (entry.posterData) {
          if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(entry.posterData) || entry.posterData.length > 150000) return json(res, 400, {ok:false,error:'Póster inválido o demasiado grande'});
          const pBytes = Buffer.from(entry.posterData.split(',')[1], 'base64');
          if (pBytes[0] !== 255 || pBytes[1] !== 216) return json(res, 400, {ok:false,error:'Formato JPEG de póster inválido'});
          const pId = 'artwork_' + crypto.createHash('sha256').update(pBytes).digest('hex');
          images.set(pId, entry.posterData);
          entry.seriesPoster = 'https://' + hostHeader + '/api/ott/icon/' + pId;
        }
        if (entry.seriesLogoData) {
          if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(entry.seriesLogoData) || entry.seriesLogoData.length > 150000) return json(res, 400, {ok:false,error:'Carátula de serie inválida'});
          const sBytes = Buffer.from(entry.seriesLogoData.split(',')[1], 'base64');
          if (sBytes[0] !== 255 || sBytes[1] !== 216) return json(res, 400, {ok:false,error:'Formato JPEG de carátula de serie inválido'});
          const sId = 'artwork_' + crypto.createHash('sha256').update(sBytes).digest('hex');
          images.set(sId, entry.seriesLogoData);
          entry.seriesLogo = 'https://' + hostHeader + '/api/ott/icon/' + sId;
        } else if (entry.isSeries) {
          entry.seriesLogo = entry.logo;
        }
      }
      let patched;
      try { patched = artworkFill.fillArtwork(text, body.entries); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      // Content-addressed images make retries and repeated titles inexpensive.
      const imageRows = Array.from(images.entries());
      for (let offset = 0; offset < imageRows.length; offset += 4) {
        await Promise.all(imageRows.slice(offset, offset + 4).map(async ([id, data]) => {
          if (!(await cols.icons.findOne({_id:id}))) {
            try { await cols.icons.insertOne({_id:id, data, created:store.nowIso()}); }
            catch (e) { if (e.code !== 11000) throw e; }
          }
        }));
      }
      const filter = { _id: pl._id };
      if (pl.customM3u != null) filter.customM3u = pl.customM3u;
      else if (cols.mode === 'mongo') filter.customM3u = { $exists: false };
      const artSummary = summarizePlaylistAdditions(parseM3uText(patched.text).channels, pl.name);
      const result = await cols.playlists.updateOne(filter, { $set: {
        customM3u: patched.text, artworkBackup: pl.artworkBackup || text,
        recentAdditions: artSummary.recentAdditions, seriesLatest: artSummary.seriesLatest,
        updatedAt: store.nowIso()
      } });
      if (!result.matchedCount) return json(res, 409, { ok: false, error: 'Edición simultánea; vuelve a cargar la lista' });
      if (pl.url) m3uCache.delete(pl.url);
      return json(res, 200, { ok: true, changed: patched.changed, preserved: patched.preserved, revision: artworkFill.revision(patched.text) });
    }
    if (sub === 'playlist/sync-source' && req.method === 'POST') {
      const pl = await cols.playlists.findOne({ _id: String(body.id || '') });
      if (!pl || !pl.url) return json(res, 400, { ok: false, error: 'La lista no tiene una fuente configurada' });
      let source;
      try { source = await getCachedOrFetchText(pl.url, true); }
      catch (e) { return json(res, 502, { ok: false, error: 'No se pudo descargar la fuente' }); }
      const incoming = parseM3uText(source).channels;
      if (!incoming.length) return json(res, 400, { ok: false, error: 'La fuente no contiene canales válidos; no se modificó la lista' });
      const merged = mergePlaylistSource(parseM3uText(pl.customM3u || source).channels, incoming);
      const text = serializeChannelsToM3u(merged.channels);
      const syncSummary = summarizePlaylistAdditions(merged.channels, pl.name);
      await cols.playlists.updateOne({ _id: pl._id }, { $set: {
        customM3u: text, count: merged.channels.length,
        recentAdditions: syncSummary.recentAdditions, seriesLatest: syncSummary.seriesLatest,
        updatedAt: store.nowIso()
      } });
      invalidatePlaylistsMetadataCache();
      invalidateCatalogHostIndex();
      const parsed = parseM3uText(text);
      return json(res, 200, { ok: true, channels: parsed.channels, groups: parsed.groups, added: merged.added, updated: merged.updated });
    }
    if (sub === 'test-channels' && req.method === 'POST') {
      const items = Array.isArray(body.items) ? body.items.slice(0, 25) : [];
      if (!items.length) return json(res, 400, { ok: false, error: 'Faltan canales para probar' });

      async function probeOne(item) {
        const rawUrl = String((item && item.url) || '').trim();
        const outBase = {
          globalIdx: item && item.globalIdx,
          name: String((item && item.name) || ''),
          group: String((item && item.group) || ''),
          url: rawUrl
        };
        if (!/^https?:\/\//i.test(rawUrl)) {
          return { ...outBase, ok: false, status: 0, latencyMs: 0, reason: 'URL inválida' };
        }
        try {
          await assertSafeRemoteUrl(rawUrl);
        } catch (e) {
          return { ...outBase, ok: false, status: 0, latencyMs: 0, reason: 'URL bloqueada/privada' };
        }

        const started = Date.now();
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 7000);
        try {
          const r = await fetch(rawUrl, {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18',
              'Accept': '*/*'
            },
            signal: ctl.signal
          });
          const latencyMs = Date.now() - started;
          const ct = String(r.headers.get('content-type') || '').toLowerCase();
          if (!r.ok) {
            try { ctl.abort(); } catch (_) {}
            return { ...outBase, ok: false, status: r.status, latencyMs, reason: 'HTTP ' + r.status };
          }
          const isPlaylistOrText = /\.m3u8?(?:[?#]|$)/i.test(rawUrl) || ct.includes('mpegurl') || ct.includes('text/html') || ct.includes('text/plain');
          if (isPlaylistOrText) {
            let sample = '';
            try {
              const reader = r.body && r.body.getReader ? r.body.getReader() : null;
              if (reader) {
                const chunk = await reader.read();
                if (chunk && chunk.value) sample = Buffer.from(chunk.value).toString('utf8').slice(0, 4096);
                try { await reader.cancel(); } catch (_) {}
              } else {
                sample = (await r.text()).slice(0, 4096);
              }
            } catch (_) {}
            const lowerSample = sample.toLowerCase();
            if (ct.includes('text/html') || lowerSample.includes('<html') || lowerSample.includes('<!doctype')) {
              return { ...outBase, ok: false, status: r.status, latencyMs, reason: 'Devuelve HTML (caído/bloqueado)' };
            }
            if ((/\.m3u8?(?:[?#]|$)/i.test(rawUrl) || ct.includes('mpegurl')) && sample && !sample.includes('#EXTM3U')) {
              return { ...outBase, ok: false, status: r.status, latencyMs, reason: 'M3U8 sin #EXTM3U' };
            }
          } else {
            try { ctl.abort(); } catch (_) {}
          }
          return { ...outBase, ok: true, status: r.status, latencyMs, reason: 'OK' };
        } catch (err) {
          const latencyMs = Date.now() - started;
          const msg = (err && err.name === 'AbortError') ? 'Timeout (>7s)' : ((err && err.message) || 'Sin conexión');
          return { ...outBase, ok: false, status: 0, latencyMs, reason: msg.slice(0, 60) };
        } finally {
          clearTimeout(timer);
        }
      }

      const results = new Array(items.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(6, items.length) }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          results[idx] = await probeOne(items[idx]);
        }
      });
      await Promise.all(workers);
      return json(res, 200, { ok: true, results });
    }
    if (sub === 'playlist/save-channels' && req.method === 'POST') {
      if (!body.id || !Array.isArray(body.channels)) return json(res, 400, { ok: false, error: 'id+channels' });
      const prevPl = await cols.playlists.findOne({ _id: String(body.id) });
      if (prevPl && prevPl.url) m3uCache.delete(prevPl.url);
      const host = req.headers.host || 'ott.teamg.store';
      for (const ch of body.channels) {
        if (ch.logo) {
          if (ch.logo.startsWith('/api/ott/icon/')) ch.logo = 'https://' + host + ch.logo;
          if (ch.logo.includes('teamg-widget-endpoint.onrender.com/api/ott/icon/')) {
            ch.logo = ch.logo.replace('https://teamg-widget-endpoint.onrender.com', 'https://' + host);
          }
        }
        if (ch.seriesLogo) {
          if (ch.seriesLogo.startsWith('/api/ott/icon/')) ch.seriesLogo = 'https://' + host + ch.seriesLogo;
          if (ch.seriesLogo.includes('teamg-widget-endpoint.onrender.com/api/ott/icon/')) {
            ch.seriesLogo = ch.seriesLogo.replace('https://teamg-widget-endpoint.onrender.com', 'https://' + host);
          }
        }
        if (ch.seriesPoster) {
          if (ch.seriesPoster.startsWith('/api/ott/icon/')) ch.seriesPoster = 'https://' + host + ch.seriesPoster;
          if (ch.seriesPoster.includes('teamg-widget-endpoint.onrender.com/api/ott/icon/')) {
            ch.seriesPoster = ch.seriesPoster.replace('https://teamg-widget-endpoint.onrender.com', 'https://' + host);
          }
        }
      }
      // Preserve original addition dates on edits; stamp only genuinely new entries.
      let previousText = prevPl && prevPl.customM3u || '';
      if (prevPl && !prevPl.customM3u && prevPl.url) {
        try { previousText = await getCachedOrFetchText(prevPl.url); }
        catch (e) { return json(res, 502, { ok: false, error: 'No se pudo leer la lista anterior para conservar las fechas de incorporación' }); }
      }
      const previousChannels = parseM3uText(previousText).channels;
      const previousByUrl = new Map(previousChannels.map(c => [c.url, c]));
      const previousByName = new Map(previousChannels.map(c => [String(c.group) + '\n' + c.name, c]));
      const addedNow = store.nowIso();
      for (const ch of body.channels) {
        const old = previousByUrl.get(ch.url) || previousByName.get(String(ch.group) + '\n' + ch.name);
        ch.addedAt = old ? old.addedAt || '' : addedNow;
      }
      const m3uText = serializeChannelsToM3u(body.channels);
      const saveSummary = summarizePlaylistAdditions(body.channels, prevPl && prevPl.name);
      await cols.playlists.updateOne({ _id: String(body.id) }, { $set: {
        customM3u: m3uText, count: body.channels.length,
        recentAdditions: saveSummary.recentAdditions, seriesLatest: saveSummary.seriesLatest,
        updatedAt: store.nowIso()
      } });
      invalidatePlaylistsMetadataCache();
      invalidateCatalogHostIndex();
      if (!body._fromAutosync) {
        Promise.resolve().then(async () => {
          try {
            const autosync = require('./dropbox-autosync');
            await autosync.flushMatchedPendingSeries(cols, makeInternalAdminApiCall(cols, host));
          } catch (_) {}
        });
      }
      return json(res, 200, { ok: true, count: body.channels.length });
    }

    if (sub === 'upload-subtitle' && req.method === 'POST') {
      let text;
      try { text = require('./subtitle-utils').toVtt(body.text); }
      catch (e) { return json(res, 400, {ok:false,error:e.message}); }
      const id = 'subtitle_' + require('crypto').createHash('sha256').update(text).digest('hex');
      if (!await cols.icons.findOne({_id:id})) {
        try { await cols.icons.insertOne({_id:id,type:'subtitle',text,created:store.nowIso()}); }
        catch(e) { if (e.code !== 11000) throw e; }
      }
      const host = req.headers.host || 'ott.teamg.store';
      return json(res, 200, {ok:true,url:'https://' + host + '/api/ott/subtitle/' + id + '.vtt'});
    }

    if (sub === 'prepare-image' && req.method === 'POST') {
      let bytes;
      try { bytes = await require('./media-import').prepareImage(body); }
      catch(e) { return json(res, 400, {ok:false,error:e.message}); }
      const id = 'image_' + crypto.createHash('sha256').update(bytes).digest('hex');
      if (!await cols.icons.findOne({_id:id})) {
        try { await cols.icons.insertOne({_id:id,data:'data:image/jpeg;base64,' + bytes.toString('base64'),created:store.nowIso()}); }
        catch(e) { if(e.code!==11000) throw e; }
      }
      return json(res,200,{ok:true,url:'https://' + (req.headers.host || 'ott.teamg.store') + '/api/ott/icon/' + id});
    }

    if (sub === 'upload-image' && req.method === 'POST') {
      if (!body.data) return json(res, 400, { ok: false, error: 'Falta data' });
      let dataToSave = body.data;
      try {
        const bytes = await require('./media-import').prepareImage({ data: body.data, shape: body.shape || 'horizontal' });
        dataToSave = 'data:image/jpeg;base64,' + bytes.toString('base64');
      } catch (err) {}
      const iconId = store.uid();
      await cols.icons.insertOne({ _id: iconId, data: dataToSave, created: store.nowIso() });
      const hostHeader = (req && req.headers && req.headers['host']) ? req.headers['host'] : 'ott.teamg.store';
      const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      const fullUrl = proto + '://' + hostHeader + '/api/ott/icon/' + iconId;
      return json(res, 200, { ok: true, url: fullUrl, relUrl: fullUrl, id: iconId });
    }

    if (sub.indexOf('autosync/') === 0) {
      const autosync = require('./dropbox-autosync');
      const action = sub.slice('autosync/'.length);
      const internalCall = makeInternalAdminApiCall(cols, req.headers.host || 'ott.teamg.store');
      try {
        if (action === 'status' && req.method === 'GET') {
          return json(res, 200, await autosync.getAdminSummary(cols));
        }
        if (action === 'sync' && req.method === 'POST') {
          const syncRes = await autosync.syncOnce(cols, internalCall);
          const summary = await autosync.getAdminSummary(cols);
          return json(res, 200, { ...summary, syncResult: syncRes });
        }
        if (action === 'assign' && req.method === 'POST') {
          const assignRes = await autosync.assignPendingSeries({
            cols,
            apiCall: internalCall,
            pendingKey: String(body.pendingKey || ''),
            playlistId: String(body.playlistId || ''),
            groupName: String(body.groupName || ''),
            coverUrl: String(body.coverUrl || ''),
            posterUrl: String(body.posterUrl || ''),
            useTmdbCover: body.useTmdbCover !== false
          });
          const summary = await autosync.getAdminSummary(cols);
          return json(res, 200, { ...summary, assignResult: assignRes });
        }
        if (action === 'dismiss' && req.method === 'POST') {
          await autosync.dismissPendingSeries(cols, String(body.pendingKey || ''), Boolean(body.ignoreForever));
          return json(res, 200, await autosync.getAdminSummary(cols));
        }
        if (action === 'toggle' && req.method === 'POST') {
          const enabled = Boolean(body.enabled);
          const existingCfg = await cols.autosync.findOne({ _id: 'config' });
          if (existingCfg) await cols.autosync.updateOne({ _id: 'config' }, { $set: { enabled } });
          else await cols.autosync.insertOne({ _id: 'config', enabled });
          return json(res, 200, await autosync.getAdminSummary(cols));
        }
        if (action === 'reset-baseline' && req.method === 'POST') {
          await autosync.initBaselineCursor(cols);
          return json(res, 200, await autosync.getAdminSummary(cols));
        }
        if (action === 'dropbox-oauth-url' && req.method === 'GET') {
          const cfg = await autosync.getConfig(cols);
          return json(res, 200, { ok: true, url: autosync.getDropboxOAuthUrl(cfg) });
        }
        if (action === 'dropbox-oauth-code' && req.method === 'POST') {
          await autosync.exchangeDropboxAuthCode(cols, String(body.code || ''));
          return json(res, 200, await autosync.getAdminSummary(cols));
        }
        if (action === 'playlist-groups' && req.method === 'GET') {
          const groups = await autosync.getPlaylistGroups({
            apiCall: internalCall,
            playlistId: String(query.id || '')
          });
          return json(res, 200, { ok: true, groups });
        }
        if (action === 'update-destination' && req.method === 'POST') {
          const moveResult = await autosync.updateHistoryDestination({
            cols,
            apiCall: internalCall,
            kind: String(body.kind || ''),
            oldPlaylistId: String(body.oldPlaylistId || ''),
            oldGroup: String(body.oldGroup || ''),
            proxyUrl: String(body.proxyUrl || ''),
            newPlaylistId: String(body.newPlaylistId || ''),
            newGroup: String(body.newGroup || '')
          });
          const summary = await autosync.getAdminSummary(cols);
          return json(res, 200, { ...summary, moveResult });
        }
      } catch (errAuto) {
        return json(res, 400, { ok: false, error: (errAuto && errAuto.message) || 'Error en autosync' });
      }
    }

    return json(res, 404, { ok: false });
  }

  return json(res, 404, { ok: false });
}

function normalizeDropboxStreamUrl(url) {
  if (!url || !/^https?:\/\/(?:www\.|dl\.)?dropbox(?:usercontent)?\.com\//i.test(url)) return url;
  if (/\/cd\/\d+\//i.test(url)) return url;
  if (/^https?:\/\/dl\.dropbox(?:usercontent)?\.com\//i.test(url) && !/[?&]dl=[01](?:&|#|$)/i.test(url)) {
    return url;
  }
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('dl');
    parsed.searchParams.set('raw', '1');
    return parsed.href;
  } catch (e) {
    return url;
  }
}

function handleStream(req, res, query) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Origin, Content-Type, Accept, User-Agent',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  const targetUrl = normalizeDropboxStreamUrl(unwrapNestedStreamUrl(query.url || ''));
  if (!targetUrl || (targetUrl.indexOf('http://') !== 0 && targetUrl.indexOf('https://') !== 0) || isBlockedInternalUrl(targetUrl)) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('Invalid URL');
  }

  if (query.audioTrack != null && query.audioTrack !== '') {
    return require('./android-audio').streamAudioTrack(req, res, targetUrl, query);
  }

  const isHttps = targetUrl.indexOf('https://') === 0;
  const mod = isHttps ? require('https') : require('http');

  const headers = {
    'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0 (SmartTV; NetCast) AppleWebKit/534.34',
    'Accept': '*/*'
  };
  if (req.headers.range) {
    headers['range'] = req.headers.range;
  }

  const allowInsecure = query._insecureTls === '1';
  const clientReq = mod.request(targetUrl, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    lookup: safeDnsLookup,
    rejectUnauthorized: !allowInsecure,
    timeout: 30000
  }, (upRes) => {
    upRes.on('error', (err) => {
      console.error('[StreamProxy Upstream Error]:', err.message);
      try { res.destroy(); } catch (e) {}
    });
    if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location && (query._redirectDepth || 0) < 6) {
      try {
        upRes.resume();
        const { URL } = require('url');
        const redirectUrl = new URL(upRes.headers.location, targetUrl).href;
        if (isBlockedInternalUrl(redirectUrl)) {
          res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end('Invalid redirect URL');
        }
        return handleStream(req, res, {
          url: redirectUrl,
          manifestOnly: query.manifestOnly,
          httpSegments: query.httpSegments,
          _proxyTicket: query._proxyTicket,
          _clientKey: query._clientKey,
          _variantDepth: query._variantDepth,
          _redirectDepth: (query._redirectDepth || 0) + 1
        });
      } catch (e) {}
    }

    const contentType = (upRes.headers['content-type'] || '').toLowerCase();
    const isM3u8 = contentType.indexOf('mpegurl') !== -1 ||
                   targetUrl.indexOf('.m3u8') !== -1 ||
                   targetUrl.indexOf('/chunks.') !== -1 ||
                   targetUrl.indexOf('/playlist.') !== -1;

    if (isM3u8) {
      let m3uData = '';
      let m3uBytes = 0;
      let m3uAborted = false;
      upRes.on('data', (chunk) => {
        if (m3uAborted) return;
        m3uBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        if (m3uBytes > 8 * 1024 * 1024) {
          m3uAborted = true;
          try { upRes.destroy(); } catch (e) {}
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Manifest too large');
          }
          return;
        }
        m3uData += chunk;
      });
      upRes.on('end', () => {
        if (m3uAborted) return;
        if (m3uData.indexOf('#EXTM3U') === -1 && m3uData.length > 0 && m3uData.charCodeAt(0) === 0x47) {
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Access-Control-Allow-Origin': '*'
          });
          return res.end(Buffer.from(m3uData, 'binary'));
        }

        const { URL } = require('url');
        const lines = m3uData.split(/\r?\n/);
        const isNetcastHttpSegments = query.httpSegments === '1';
        const reqUa = (req && req.headers && req.headers['user-agent']) ? String(req.headers['user-agent']) : '';
        const isLegacyNetcastReq = isNetcastHttpSegments || (reqUa.indexOf('NetCast') !== -1 && reqUa.indexOf('Web0S') === -1 && reqUa.indexOf('webOS') === -1);

        if (isNetcastHttpSegments && !query._variantDepth && m3uData.indexOf('#EXT-X-STREAM-INF') !== -1) {
          let bestVariantUrl = '';
          let bestHeight = -1;
          let bestBandwidth = -1;
          for (let vi = 0; vi < lines.length; vi++) {
            const vLine = lines[vi].trim();
            if (vLine.indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
            const codecsMatch = vLine.match(/CODECS="([^"]+)"/i);
            if (codecsMatch && /(?:hvc1|hev1|av01|vp09)/i.test(codecsMatch[1])) continue;
            const resMatch = vLine.match(/RESOLUTION=(\d+)x(\d+)/i);
            const bwMatch = vLine.match(/(?:^|,)BANDWIDTH=(\d+)/i);
            const vw = resMatch ? parseInt(resMatch[1], 10) : 0;
            const vh = resMatch ? parseInt(resMatch[2], 10) : 0;
            const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
            if (vw > 1920 || vh > 1080) continue;
            let nextUri = '';
            for (let vj = vi + 1; vj < lines.length; vj++) {
              const cand = lines[vj].trim();
              if (!cand) continue;
              if (cand.charAt(0) === '#') break;
              nextUri = cand;
              vi = vj;
              break;
            }
            if (!nextUri) continue;
            try {
              const absVar = new URL(nextUri, targetUrl).href;
              if (vh > bestHeight || (vh === bestHeight && bw > bestBandwidth)) {
                bestHeight = vh;
                bestBandwidth = bw;
                bestVariantUrl = absVar;
              }
            } catch (eVar) {}
          }
          if (bestVariantUrl) {
            return handleStream(req, res, {
              url: bestVariantUrl,
              manifestOnly: query.manifestOnly,
              httpSegments: query.httpSegments,
              _proxyTicket: query._proxyTicket,
              _clientKey: query._clientKey,
              _variantDepth: 1
            });
          }
        }

        const childTicketSuffix = query._proxyTicket ? ('&pt=' + encodeURIComponent(query._proxyTicket)) : '';
        const outLines = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const l = line.trim();
          if (!l) {
            if (!isNetcastHttpSegments) outLines.push(line);
            continue;
          }
          if (isNetcastHttpSegments) {
            if (l.indexOf('#EXT-X-KEY:METHOD=NONE') === 0 ||
                l.indexOf('#EXT-X-MEDIA:TYPE=SUBTITLES') === 0 ||
                l.indexOf('#EXT-X-START:') === 0 ||
                l.indexOf('#EXT-X-INDEPENDENT-SEGMENTS') === 0 ||
                l.indexOf('#EXT-X-DATERANGE') === 0 ||
                l.indexOf('#EXT-X-CUE-') === 0 ||
                l.indexOf('#EXT-X-OATCLS-') === 0 ||
                l.indexOf('#EXT-X-ASSET') === 0) {
              continue;
            }
            if (l.indexOf('#EXTINF:') === 0) {
              outLines.push(l.replace(/^(#EXTINF:[^,]*),.*$/, '$1,'));
              continue;
            }
          }
          if (l.indexOf('#EXT-X-KEY:') === 0) {
            outLines.push(l.replace(/URI="(.*?)"/i, (match, uri) => {
              try {
                const absKey = new URL(uri, targetUrl).href;
                return 'URI="/api/ott/stream?url=' + encodeURIComponent(absKey) + childTicketSuffix + '"';
              } catch (e) { return match; }
            }));
            continue;
          }
          if (l.charAt(0) === '#') {
            outLines.push(line);
            continue;
          }
          try {
            let absChunk = new URL(l, targetUrl).href;
            try {
              const parsedChunk = new URL(absChunk);
              const redirParam = parsedChunk.searchParams.get('redirect_url');
              if (redirParam && /^https?:\/\//i.test(redirParam)) {
                absChunk = redirParam;
              }
            } catch (eRedir) {}
            const rawHost = (req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host))
              ? String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0].trim()
              : 'ott.teamg.store';
            const hostHeader = rawHost || 'ott.teamg.store';
            // Read only the playlist through our origin; video remains direct.
            if (query.manifestOnly === '1') {
              if (isNetcastHttpSegments) {
                const isChildM3u8 = /\.(?:m3u8)(?:[?#]|$)|\/playlist\/|\/chunks\./i.test(absChunk);
                if (isChildM3u8) {
                  outLines.push('http://' + hostHeader + '/api/ott/stream.m3u8?manifestOnly=1&httpSegments=1&url=' + encodeURIComponent(absChunk) + childTicketSuffix);
                } else {
                  outLines.push(absChunk.replace(/^https:\/\//i, 'http://'));
                }
              } else {
                outLines.push(absChunk);
              }
              continue;
            }
            const ext = (absChunk.indexOf('.m3u8') !== -1 || absChunk.indexOf('chunks') !== -1 || absChunk.indexOf('playlist') !== -1) ? '.m3u8' : '.ts';
            const proto = isLegacyNetcastReq
              ? 'http'
              : ((req && req.headers && req.headers['x-forwarded-proto']) ? req.headers['x-forwarded-proto'].split(',')[0].trim() : 'https');
            outLines.push(proto + '://' + hostHeader + '/api/ott/stream' + ext + '?url=' + encodeURIComponent(absChunk) + childTicketSuffix);
          } catch (e) {
            outLines.push(l);
          }
        }
        const rewritten = outLines.join('\n');

        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range, Origin, Content-Type, Accept, User-Agent',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(rewritten);
      });
    } else {
      const lowerUrl = targetUrl.toLowerCase();
      let outContentType = 'video/mp4';
      if (lowerUrl.indexOf('.mkv') !== -1 || contentType.indexOf('matroska') !== -1) {
        outContentType = 'video/x-matroska';
      } else if (lowerUrl.indexOf('.mp4') !== -1 || contentType.indexOf('mp4') !== -1) {
        outContentType = 'video/mp4';
      } else if (lowerUrl.indexOf('.webm') !== -1 || contentType.indexOf('webm') !== -1) {
        outContentType = 'video/webm';
      } else if (lowerUrl.indexOf('.avi') !== -1 || contentType.indexOf('avi') !== -1) {
        outContentType = 'video/x-msvideo';
      } else if (lowerUrl.indexOf('.mov') !== -1 || contentType.indexOf('quicktime') !== -1) {
        outContentType = 'video/quicktime';
      } else if (lowerUrl.indexOf('.ts') !== -1 || lowerUrl.indexOf('.m2ts') !== -1 || contentType.indexOf('mp2t') !== -1) {
        outContentType = 'video/mp2t';
      } else if (contentType && contentType.indexOf('octet-stream') === -1 && contentType.indexOf('text/') === -1) {
        outContentType = contentType;
      }

      const outHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Origin, Content-Type, Accept, User-Agent',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        'Content-Type': outContentType,
        'Accept-Ranges': 'bytes'
      };
      if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
      if (upRes.headers['content-range']) outHeaders['Content-Range'] = upRes.headers['content-range'];
      if (upRes.headers['accept-ranges']) {
        outHeaders['Accept-Ranges'] = upRes.headers['accept-ranges'];
      }

      if (req.method === 'HEAD') {
        if (outContentType === 'video/mp4' && (!contentType || contentType.indexOf('octet-stream') !== -1) &&
            !/\.(mp4|m4v)(?:[?#]|$)/i.test(targetUrl) && /\.ts(?:[?#]|$)/i.test(req.url || '')) {
          outHeaders['Content-Type'] = 'video/mp2t';
          if (!upRes.headers['accept-ranges']) delete outHeaders['Accept-Ranges'];
        }
        res.writeHead(upRes.statusCode || 200, outHeaders);
        upRes.resume();
        return res.end();
      }
      // Extensionless IPTV feeds may advertise octet-stream but carry MPEG-TS.
      // Inspect sync bytes before committing headers instead of labelling them MP4.
      if (outContentType === 'video/mp4' && (!contentType || contentType.indexOf('octet-stream') !== -1) &&
          !/\.(mp4|m4v)(?:[?#]|$)/i.test(targetUrl)) {
        let pending = [], pendingSize = 0, started = false;
        const start = () => {
          if (started) return;
          started = true;
          const bytes = Buffer.concat(pending, pendingSize);
          for (let offset = 0; offset < 188 && offset + 376 < bytes.length; offset++) {
            if (bytes[offset] === 0x47 && bytes[offset + 188] === 0x47 && bytes[offset + 376] === 0x47) {
              outHeaders['Content-Type'] = 'video/mp2t';
              if (!upRes.headers['accept-ranges']) delete outHeaders['Accept-Ranges'];
              break;
            }
          }
          res.writeHead(upRes.statusCode || 200, outHeaders);
          upRes.removeListener('data', inspect);
          if (!res.write(bytes)) {
            upRes.pause();
            res.once('drain', () => { upRes.pipe(res); });
          } else upRes.pipe(res);
          pending = [];
        };
        const inspect = chunk => {
          pending.push(chunk); pendingSize += chunk.length;
          if (pendingSize >= 564) start();
        };
        upRes.on('data', inspect);
        upRes.once('end', () => { if (!started) { start(); res.end(); } });
        return;
      }
      res.writeHead(upRes.statusCode || 200, outHeaders);
      upRes.pipe(res);
    }
  });

  clientReq.on('timeout', () => {
    clientReq.destroy(new Error('Conexión expiró (timeout)'));
  });

  clientReq.on('error', (err) => {
    if (isHttps && !allowInsecure && !res.headersSent && isRecoverableTlsCertError(err)) {
      return handleStream(req, res, Object.assign({}, query, { url: targetUrl, _insecureTls: '1' }));
    }
    console.error('[StreamProxy Error]:', err.message, targetUrl);
    if (!res.headersSent) {
      res.writeHead(err && err.code === 'EBLOCKED' ? 400 : 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(err && err.code === 'EBLOCKED' ? 'Invalid URL' : ('Error al conectar con el stream: ' + err.message));
    }
  });

  if (res && typeof res.on === 'function') {
    res.once('close', () => {
      try { clientReq.destroy(); } catch (e) {}
    });
  }
  clientReq.end();
}

async function handleStreamRequest(req, res, query = {}) {
  if (req.method === 'OPTIONS') {
    return handleStream(req, res, query);
  }
  const targetUrl = unwrapNestedStreamUrl(query.url || '');
  if (!targetUrl || (targetUrl.indexOf('http://') !== 0 && targetUrl.indexOf('https://') !== 0) || isBlockedInternalUrl(targetUrl)) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('Invalid URL');
  }
  const access = await authorizeMediaProxyRequest(req, query, targetUrl);
  if (!access.ok) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end('Forbidden');
  }
  const enrichedQuery = Object.assign({}, query, {
    _clientKey: access.clientKey || '',
    _proxyTicket: (query.pt && verifyProxyTicket(query.pt, ['stream', 'media'])) ? query.pt : signProxyTicket('stream', 43200)
  });
  return handleStream(req, res, enrichedQuery);
}

function makeInternalAdminApiCall(cols, host) {
  return async function internalApiCall(pathname, method = 'GET', body = {}, query = {}) {
    await ensureAdmin(cols);
    let token = ADMIN();
    if (!token) {
      const admUser = await cols.users.findOne({ role: 'admin' });
      if (!admUser) throw new Error('No existe usuario administrador para llamada interna.');
      token = admSign(admUser._id);
    }
    let status = 200, data = null;
    await handle(
      {
        method,
        headers: {
          'x-admin-key': token,
          host: host || 'ott.teamg.store'
        }
      },
      {
        writeHead(code) { status = code; },
        end(raw) {
          try { data = JSON.parse(raw); }
          catch (_) { data = raw; }
        }
      },
      pathname,
      query,
      body
    );
    if (status !== 200) {
      throw new Error(`Internal API ${pathname} HTTP ${status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
    }
    return data;
  };
}

async function runDropboxAutoSyncTick() {
  const cols = await store.init();
  const autosync = require('./dropbox-autosync');
  return await autosync.syncOnce(cols, makeInternalAdminApiCall(cols, process.env.OTT_PUBLIC_HOST || 'ott.teamg.store'));
}

module.exports = { handle, handleStream, handleStreamRequest, runDropboxAutoSyncTick, makeInternalAdminApiCall, signProxyTicket, verifyProxyTicket, authorizeMediaProxyRequest, authorizeImgProxyRequest, invalidateCatalogHostIndex, isAdminRequest, isBlockedInternalUrl, isBlockedIpAddress, unwrapNestedStreamUrl, safeDnsLookup, assertSafeRemoteUrl, normalizeColor, normalizeBadge, normalizeExpires, playlistExpired, summarizePlaylistAdditions, normalizeRecentAdditionItem, buildCatalogShowcase, buildAssignedPlaylists, isHalloween, isNavidad, isAutoAllPlansPlaylist, HALLOWEEN_ORANGE, NAVIDAD_RED };
