'use strict';
const crypto = require('crypto');
const https = require('https');

const VIDEO_EXT_RE = /\.(mkv|mp4|ts|m4v|avi|webm|mov)$/i;
const SUBTITLE_EXT_RE = /\.(srt|vtt)$/i;
const TEMP_FILE_RE = /(?:^\.|~$|\.(?:part|crdownload|tmp|partial|dropbox|ds_store)$)/i;

// Direct movie folder -> playlist ID
const MOVIE_FOLDER_TO_PLAYLIST = {
  'cine 2026': { playlistId: '9a13a2e0159629af', playlistName: 'Cine 2026', kind: 'cine2026', is4k: false, slugSuffix: '26' },
  'cine 4k': { playlistId: 'da180f29ef46250f', playlistName: 'Cine 4K UHD', kind: 'cine4k', is4k: true, slugSuffix: '4k' },
  'cine por genero': { playlistId: '78fc2c81be614db8', playlistName: 'Cine por Genero', kind: 'cinegenero', is4k: false, slugSuffix: '' },
  'cine por categoria': { playlistId: '78fc2c81be614db8', playlistName: 'Cine por Genero', kind: 'cinegenero', is4k: false, slugSuffix: '' }
};

// Series root folders -> candidate playlist IDs (for existing-series search) & default suggested playlist ID (if single-playlist root)
const SERIES_ROOT_ROUTING = {
  'series': {
    candidatePlaylists: [
      '5c9b213d5897c57c', // Netflix Series
      '43312c015d305b33', // Primevideo Series
      'a40cce1cf72e0189', // Disney Series
      '3deaaa09fc2d2dca', // HBO Max Series
      '4cb9116ecf29567e', // Apple, Paramount y otras Series
      'b87689f70498c659', // Series Latinas HD
      '437a0bee8e51ba38', // Series mas Aclamadas
      '505e26ef759b45ac'  // Series Retro HD
    ],
    suggestedPlaylistId: ''
  },
  'animes': {
    candidatePlaylists: ['c960d3c40ebc3bb1', '35b8d62df344f473'],
    suggestedPlaylistId: 'c960d3c40ebc3bb1'
  },
  'series asiaticas': {
    candidatePlaylists: ['133eb6eb02baf425'],
    suggestedPlaylistId: '133eb6eb02baf425'
  },
  'series animadas': {
    candidatePlaylists: ['8ec45060457e1171'],
    suggestedPlaylistId: '8ec45060457e1171'
  },
  'novelas': {
    candidatePlaylists: ['bd383b6632c66ff3'],
    suggestedPlaylistId: 'bd383b6632c66ff3'
  },
  'zona kids': {
    candidatePlaylists: ['4bf392d88912ef02', '8ec45060457e1171'],
    suggestedPlaylistId: '4bf392d88912ef02'
  },
  'coleccion ghibi 4k': {
    candidatePlaylists: ['da180f29ef46250f', 'c960d3c40ebc3bb1', '4bf392d88912ef02'],
    suggestedPlaylistId: 'da180f29ef46250f'
  },
  'series 4k': {
    candidatePlaylists: ['fbd0bd5dc1e4ea0f'],
    suggestedPlaylistId: 'fbd0bd5dc1e4ea0f',
    autoPublishPlaylistId: 'fbd0bd5dc1e4ea0f',
    is4k: true
  }
};

const NETWORK_TO_PLAYLIST_HINT = [
  { re: /\bnetflix\b/i, playlistId: '5c9b213d5897c57c', label: 'Netflix' },
  { re: /\b(?:amazon|prime\s*video)\b/i, playlistId: '43312c015d305b33', label: 'Prime Video' },
  { re: /\b(?:disney\+?|hulu|fx|marvel|lucasfilm|national\s*geographic)\b/i, playlistId: 'a40cce1cf72e0189', label: 'Disney+' },
  { re: /\b(?:hbo|max)\b/i, playlistId: '3deaaa09fc2d2dca', label: 'HBO / Max' },
  { re: /\b(?:apple\s*tv\+?|paramount\+?|showtime|peacock|cbs|starz|mgm\+?)\b/i, playlistId: '4cb9116ecf29567e', label: 'Apple / Paramount / Otros' }
];

let cachedAccessToken = { token: '', expiresAt: 0 };
let inProcessRunning = false;
const inProcessPendingKeys = new Set();

function historyItemKey(h) {
  if (!h) return '';
  return [h.kind || '', h.playlistId || '', h.group || '', h.title || '', h.episodeLabel || '', h.proxyUrl || ''].join('|');
}

function mergeRecentHistoryLists(primaryList, concurrentList) {
  const out = [];
  const seen = new Set();
  for (const list of [primaryList, concurrentList]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const k = historyItemKey(item);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  }
  out.sort((a, b) => String((b && b.at) || '').localeCompare(String((a && a.at) || '')));
  return out.slice(0, 150);
}

function stripAccents(str) {
  return String(str || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function normFolderName(str) {
  return stripAccents(str).toLowerCase().replace(/\s+/g, ' ').trim();
}

function strictSeriesKey(str) {
  return stripAccents(str)
    .toLowerCase()
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
    .replace(/\b(?:serie|series|temporada|season|hd|4k|uhd|latino|castellano|subtitulado|dual)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');
}

function looseSeriesKey(str) {
  const words = stripAccents(str)
    .toLowerCase()
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter(w => !['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'y', 'e', 'en', 'the', 'of', 'and', 'a'].includes(w))
    .map(w => (w.length > 4 && w.endsWith('s')) ? w.slice(0, -1) : w);
  return words.join('');
}

function cleanMovieFilename(filename) {
  const base = String(filename || '').replace(/\.[a-z0-9]{2,4}$/i, '');
  const yearMatch = base.match(/(?:^|[\s._(\[-])((?:19|20)\d{2})(?:[\s._)\]-]|$)/);
  const year = yearMatch ? yearMatch[1] : '';
  let title = base;
  if (yearMatch) {
    const idx = base.indexOf(yearMatch[1]);
    if (idx > 2) title = base.slice(0, idx);
  }
  title = title
    .replace(/\[.*?\]|\(.*?\)/g, ' ')
    .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|fhd|hd|web[-\s.]?dl|webrip|bluray|brrip|hdrip|dvdrip|remux|x264|x265|h264|h265|hevc|avc|aac|ac3|eac3|dts|atmos|truehd|10bit|hdr|hdr10|dv|dolby|dual|latino|lat|castellano|cast|subtitulado|sub|esp|eng|multi|proper|repack|by\s+\w+)\b/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s*-\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) {
    title = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return { title, year };
}

function parseEpisodeFromPath(filename, parentSubfolder) {
  const raw = String(filename || '');
  const base = raw.replace(/\.[a-z0-9]{2,4}$/i, '').trim();

  // Check if it is a trailer
  const hasEpMarker = /\b(?:S\d{1,2}\s*E\d{1,3}|T\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3}|Cap(?:[ií]tulo|\.)?\s*\d{1,3}|Episodio\s*\d{1,3}|Ep\.?\s*\d{1,3})\b/i.test(base);
  if (!hasEpMarker && /\btr[aá]iler\b/i.test(base)) {
    return { isTrailer: true, season: 0, episode: 0 };
  }

  let m = base.match(/(?:^|[^a-z0-9])(?:S|T)(\d{1,2})[\s._-]*E(?:P)?(\d{1,3})(?:[^a-z0-9]|$)/i);
  if (m) return { isTrailer: false, season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };

  m = base.match(/(?:^|[^a-z0-9])(\d{1,2})x(\d{1,3})(?:[^a-z0-9]|$)/i);
  if (m) return { isTrailer: false, season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };

  // Suffix-glued season/episode like "M40DKEHLSKES8287BCS1X1", "TRCKR...BLP1X1", "TRCKR...MG2X20"
  m = base.match(/[A-Z](\d{1,2})X(\d{1,3})$/i);
  if (m) {
    const sNum = parseInt(m[1], 10);
    const eNum = parseInt(m[2], 10);
    if (sNum >= 1 && sNum <= 50 && eNum >= 1 && eNum <= 999) {
      return { isTrailer: false, season: sNum, episode: eNum };
    }
  }

  let seasonFromFolder = 1;
  const stageCheck = `${parentSubfolder || ''} ${base}`;
  const stageMatch = stageCheck.match(/\b(?:(\d{1,2})(?:st|nd|rd|th)?\s*stage|stage\s*(\d{1,2}))\b/i);
  if (stageMatch) {
    seasonFromFolder = parseInt(stageMatch[1] || stageMatch[2], 10);
  } else if (/\bsecond\s*stage\b/i.test(stageCheck)) {
    seasonFromFolder = 2;
  } else if (/\bfirst\s*stage\b/i.test(stageCheck)) {
    seasonFromFolder = 1;
  }
  if (parentSubfolder) {
    const sm = String(parentSubfolder).match(/(?:temporada|season|temp|t|s)\s*(\d{1,2})/i);
    if (sm) seasonFromFolder = parseInt(sm[1], 10);
  }

  m = base.match(/\b(?:cap(?:[ií]tulo|\.)?|episodio|ep\.?)\s*(\d{1,4})\b/i);
  if (m) return { isTrailer: false, season: seasonFromFolder, episode: parseInt(m[1], 10) };

  m = base.match(/^(\d{1,3})(?:\s*[-._]\s*(.*))?$/);
  if (m) return { isTrailer: false, season: seasonFromFolder, episode: parseInt(m[1], 10) };

  m = base.match(/(?:^|[\s._-])E(\d{1,3})(?:[\s._-]|$)/i);
  if (m) return { isTrailer: false, season: seasonFromFolder, episode: parseInt(m[1], 10) };

  // Anime/fansub naming: "Gantz - 01 [BD-1080p]...", "Anime - 12 (1080p)"
  const noBrackets = base.replace(/\[.*?\]|\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim();
  m = noBrackets.match(/^.+?\s[-–]\s*(\d{1,4})(?:\s[-–].*|\s*$)/);
  if (m) return { isTrailer: false, season: seasonFromFolder, episode: parseInt(m[1], 10) };

  m = noBrackets.match(/^.+\s(\d{1,4})$/);
  if (m) {
    const num = parseInt(m[1], 10);
    if (num > 0 && (num < 1900 || num > 2099)) {
      return { isTrailer: false, season: seasonFromFolder, episode: num };
    }
  }

  return { isTrailer: false, season: seasonFromFolder, episode: null };
}

function buildCleanSlug(baseText, suffix, ext) {
  const cleanExt = (ext && /^\.[a-z0-9]{2,4}$/i.test(ext)) ? ext.toLowerCase() : '.mkv';
  let slug = stripAccents(baseText)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 24);
  if (!slug) slug = 'video' + Date.now().toString(36);
  const sfx = stripAccents(suffix || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return '/' + slug + sfx + cleanExt;
}

function normalizeDropboxDirectUrl(sharedUrl) {
  const u = new URL(String(sharedUrl).trim());
  u.hostname = 'dl.dropbox.com';
  u.searchParams.delete('dl');
  u.searchParams.delete('raw');
  u.searchParams.delete('st');
  return u.toString();
}

function mapMovieGenreToGroup(genreIds, title, playlistKind) {
  const ids = new Set(Array.isArray(genreIds) ? genreIds : []);
  const isSuper = /\b(?:avengers|vengadores|spider[-\s]?man|batman|superman|deadpool|wolverine|x[-\s]?men|iron\s*man|thor|captain\s*america|capitan\s*america|black\s*panther|guardians\s*of\s*the\s*galaxy|guardianes\s*de\s*la\s*galaxia|justice\s*league|liga\s*de\s*la\s*justicia|aquaman|flash|wonder\s*woman|shazam|venom|morbius|kraven|ant[-\s]?man|doctor\s*strange|eternals|shang[-\s]?chi|thunderbolts|fantastic\s*four|cuatro\s*fantasticos)\b/i.test(title || '');

  if (playlistKind === 'cine2026') {
    if (isSuper) return 'SUPERHEROES';
    if (ids.has(99)) return 'EVENTO - DOCUMENTAL';
    if (ids.has(16)) return 'ANIMACION';
    if (ids.has(27) || ids.has(53)) return 'TERROR | SUSPENSO';
    if (ids.has(878)) return 'CFICCIÓN';
    if (ids.has(10751)) return 'FAMILIAR';
    if (ids.has(35)) return 'COMEDIA';
    if (ids.has(28) || ids.has(12) || ids.has(10752)) return 'ACCION';
    if (ids.has(10749)) return 'ROMANCE';
    return 'DRAMA';
  }

  if (playlistKind === 'cine4k') {
    if (isSuper) return 'SuperHeroes';
    if (ids.has(99)) return 'Eventos';
    if (ids.has(16)) return 'ANIMACION';
    if (ids.has(27) || ids.has(53)) return 'Terror | Suspenso';
    if (ids.has(878)) return 'CIENCIA FICCION';
    if (ids.has(10751)) return 'FAMILIAR';
    if (ids.has(35)) return 'COMEDIA';
    if (ids.has(28) || ids.has(12) || ids.has(10752)) return 'ACCION';
    return 'DRAMA | ROMANCE';
  }

  // cinegenero
  if (isSuper) return 'SuperHeroes';
  if (ids.has(99)) return 'Documental | Eventos';
  if (ids.has(16)) return 'Animacion';
  if (ids.has(27) || ids.has(53)) return 'Terror | Suspenso';
  if (ids.has(878)) return 'Ciencia Ficcion';
  if (ids.has(10751)) return 'Familiar | Infantil';
  if (ids.has(35)) return 'Comedia';
  if (ids.has(28) || ids.has(12) || ids.has(10752)) return 'Accion | Aventura';
  return 'Drama | Romance';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getConfig(cols) {
  const doc = (cols && cols.autosync) ? await cols.autosync.findOne({ _id: 'config' }) : null;
  return {
    enabled: doc ? doc.enabled !== false : true,
    dropboxAppKey: (doc && doc.dropboxAppKey) || process.env.DROPBOX_APP_KEY || '',
    dropboxAppSecret: (doc && doc.dropboxAppSecret) || process.env.DROPBOX_APP_SECRET || '',
    dropboxRefreshToken: (doc && doc.dropboxRefreshToken) || process.env.DROPBOX_REFRESH_TOKEN || '',
    dropboxAccessToken: (doc && doc.dropboxAccessToken) || process.env.DROPBOX_ACCESS_TOKEN || '',
    dropboxRootNs: (doc && doc.dropboxRootNs) || process.env.DROPBOX_ROOT_NS || '13694401281',
    dropboxWatchPath: (doc && doc.dropboxWatchPath) || process.env.DROPBOX_WATCH_PATH || '/TeamG Store',
    cloudflareAccountId: (doc && doc.cloudflareAccountId) || process.env.CLOUDFLARE_ACCOUNT_ID || '43c54bc7436b1f3ffb61905e8c1f1f2c',
    cloudflareApiToken: (doc && doc.cloudflareApiToken) || process.env.CLOUDFLARE_API_TOKEN || '',
    cloudflareKvNamespaceId: (doc && doc.cloudflareKvNamespaceId) || process.env.CLOUDFLARE_KV_NS || '51d515e4366b460597feede2a5c99106',
    tmdbToken: (doc && doc.tmdbToken) || process.env.TMDB_TOKEN || '',
    proxyDomain: ((doc && doc.proxyDomain) || process.env.TEAMG_PROXY_DOMAIN || 'https://teamg.store').replace(/\/+$/, ''),
    iconHost: (doc && doc.iconHost) || process.env.OTT_PUBLIC_HOST || 'ott.teamg.store'
  };
}

async function getState(cols) {
  let st = await cols.autosync.findOne({ _id: 'state' });
  if (!st) {
    st = {
      _id: 'state',
      cursor: '',
      processedIds: {},
      seriesMappings: {},
      pendingSeries: {},
      ignoredFolders: {},
      recentHistory: [],
      lastSyncAt: '',
      lastError: '',
      lockUntil: 0
    };
    try { await cols.autosync.insertOne(st); } catch (e) { st = await cols.autosync.findOne({ _id: 'state' }) || st; }
  }
  st.processedIds = st.processedIds || {};
  st.processedTeamGPlayIds = st.processedTeamGPlayIds || {};
  st.seriesMappings = st.seriesMappings || {};
  st.pendingSeries = st.pendingSeries || {};
  st.ignoredFolders = st.ignoredFolders || {};
  st.recentHistory = Array.isArray(st.recentHistory) ? st.recentHistory : [];
  return st;
}

async function saveState(cols, st) {
  // Cap processedIds to 4000 most recent entries
  const keys = Object.keys(st.processedIds || {});
  if (keys.length > 4500) {
    const trimmed = {};
    keys.slice(keys.length - 4000).forEach(k => { trimmed[k] = st.processedIds[k]; });
    st.processedIds = trimmed;
  }
  const tgKeys = Object.keys(st.processedTeamGPlayIds || {});
  if (tgKeys.length > 4500) {
    const trimmedTg = {};
    tgKeys.slice(tgKeys.length - 4000).forEach(k => { trimmedTg[k] = st.processedTeamGPlayIds[k]; });
    st.processedTeamGPlayIds = trimmedTg;
  }
  if (Array.isArray(st.recentHistory) && st.recentHistory.length > 150) {
    st.recentHistory = st.recentHistory.slice(0, 150);
  }
  const copy = { ...st };
  delete copy._id;
  await cols.autosync.updateOne({ _id: 'state' }, { $set: copy });
}

function getDropboxOAuthUrl(cfg) {
  if (!cfg.dropboxAppKey) throw new Error('Falta dropboxAppKey en la configuración.');
  return 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({
    client_id: cfg.dropboxAppKey,
    response_type: 'code',
    token_access_type: 'offline'
  }).toString();
}

async function exchangeDropboxAuthCode(cols, code) {
  const cfg = await getConfig(cols);
  if (!cfg.dropboxAppKey || !cfg.dropboxAppSecret) {
    throw new Error('Faltan App Key o App Secret de Dropbox.');
  }
  const body = new URLSearchParams({
    code: String(code || '').trim(),
    grant_type: 'authorization_code',
    client_id: cfg.dropboxAppKey,
    client_secret: cfg.dropboxAppSecret
  }).toString();
  const res = await fetchWithTimeout('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.refresh_token) {
    throw new Error('Dropbox rechazó el código: ' + (json.error_description || json.error || ('HTTP ' + res.status)));
  }
  cachedAccessToken = {
    token: json.access_token || '',
    expiresAt: Date.now() + ((Number(json.expires_in) || 14000) - 300) * 1000
  };
  const existing = await cols.autosync.findOne({ _id: 'config' });
  const upd = {
    dropboxRefreshToken: json.refresh_token,
    dropboxAccessToken: json.access_token || '',
    dropboxPermanentAt: new Date().toISOString()
  };
  if (existing) {
    await cols.autosync.updateOne({ _id: 'config' }, { $set: upd });
  } else {
    await cols.autosync.insertOne({ _id: 'config', ...cfg, ...upd });
  }
  return { ok: true, permanent: true };
}

async function getDropboxAccessToken(cfg) {
  if (cfg.dropboxRefreshToken && cfg.dropboxAppKey && cfg.dropboxAppSecret) {
    if (cachedAccessToken.token && Date.now() < cachedAccessToken.expiresAt) {
      return cachedAccessToken.token;
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cfg.dropboxRefreshToken,
      client_id: cfg.dropboxAppKey,
      client_secret: cfg.dropboxAppSecret
    }).toString();
    const res = await fetchWithTimeout('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      throw new Error('No se pudo renovar token Dropbox: ' + (json.error_description || json.error || res.status));
    }
    cachedAccessToken = {
      token: json.access_token,
      expiresAt: Date.now() + ((Number(json.expires_in) || 14000) - 300) * 1000
    };
    return cachedAccessToken.token;
  }
  if (cfg.dropboxAccessToken) return cfg.dropboxAccessToken;
  throw new Error('Dropbox no tiene token configurado.');
}

async function dropboxApi(cfg, endpoint, payload) {
  const token = await getDropboxAccessToken(cfg);
  const headers = {
    'Authorization': 'Bearer ' + token,
    'Content-Type': 'application/json'
  };
  if (cfg.dropboxRootNs) {
    headers['Dropbox-API-Path-Root'] = JSON.stringify({ '.tag': 'root', 'root': String(cfg.dropboxRootNs) });
  }
  const res = await fetchWithTimeout('https://api.dropboxapi.com/2' + endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  }, 25000);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  return { ok: res.ok, status: res.status, data: json };
}

async function ensurePublicDropboxStreamUrl(cfg, fileIdOrPath) {
  const listRes = await dropboxApi(cfg, '/sharing/list_shared_links', { path: fileIdOrPath, direct_only: true });
  if (listRes.ok && Array.isArray(listRes.data.links)) {
    const pub = listRes.data.links.find(l => l && l.url && (!l.link_permissions || !l.link_permissions.effective_audience || l.link_permissions.effective_audience['.tag'] === 'public'));
    if (pub) return normalizeDropboxDirectUrl(pub.url);
  }
  const createRes = await dropboxApi(cfg, '/sharing/create_shared_link_with_settings', {
    path: fileIdOrPath,
    settings: { requested_visibility: 'public', audience: 'public', access: 'viewer' }
  });
  if (createRes.ok && createRes.data && createRes.data.url) {
    return normalizeDropboxDirectUrl(createRes.data.url);
  }
  if (createRes.status === 409) {
    const retry = await dropboxApi(cfg, '/sharing/list_shared_links', { path: fileIdOrPath, direct_only: true });
    if (retry.ok && Array.isArray(retry.data.links) && retry.data.links[0] && retry.data.links[0].url) {
      return normalizeDropboxDirectUrl(retry.data.links[0].url);
    }
  }
  throw new Error('No se pudo obtener link público de Dropbox: ' + JSON.stringify(createRes.data));
}

async function registerCloudflareProxySlug(cfg, preferredSlugPath, directDropboxUrl) {
  if (!cfg.cloudflareApiToken || !cfg.cloudflareAccountId || !cfg.cloudflareKvNamespaceId) {
    throw new Error('Falta configuración de Cloudflare KV.');
  }
  const baseApi = 'https://api.cloudflare.com/client/v4/accounts/' + cfg.cloudflareAccountId +
    '/storage/kv/namespaces/' + cfg.cloudflareKvNamespaceId + '/values/';

  let candidate = preferredSlugPath;
  const checkRes = await fetchWithTimeout(baseApi + encodeURIComponent(candidate), {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + cfg.cloudflareApiToken }
  });
  if (checkRes.status === 200) {
    const existingTarget = (await checkRes.text()).trim();
    if (existingTarget && existingTarget !== directDropboxUrl) {
      const extMatch = candidate.match(/(\.[a-z0-9]{2,4})$/i);
      const ext = extMatch ? extMatch[1] : '.mkv';
      const stem = extMatch ? candidate.slice(0, -ext.length) : candidate;
      const hash4 = crypto.createHash('sha1').update(directDropboxUrl).digest('hex').slice(0, 4);
      candidate = stem + hash4 + ext;
    }
  }

  const putRes = await fetchWithTimeout(baseApi + encodeURIComponent(candidate), {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + cfg.cloudflareApiToken,
      'Content-Type': 'text/plain'
    },
    body: directDropboxUrl
  });
  if (!putRes.ok) {
    const errTxt = await putRes.text().catch(() => '');
    throw new Error('Error guardando ruta en Cloudflare KV (' + putRes.status + '): ' + errTxt);
  }
  return cfg.proxyDomain + candidate;
}

async function tmdbGet(cfg, apiPath, params = {}) {
  if (!cfg.tmdbToken) return null;
  const qs = new URLSearchParams(params).toString();
  const url = 'https://api.themoviedb.org/3' + apiPath + (qs ? ('?' + qs) : '');
  const res = await fetchWithTimeout(url, {
    headers: {
      'Authorization': 'Bearer ' + cfg.tmdbToken,
      'Accept': 'application/json'
    }
  }, 15000);
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

function isLatinTitle(str) {
  const s = String(str || '').trim();
  if (!s) return false;
  return /[a-zA-Z]/.test(s) && !/[\u0900-\u097F\u0600-\u06FF\u0400-\u04FF\u0590-\u05FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(s);
}

function pickBestMovieCandidate(results, queryTitle, preferRecentYear) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const qNorm = strictSeriesKey(queryTitle);
  let best = results[0];
  let bestScore = -1e9;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    let score = Math.max(0, 15 - i);
    if (r.backdrop_path || r.poster_path) score += 20;
    const tNorm = strictSeriesKey(r.title || '');
    const oNorm = strictSeriesKey(r.original_title || '');
    if (qNorm && (tNorm === qNorm || oNorm === qNorm)) score += 100;
    if (preferRecentYear) {
      const yr = parseInt(String(r.release_date || '').slice(0, 4), 10) || 0;
      if (yr >= 2025) score += 45;
      else if (yr === 2024) score += 15;
    }
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

async function resolveMovieTmdb(cfg, rawFilename, opts = {}) {
  const cleaned = cleanMovieFilename(rawFilename);
  let found = null;
  const years = cleaned.year ? [cleaned.year, ''] : [''];
  for (const yr of years) {
    for (const lang of ['es-MX', 'es-ES', 'en-US']) {
      const params = { query: cleaned.title, language: lang, include_adult: 'false' };
      if (yr) params.primary_release_year = yr;
      const data = await tmdbGet(cfg, '/search/movie', params);
      if (data && Array.isArray(data.results) && data.results.length > 0) {
        found = pickBestMovieCandidate(data.results, cleaned.title, Boolean(opts.preferRecentYear && !yr));
        break;
      }
    }
    if (found) break;
  }
  if (!found) {
    return {
      title: cleaned.title,
      year: cleaned.year,
      genreIds: [],
      backdropUrl: '',
      logoUrl: '',
      posterUrl: ''
    };
  }

  const [detailsMx, images] = await Promise.all([
    tmdbGet(cfg, '/movie/' + found.id, { language: 'es-MX' }),
    tmdbGet(cfg, '/movie/' + found.id + '/images', {})
  ]);

  let displayTitle = (detailsMx && detailsMx.title) || found.title || cleaned.title;
  if (!isLatinTitle(displayTitle) && isLatinTitle(cleaned.title)) {
    const detailsEs = await tmdbGet(cfg, '/movie/' + found.id, { language: 'es-ES' });
    if (detailsEs && isLatinTitle(detailsEs.title)) {
      displayTitle = detailsEs.title;
    } else {
      displayTitle = cleaned.title;
    }
  }
  const genreIds = (detailsMx && Array.isArray(detailsMx.genres))
    ? detailsMx.genres.map(g => g.id)
    : (found.genre_ids || []);

  const backdrops = (images && Array.isArray(images.backdrops)) ? images.backdrops : [];
  const logos = (images && Array.isArray(images.logos)) ? images.logos : [];
  const posters = (images && Array.isArray(images.posters)) ? images.posters : [];

  const esLogo = logos.find(l => l.iso_639_1 === 'es' && /\.png$/i.test(l.file_path || ''));
  const enLogo = logos.find(l => l.iso_639_1 === 'en' && /\.png$/i.test(l.file_path || ''));
  const chosenLogo = esLogo || enLogo || null;

  const cleanBackdrop = backdrops.find(b => !b.iso_639_1);
  const esBackdrop = backdrops.find(b => b.iso_639_1 === 'es');
  const chosenBackdrop = chosenLogo
    ? (cleanBackdrop || esBackdrop || backdrops[0])
    : (esBackdrop || cleanBackdrop || backdrops[0]);

  const backdropPath = (chosenBackdrop && chosenBackdrop.file_path) || found.backdrop_path || '';
  const posterPath = (detailsMx && detailsMx.poster_path) || found.poster_path || (posters[0] && posters[0].file_path) || '';

  return {
    tmdbId: found.id,
    title: displayTitle,
    year: ((detailsMx && detailsMx.release_date) || found.release_date || cleaned.year || '').slice(0, 4),
    genreIds,
    backdropUrl: backdropPath ? ('https://image.tmdb.org/t/p/w780' + backdropPath) : '',
    logoUrl: (chosenLogo && !esBackdrop) || (chosenLogo && chosenBackdrop === cleanBackdrop)
      ? ('https://image.tmdb.org/t/p/w500' + chosenLogo.file_path)
      : '',
    posterUrl: posterPath ? ('https://image.tmdb.org/t/p/w500' + posterPath) : ''
  };
}

async function resolveSeriesTmdb(cfg, seriesTitleQuery) {
  const cleaned = cleanMovieFilename(seriesTitleQuery);
  const queries = [cleaned.title];
  const strippedStage = cleaned.title
    .replace(/\b(?:1st|2nd|3rd|\d+(?:st|nd|rd|th))?\s*stage\b/gi, ' ')
    .replace(/\b(?:parte|part|arc|arco|temporada|season)\s*\d*\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (strippedStage && strippedStage.toLowerCase() !== cleaned.title.toLowerCase()) {
    queries.push(strippedStage);
  }
  let found = null;
  for (const q of queries) {
    if (!q) continue;
    for (const lang of ['es-MX', 'es-ES', 'en-US']) {
      const data = await tmdbGet(cfg, '/search/tv', { query: q, language: lang, include_adult: 'false' });
      if (data && Array.isArray(data.results) && data.results.length > 0) {
        found = data.results[0];
        break;
      }
    }
    if (found) break;
  }
  if (!found) return null;
  const [detailsMx, images] = await Promise.all([
    tmdbGet(cfg, '/tv/' + found.id, { language: 'es-MX' }),
    tmdbGet(cfg, '/tv/' + found.id + '/images', {})
  ]);
  const networks = (detailsMx && Array.isArray(detailsMx.networks)) ? detailsMx.networks.map(n => n.name).filter(Boolean) : [];
  let hintPlaylistId = '';
  let networkLabel = networks.join(', ');
  for (const net of networks) {
    const match = NETWORK_TO_PLAYLIST_HINT.find(h => h.re.test(net));
    if (match) {
      hintPlaylistId = match.playlistId;
      break;
    }
  }
  const backdrops = (images && Array.isArray(images.backdrops)) ? images.backdrops : [];
  const logos = (images && Array.isArray(images.logos)) ? images.logos : [];
  const esLogo = logos.find(l => l.iso_639_1 === 'es' && /\.png$/i.test(l.file_path || ''));
  const enLogo = logos.find(l => l.iso_639_1 === 'en' && /\.png$/i.test(l.file_path || ''));
  const chosenLogo = esLogo || enLogo || null;
  const cleanBd = backdrops.find(b => !b.iso_639_1);
  const esBd = backdrops.find(b => b.iso_639_1 === 'es');
  const chosenBd = chosenLogo ? (cleanBd || esBd || backdrops[0]) : (esBd || cleanBd || backdrops[0]);
  const bdPath = (chosenBd && chosenBd.file_path) || found.backdrop_path || '';
  const posterPath = (detailsMx && detailsMx.poster_path) || found.poster_path || '';

  return {
    tmdbId: found.id,
    title: (detailsMx && detailsMx.name) || found.name || cleaned.title,
    networkLabel,
    hintPlaylistId,
    backdropUrl: bdPath ? ('https://image.tmdb.org/t/p/w780' + bdPath) : '',
    logoUrl: (chosenLogo && chosenBd === cleanBd) ? ('https://image.tmdb.org/t/p/w500' + chosenLogo.file_path) : '',
    posterUrl: posterPath ? ('https://image.tmdb.org/t/p/w500' + posterPath) : ''
  };
}

async function translateEnglishToSpanish(text) {
  const src = String(text || '').trim();
  if (!src) return '';
  try {
    const u = 'https://translate.googleapis.com/translate_a/single?' + new URLSearchParams({
      client: 'gtx',
      sl: 'en',
      tl: 'es',
      dt: 't',
      q: src
    }).toString();
    const res = await fetchWithTimeout(u, { headers: { 'User-Agent': 'TeamG-AutoSync/1.0' } }, 6000);
    if (!res.ok) return src;
    const data = await res.json().catch(() => null);
    if (Array.isArray(data && data[0])) {
      const translated = data[0].map(part => (part && part[0]) || '').join('').trim();
      if (translated) return translated;
    }
  } catch (_) {}
  return src;
}

function extractEpisodeTitleFromFilename(filename) {
  const base = String(filename || '').replace(/\.[a-z0-9]{2,4}$/i, '').trim();
  const m = base.match(/(?:S\d{1,2}[\s._-]*E\d{1,3}|T\d{1,2}[\s._-]*E\d{1,3}|\d{1,2}x\d{1,3})[\s._-]+(.+)$/i);
  if (!m || !m[1]) return '';
  let title = m[1]
    .replace(/[\s._-]+E\d{1,3}$/i, '')
    .replace(/\[.*?\]|\(.*?\)/g, ' ')
    .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|fhd|hd|web[-\s.]?dl|webrip|bluray|brrip|x264|x265|h264|h265|hevc|dual|latino|lat|castellano|cast|subtitulado|sub)\b/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title || /^\d+$/.test(title)) return '';
  return title;
}

async function getTmdbEpisodeSpanishName(cfg, tmdbId, season, episode) {
  if (!cfg.tmdbToken || !tmdbId || !season || !episode) return '';
  const genericRe = /^(?:episodio|episode|cap[ií]tulo|ep\.?)\s*\d+$/i;
  for (const lang of ['es-MX', 'es-ES', 'en-US']) {
    const ep = await tmdbGet(cfg, `/tv/${tmdbId}/season/${season}/episode/${episode}`, { language: lang });
    const name = ep && ep.name ? String(ep.name).trim() : '';
    if (name && !genericRe.test(name) && isLatinTitle(name)) {
      return lang === 'en-US' ? await translateEnglishToSpanish(name) : name;
    }
  }
  return '';
}

function escapeXml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function fetchImageBytes(url) {
  if (!url) return null;
  try {
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'TeamG-AutoSync/1.0' } }, 15000);
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  } catch (e) {
    return null;
  }
}

async function renderHorizontalCardBuffer(meta, is4k = false) {
  const sharp = require('sharp');
  sharp.cache(false);
  const w = 400, h = 225;

  let baseBytes = await fetchImageBytes(meta.backdropUrl || meta.posterUrl);
  let baseImg;
  if (baseBytes) {
    baseImg = sharp(baseBytes, { limitInputPixels: 35000000 }).resize(w, h, { fit: 'cover', position: 'attention' });
  } else {
    baseImg = sharp({ create: { width: w, height: h, channels: 4, background: { r: 22, g: 14, b: 24, alpha: 1 } } });
  }

  const composites = [];

  const gradSvg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="g" x1="0" y1="0.45" x2="0" y2="1">
        <stop offset="0%" stop-color="#08060c" stop-opacity="0"/>
        <stop offset="60%" stop-color="#08060c" stop-opacity="0.58"/>
        <stop offset="100%" stop-color="#08060c" stop-opacity="0.90"/>
      </linearGradient>
    </defs>
    <rect x="0" y="0" width="${w}" height="${h}" fill="url(#g)"/>
  </svg>`;
  composites.push({ input: Buffer.from(gradSvg), top: 0, left: 0 });

  if (is4k) {
    const badgeSvg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <rect x="${w - 64}" y="8" width="56" height="20" rx="4" fill="#0a0a0f" fill-opacity="0.9" stroke="#e6b92d" stroke-width="1.2"/>
      <text x="${w - 36}" y="22" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="bold" fill="#ffd700">4K UHD</text>
    </svg>`;
    composites.push({ input: Buffer.from(badgeSvg), top: 0, left: 0 });
  }

  let usedLogo = false;
  if (meta.logoUrl) {
    const logoBytes = await fetchImageBytes(meta.logoUrl);
    if (logoBytes) {
      try {
        const resizedLogo = await sharp(logoBytes)
          .resize(272, 86, { fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer({ resolveWithObject: true });
        const lw = resizedLogo.info.width;
        const lh = resizedLogo.info.height;
        composites.push({
          input: resizedLogo.data,
          left: Math.max(12, Math.round((w - lw) / 2)),
          top: Math.max(10, h - lh - 14)
        });
        usedLogo = true;
      } catch (e) {}
    }
  }

  if (!usedLogo && meta.title) {
    let label = String(meta.title).trim();
    if (label.length > 34) label = label.slice(0, 32) + '…';
    const textSvg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <text x="17" y="${h - 17}" font-family="Segoe UI, Arial, Helvetica, sans-serif" font-size="20" font-weight="bold" fill="#000000" fill-opacity="0.85">${escapeXml(label)}</text>
      <text x="16" y="${h - 18}" font-family="Segoe UI, Arial, Helvetica, sans-serif" font-size="20" font-weight="bold" fill="#ffffff">${escapeXml(label)}</text>
    </svg>`;
    composites.push({ input: Buffer.from(textSvg), top: 0, left: 0 });
  }

  return await baseImg
    .composite(composites)
    .jpeg({ quality: 84, progressive: false })
    .toBuffer();
}

async function renderVerticalPosterBuffer(posterUrl) {
  const bytes = await fetchImageBytes(posterUrl);
  if (!bytes) return null;
  const sharp = require('sharp');
  sharp.cache(false);
  return await sharp(bytes, { limitInputPixels: 35000000 })
    .resize(300, 450, { fit: 'cover' })
    .jpeg({ quality: 84, progressive: false })
    .toBuffer();
}

async function storeIconBuffer(cols, cfg, jpegBytes) {
  const id = 'image_' + crypto.createHash('sha256').update(jpegBytes).digest('hex');
  if (!(await cols.icons.findOne({ _id: id }))) {
    try {
      await cols.icons.insertOne({
        _id: id,
        data: 'data:image/jpeg;base64,' + jpegBytes.toString('base64'),
        created: new Date().toISOString()
      });
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }
  return 'https://' + cfg.iconHost + '/api/ott/icon/' + id;
}

function getSubtitleLookupStem(filePath, isSubtitleFile = false) {
  const norm = String(filePath || '').trim().toLowerCase();
  if (!norm) return '';
  if (isSubtitleFile) {
    return norm
      .replace(/\.(?:es|spa|lat|esp|cast|en|eng)\.(srt|vtt)$/i, '')
      .replace(/\.(srt|vtt)$/i, '');
  }
  return norm.replace(/\.[a-z0-9]{2,4}$/i, '');
}

async function downloadDropboxTextFile(cfg, filePath, maxBytes = 2 * 1024 * 1024) {
  const token = await getDropboxAccessToken(cfg);
  const apiArg = JSON.stringify({ path: filePath }).replace(/[\u007f-\uffff]/g, c => '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4));
  const headers = {
    'Authorization': 'Bearer ' + token,
    'Dropbox-API-Arg': apiArg
  };
  if (cfg.dropboxRootNs) {
    headers['Dropbox-API-Path-Root'] = JSON.stringify({ '.tag': 'root', 'root': String(cfg.dropboxRootNs) });
  }
  let res = await fetchWithTimeout('https://content.dropboxapi.com/2/files/download', {
    method: 'POST',
    headers
  }, 25000);
  if (!res.ok) {
    // Fallback via sharing link when app does not have files.content.read scope
    const directUrl = await ensurePublicDropboxStreamUrl(cfg, filePath);
    res = await fetchWithTimeout(directUrl, { method: 'GET' }, 25000);
    if (!res.ok) {
      throw new Error('Error descargando subtítulo de Dropbox (' + res.status + ')');
    }
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error('Subtítulo demasiado grande (> 2 MB)');
  }
  return buf.toString('utf8');
}

async function storeSubtitleFromDropbox(cols, cfg, subPath) {
  const rawText = await downloadDropboxTextFile(cfg, subPath);
  const vttText = require('./subtitle-utils').toVtt(rawText);
  const id = 'subtitle_' + crypto.createHash('sha256').update(vttText).digest('hex');
  const existing = await cols.icons.findOne({ _id: id });
  if (!existing) {
    try {
      await cols.icons.insertOne({
        _id: id,
        type: 'subtitle',
        text: vttText,
        created: new Date().toISOString()
      });
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }
  return 'https://' + (cfg.iconHost || 'ott.teamg.store') + '/api/ott/subtitle/' + id + '.vtt';
}

async function resolveCompanionSubtitleUrl(cols, cfg, videoPath, changedSubtitlesByKey, folderListingCache) {
  if (!videoPath) return '';
  const stem = getSubtitleLookupStem(videoPath, false);
  if (!stem) return '';

  let subEntry = changedSubtitlesByKey && changedSubtitlesByKey.get(stem);
  if (!subEntry && folderListingCache) {
    const lastSlash = videoPath.lastIndexOf('/');
    const parentDir = lastSlash > 0 ? videoPath.slice(0, lastSlash) : '';
    const parentKey = parentDir.toLowerCase();
    if (parentDir && !folderListingCache.has(parentKey)) {
      const subMap = new Map();
      try {
        const listRes = await dropboxApi(cfg, '/files/list_folder', { path: parentDir });
        if (listRes.ok && Array.isArray(listRes.data.entries)) {
          for (const ent of listRes.data.entries) {
            if (ent && ent['.tag'] === 'file' && SUBTITLE_EXT_RE.test(ent.name || '') && !TEMP_FILE_RE.test(ent.name || '')) {
              const sKey = getSubtitleLookupStem(ent.path_display || ent.path_lower, true);
              if (sKey && !subMap.has(sKey)) subMap.set(sKey, ent);
            }
          }
        }
      } catch (_) {}
      folderListingCache.set(parentKey, subMap);
    }
    const cachedMap = folderListingCache.get(parentKey);
    if (cachedMap) subEntry = cachedMap.get(stem);
  }

  if (!subEntry) return '';
  try {
    return await storeSubtitleFromDropbox(cols, cfg, subEntry.id || subEntry.path_display || subEntry.path_lower);
  } catch (e) {
    console.warn('[Subtitle Sync] Warning:', e && e.message);
    return '';
  }
}

function classifySubtitleEntry(entry, watchPath) {
  if (!entry || entry['.tag'] !== 'file') return null;
  const name = entry.name || '';
  if (TEMP_FILE_RE.test(name) || !SUBTITLE_EXT_RE.test(name)) return null;
  if (typeof entry.size === 'number' && entry.size > 2 * 1024 * 1024) return null;
  const fakeVideoEntry = { ...entry, size: 1024 * 1024, name: name.replace(SUBTITLE_EXT_RE, '.mkv') };
  const cls = classifyDropboxEntry(fakeVideoEntry, watchPath);
  if (!cls) return null;
  return { ...cls, filename: name };
}

async function attachLateSubtitleToExistingChannel({ cols, cfg, apiCall, subEntry, watchPath, freshState, subtitleUrl }) {
  const cls = classifySubtitleEntry(subEntry, watchPath);
  if (!cls || !subtitleUrl) return { updated: false };

  if (cls.kind === 'series') {
    const match = await findExistingSeriesAcrossPlaylists(
      apiCall,
      cls.route.candidatePlaylists,
      cls.seriesFolder,
      freshState.seriesMappings
    );
    if (!match) return { updated: false };
    const epParsed = parseEpisodeFromPath(cls.filename, cls.seasonSubfolder);
    const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: match.playlistId });
    const channels = Array.isArray(chData.channels) ? [...chData.channels] : [];
    let changed = false;
    for (const c of channels) {
      if (c.group !== match.groupName) continue;
      const [s, e] = extractEpisodeSortTuple(c.name);
      const isMatch = epParsed.isTrailer ? s === 0 : (s === (epParsed.season || 1) && e === (epParsed.episode || 1));
      if (isMatch) {
        if (c.subs !== subtitleUrl) {
          c.subs = subtitleUrl;
          changed = true;
        }
        break;
      }
    }
    if (changed) {
      await apiCall('/api/ott/admin/playlist/save-channels', 'POST', { id: match.playlistId, channels, _fromAutosync: true });
      return { updated: true, title: match.groupName, playlistId: match.playlistId };
    }
    return { updated: false };
  }

  if (cls.kind === 'movie') {
    const movieTitle = cleanMovieFilename(cls.filename).title;
    const targetKey = strictSeriesKey(movieTitle);
    if (!targetKey) return { updated: false };
    const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: cls.route.playlistId });
    const channels = Array.isArray(chData.channels) ? [...chData.channels] : [];
    let changed = false;
    for (const c of channels) {
      if (strictSeriesKey(c.name) === targetKey) {
        if (c.subs !== subtitleUrl) {
          c.subs = subtitleUrl;
          changed = true;
        }
        break;
      }
    }
    if (changed) {
      await apiCall('/api/ott/admin/playlist/save-channels', 'POST', { id: cls.route.playlistId, channels, _fromAutosync: true });
      return { updated: true, title: movieTitle, playlistId: cls.route.playlistId };
    }
  }
  return { updated: false };
}

function classifyDropboxEntry(entry, watchPath) {
  if (!entry || entry['.tag'] !== 'file') return null;
  const name = entry.name || '';
  if (TEMP_FILE_RE.test(name) || !VIDEO_EXT_RE.test(name)) return null;
  if (typeof entry.size === 'number' && entry.size < 256 * 1024) return null; // ignore tiny placeholder files < 256KB

  const fullPath = String(entry.path_display || entry.path_lower || '');
  const rootNorm = normFolderName(watchPath || '/TeamG Store').replace(/^\/+|\/+$/g, '');
  const parts = fullPath.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  let startIdx = 0;
  if (normFolderName(parts[0]) === rootNorm) startIdx = 1;
  const relParts = parts.slice(startIdx);
  if (relParts.length < 2) return null;

  const topFolderRaw = relParts[0];
  const topKey = normFolderName(topFolderRaw);

  if (MOVIE_FOLDER_TO_PLAYLIST[topKey]) {
    return {
      kind: 'movie',
      route: MOVIE_FOLDER_TO_PLAYLIST[topKey],
      topFolder: topFolderRaw,
      subfolder: relParts.length > 2 ? relParts.slice(1, -1).join('/') : '',
      filename: relParts[relParts.length - 1]
    };
  }

  if (SERIES_ROOT_ROUTING[topKey]) {
    if (relParts.length < 3) {
      // Video placed directly inside /SERIES/ without a series subfolder: infer series name from filename before SxxExx
      const fn = relParts[relParts.length - 1];
      const m = fn.match(/^(.*?)[.\s_-]+(?:S\d{1,2}E\d{1,3}|T\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3})/i);
      const inferredFolder = m && m[1] ? m[1].replace(/[._]+/g, ' ').trim() : cleanMovieFilename(fn).title;
      return {
        kind: 'series',
        route: SERIES_ROOT_ROUTING[topKey],
        topFolder: topFolderRaw,
        seriesFolder: inferredFolder || 'Serie sin carpeta',
        seriesFolderPath: '/' + parts.slice(0, startIdx + 1).join('/') + '/' + (inferredFolder || 'Serie'),
        seasonSubfolder: '',
        filename: fn
      };
    }
    const seriesFolder = relParts[1];
    const seasonSubfolder = relParts.length > 3 ? relParts.slice(2, -1).join('/') : '';
    const seriesFolderPath = '/' + parts.slice(0, startIdx + 2).join('/');
    return {
      kind: 'series',
      route: SERIES_ROOT_ROUTING[topKey],
      topFolder: topFolderRaw,
      seriesFolder,
      seriesFolderPath,
      seasonSubfolder,
      filename: relParts[relParts.length - 1]
    };
  }

  return null;
}

function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const la = a.length, lb = b.length;
  const maxLen = Math.max(la, lb);
  if (maxLen === 0) return 1;
  const prev = new Array(lb + 1);
  const curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return 1 - (prev[lb] / maxLen);
}

async function findExistingSeriesAcrossPlaylists(apiCall, candidatePlaylistIds, seriesFolderName, savedMappings) {
  const sKey = strictSeriesKey(seriesFolderName);
  const lKey = looseSeriesKey(seriesFolderName);

  if (savedMappings && savedMappings[sKey]) {
    const mapped = savedMappings[sKey];
    try {
      const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: mapped.playlistId });
      if (chData && Array.isArray(chData.groups)) {
        const exactGrp = chData.groups.find(g => g === mapped.groupName) ||
          chData.groups.find(g => strictSeriesKey(g) === strictSeriesKey(mapped.groupName));
        if (exactGrp) {
          return { playlistId: mapped.playlistId, groupName: exactGrp, playlistChannels: chData.channels };
        }
      }
    } catch (e) {}
  }

  let looseMatch = null;
  let fuzzyMatch = null;
  let bestFuzzyScore = 0.79;
  for (const pid of candidatePlaylistIds) {
    let chData;
    try {
      chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: pid });
    } catch (e) {
      continue;
    }
    if (!chData || !Array.isArray(chData.groups)) continue;
    for (const grp of chData.groups) {
      if (!grp || /^general$/i.test(grp)) continue;
      const gStrict = strictSeriesKey(grp);
      if (gStrict && gStrict === sKey) {
        return { playlistId: pid, groupName: grp, playlistChannels: chData.channels };
      }
      const gLoose = looseSeriesKey(grp);
      if (!looseMatch && lKey.length >= 4 && gLoose && gLoose === lKey) {
        looseMatch = { playlistId: pid, groupName: grp, playlistChannels: chData.channels };
      }
      if (!looseMatch && sKey.length >= 7 && gStrict.length >= 7 && sKey.slice(0, 4) === gStrict.slice(0, 4)) {
        const diffTail = sKey.length > gStrict.length ? sKey.slice(gStrict.length) : gStrict.slice(sKey.length);
        const isSequelSuffix = (sKey.startsWith(gStrict) || gStrict.startsWith(sKey)) && /^(?:z|gt|super|daima|kai|\d+|i+)$/i.test(diffTail);
        if (!isSequelSuffix) {
          const sim = stringSimilarity(sKey, gStrict);
          if (sim > bestFuzzyScore) {
            bestFuzzyScore = sim;
            fuzzyMatch = { playlistId: pid, groupName: grp, playlistChannels: chData.channels };
          }
        }
      }
    }
  }
  return looseMatch || fuzzyMatch;
}

function formatEpisodeDisplayName(existingGroupChannels, groupName, epInfo, spanishEpTitle) {
  if (epInfo.isTrailer) {
    return 'Trailer ' + groupName;
  }
  const s = epInfo.season || 1;
  const e = epInfo.episode || 1;
  const pad2 = (n) => String(n).padStart(2, '0');

  // Inspect naming style used by existing episodes in this series
  const sampleNames = (existingGroupChannels || []).map(c => c.name || '').filter(n => !/\btr[aá]iler\b/i.test(n));
  const usesEpOnly = sampleNames.length > 0 && sampleNames.every(n => /^ep\.?\s*\d+/i.test(n));
  const usesSxxExx = sampleNames.length > 0 && sampleNames.some(n => /^S\d{2}\s*E\d{2}/i.test(n)) && !sampleNames.some(n => /^T\d+\s*E\d+/i.test(n));

  if (usesEpOnly) {
    return 'Ep ' + pad2(e);
  }
  if (usesSxxExx) {
    return `S${pad2(s)} E${pad2(e)}` + (spanishEpTitle ? ` - ${spanishEpTitle}` : '');
  }
  return `T${s} E${e}` + (spanishEpTitle ? ` - ${spanishEpTitle}` : '');
}

function extractEpisodeSortTuple(name) {
  const s = String(name || '');
  if (/\btr[aá]iler\b/i.test(s)) return [0, 0];
  let m = s.match(/(?:T|S)(\d{1,2})\s*E(\d{1,4})/i) || s.match(/(\d{1,2})x(\d{1,4})/i);
  if (m) return [parseInt(m[1], 10), parseInt(m[2], 10)];
  m = s.match(/\b(?:ep|cap[ií]tulo|episodio)\.?\s*(\d{1,4})/i);
  if (m) return [1, parseInt(m[1], 10)];
  return [999, 9999];
}

const DBZ_COLLECTION_PLAYLIST_ID = '35b8d62df344f473';

function getDbzSagaTarget(epNum) {
  if (epNum >= 108 && epNum <= 117) return { group: 'DBZ | Garlick Jr', mode: 'globalCap' };
  if (epNum >= 118 && epNum <= 139) return { group: 'DBZ | Saga de los Androides', mode: 'localCap', offset: 117 };
  if (epNum >= 140 && epNum <= 194) return { group: 'DBZ | Saga de Cell', mode: 'order', offset: 139 };
  if (epNum >= 195 && epNum <= 202) return { group: 'DBZ | TORNEO DEL OTRO MUNDO', mode: 'localCap', offset: 194 };
  if (epNum >= 203 && epNum <= 209) return { group: 'DBZ | Gran Saiyaman', mode: 'localCap', offset: 202 };
  if (epNum >= 210 && epNum <= 219) return { group: 'DBZ | El 25 torneo', mode: 'localCap', offset: 209 };
  return null;
}

async function replaceDragonBallZEpisodes({ cols, cfg, apiCall, files }) {
  const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: DBZ_COLLECTION_PLAYLIST_ID });
  const channels = Array.isArray(chData.channels) ? [...chData.channels] : [];
  let replaced = 0;
  const replacedLabels = [];
  let lastProxyUrl = '';

  for (const f of files) {
    const epNum = Number(f.episode) || 0;
    const target = getDbzSagaTarget(epNum);
    if (!target) continue;

    const directUrl = await ensurePublicDropboxStreamUrl(cfg, f.fileId || f.pathDisplay);
    const extMatch = String(f.name || '').match(/\.[a-z0-9]{2,4}$/i);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.mkv';
    const slugPath = buildCleanSlug('dbz', String(epNum), ext);
    const proxyUrl = await registerCloudflareProxySlug(cfg, slugPath, directUrl);
    lastProxyUrl = proxyUrl;

    let matchedAny = false;
    if (target.mode === 'globalCap') {
      const re = new RegExp('\\b(?:cap|ep)\\.?\\s*' + epNum + '\\b', 'i');
      for (const ch of channels) {
        if (ch.group === target.group && re.test(ch.name || '')) {
          ch.url = proxyUrl;
          matchedAny = true;
        }
      }
    } else if (target.mode === 'localCap') {
      const localNum = epNum - target.offset;
      const re = new RegExp('\\b(?:cap|ep)\\.?\\s*' + localNum + '\\b', 'i');
      for (const ch of channels) {
        if (ch.group === target.group && re.test(ch.name || '')) {
          ch.url = proxyUrl;
          matchedAny = true;
        }
      }
    } else if (target.mode === 'order') {
      const idxInSaga = epNum - target.offset - 1;
      const groupChs = channels.filter(c => c.group === target.group);
      // Match by sequential position (accounting for possible duplicate pairs)
      const uniqueNames = [];
      for (const c of groupChs) {
        if (!uniqueNames.includes(c.name)) uniqueNames.push(c.name);
      }
      const targetName = uniqueNames[idxInSaga];
      if (targetName) {
        for (const ch of groupChs) {
          if (ch.name === targetName) {
            ch.url = proxyUrl;
            matchedAny = true;
          }
        }
      }
    }

    if (matchedAny) {
      replaced++;
      replacedLabels.push('Ep ' + epNum);
    }
  }

  if (replaced > 0) {
    await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
      id: DBZ_COLLECTION_PLAYLIST_ID,
      channels,
      _fromAutosync: true
    });
  }
  return { replaced, labels: replacedLabels, proxyUrl: lastProxyUrl };
}

async function publishEpisodesToExistingGroup({ cols, cfg, apiCall, playlistId, groupName, episodeFiles, overrideCovers, subtitleCtx }) {
  const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: playlistId });
  const channels = Array.isArray(chData.channels) ? [...chData.channels] : [];
  const groupChannels = channels.filter(c => c.group === groupName);

  // STRICT RULE: Keep existing series title covers (never per-episode cover!)
  let seriesLogo = (overrideCovers && overrideCovers.seriesLogo) || '';
  let seriesPoster = (overrideCovers && overrideCovers.seriesPoster) || '';
  let inheritedLogo = (overrideCovers && overrideCovers.logo) || '';

  for (const gc of groupChannels) {
    if (!seriesLogo && gc.seriesLogo) seriesLogo = gc.seriesLogo;
    if (!seriesPoster && gc.seriesPoster) seriesPoster = gc.seriesPoster;
    if (!inheritedLogo && gc.logo) inheritedLogo = gc.logo;
  }
  if (!inheritedLogo && seriesLogo) inheritedLogo = seriesLogo;

  // Lookup TMDB TV ID once only to get clean Spanish episode titles ("T2 E8 - Título")
  const tmdbSeries = await resolveSeriesTmdb(cfg, groupName).catch(() => null);
  const tmdbId = tmdbSeries ? tmdbSeries.tmdbId : null;

  const existingUrls = new Set(channels.map(c => c.url));
  const existingTuples = new Set(
    groupChannels.map(c => {
      const [s, e] = extractEpisodeSortTuple(c.name);
      return s < 999 ? `${s}:${e}` : '';
    }).filter(Boolean)
  );

  // Sort incoming files by season, episode
  const sortedFiles = [...episodeFiles].sort((a, b) => {
    const sa = a.isTrailer ? 0 : (a.season || 1);
    const sb = b.isTrailer ? 0 : (b.season || 1);
    if (sa !== sb) return sa - sb;
    return (a.episode || 0) - (b.episode || 0);
  });

  const newEntries = [];
  let autoEpCounter = groupChannels.length + 1;

  for (const f of sortedFiles) {
    const epInfo = {
      isTrailer: Boolean(f.isTrailer),
      season: f.season || 1,
      episode: f.episode != null ? f.episode : autoEpCounter++
    };
    const tupleKey = epInfo.isTrailer ? '0:0' : `${epInfo.season}:${epInfo.episode}`;
    if (existingTuples.has(tupleKey)) {
      continue; // Already published in this series!
    }

    const directUrl = await ensurePublicDropboxStreamUrl(cfg, f.fileId || f.pathDisplay);
    const extMatch = String(f.name || '').match(/\.[a-z0-9]{2,4}$/i);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.mkv';
    const epSuffix = epInfo.isTrailer ? 'trailer' : `${epInfo.season}x${epInfo.episode}`;
    const slugPath = buildCleanSlug(groupName, epSuffix, ext);
    const proxyUrl = await registerCloudflareProxySlug(cfg, slugPath, directUrl);

    if (existingUrls.has(proxyUrl)) continue;

    const esEpTitle = (!epInfo.isTrailer && tmdbId)
      ? await getTmdbEpisodeSpanishName(cfg, tmdbId, epInfo.season, epInfo.episode)
      : '';
    const finalEpTitle = esEpTitle || (!epInfo.isTrailer ? extractEpisodeTitleFromFilename(f.name) : '');
    const displayName = formatEpisodeDisplayName(groupChannels, groupName, epInfo, finalEpTitle);
    const subsUrl = (!epInfo.isTrailer && subtitleCtx)
      ? await resolveCompanionSubtitleUrl(cols, cfg, f.pathDisplay || f.pathLower, subtitleCtx.changedSubtitlesByKey, subtitleCtx.folderListingCache)
      : '';

    newEntries.push({
      name: displayName,
      url: proxyUrl,
      group: groupName,
      extgrp: groupName,
      logo: inheritedLogo,
      seriesLogo,
      seriesPoster,
      subs: subsUrl,
      adult: false,
      _episodeLabel: epInfo.isTrailer ? 'Tráiler' : `T${epInfo.season} E${epInfo.episode}`,
      _fileId: f.fileId,
      _rev: f.rev || ''
    });
    existingTuples.add(tupleKey);
    existingUrls.add(proxyUrl);
  }

  if (newEntries.length === 0) {
    return { added: 0, entries: [] };
  }

  const cleanToInsert = newEntries.map(e => ({
    name: e.name,
    url: e.url,
    group: e.group,
    extgrp: e.extgrp,
    logo: e.logo,
    seriesLogo: e.seriesLogo,
    seriesPoster: e.seriesPoster,
    subs: e.subs,
    adult: e.adult
  }));

  // Insert right after the last channel of the same group (or at end if new group),
  // and keep episodes within that group sorted strictly by (season, episode)
  const firstGroupIdx = channels.findIndex(c => c.group === groupName);
  if (firstGroupIdx >= 0) {
    const groupSlice = [];
    const othersBefore = [];
    const othersAfter = [];
    let seenGroup = false;
    let lastIdx = -1;
    for (let i = 0; i < channels.length; i++) {
      if (channels[i].group === groupName) {
        seenGroup = true;
        lastIdx = i;
        groupSlice.push(channels[i]);
      } else if (!seenGroup) {
        othersBefore.push(channels[i]);
      } else {
        othersAfter.push(channels[i]);
      }
    }
    groupSlice.push(...cleanToInsert);
    groupSlice.sort((a, b) => {
      const [sa, ea] = extractEpisodeSortTuple(a.name);
      const [sb, eb] = extractEpisodeSortTuple(b.name);
      if (sa !== sb) return sa - sb;
      return ea - eb;
    });
    channels.length = 0;
    channels.push(...othersBefore, ...groupSlice, ...othersAfter);
  } else {
    cleanToInsert.sort((a, b) => {
      const [sa, ea] = extractEpisodeSortTuple(a.name);
      const [sb, eb] = extractEpisodeSortTuple(b.name);
      if (sa !== sb) return sa - sb;
      return ea - eb;
    });
    channels.unshift(...cleanToInsert);
  }

  await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
    id: playlistId,
    channels,
    _fromAutosync: true
  });

  return { added: newEntries.length, entries: newEntries };
}

async function publishMovieEntry({ cols, cfg, apiCall, entry, route, subtitleCtx }) {
  const directUrl = await ensurePublicDropboxStreamUrl(cfg, entry.id || entry.path_display);
  const extMatch = String(entry.name || '').match(/\.[a-z0-9]{2,4}$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.mkv';

  const meta = await resolveMovieTmdb(cfg, entry.name, { preferRecentYear: route.kind === 'cine2026' });
  const slugPath = buildCleanSlug(meta.title || entry.name, route.slugSuffix, ext);
  const proxyUrl = await registerCloudflareProxySlug(cfg, slugPath, directUrl);

  const cardBytes = await renderHorizontalCardBuffer(meta, route.is4k);
  const iconUrl = await storeIconBuffer(cols, cfg, cardBytes);
  const groupName = mapMovieGenreToGroup(meta.genreIds, meta.title, route.kind);

  const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: route.playlistId });
  const current = Array.isArray(chData.channels) ? chData.channels : [];
  if (current.some(c => c.url === proxyUrl)) {
    return { skippedDuplicate: true, title: meta.title, proxyUrl };
  }

  const newMovie = {
    name: meta.title,
    url: proxyUrl,
    group: groupName,
    extgrp: groupName,
    logo: iconUrl,
    seriesLogo: '',
    seriesPoster: '',
    subs: subtitleCtx
      ? await resolveCompanionSubtitleUrl(cols, cfg, entry.path_display || entry.path_lower, subtitleCtx.changedSubtitlesByKey, subtitleCtx.folderListingCache)
      : '',
    adult: false
  };

  await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
    id: route.playlistId,
    channels: [newMovie, ...current],
    _fromAutosync: true
  });

  let teamgPlayRes = null;
  try {
    teamgPlayRes = await require('./teamg-play-sync').syncMovieToTeamGPlay({
      cfg,
      routeKind: route.kind,
      meta,
      directDropboxUrl: directUrl
    });
  } catch (tgErr) {
    console.warn('[TeamGPlay Sync] Movie warning:', tgErr && tgErr.message);
  }

  return {
    skippedDuplicate: false,
    title: meta.title,
    group: groupName,
    playlistId: route.playlistId,
    playlistName: route.playlistName,
    proxyUrl,
    iconUrl,
    teamgPlay: teamgPlayRes
  };
}

async function syncSeriesBatchToTeamGPlay({ cfg, state, topFolder, seriesFolder, files, tmdbSeries }) {
  const pendingFiles = (files || []).filter(f => f.fileId && state.processedTeamGPlayIds[f.fileId] !== (f.rev || '1'));
  if (pendingFiles.length === 0) return { added: 0 };

  const resolvedSeries = tmdbSeries || await resolveSeriesTmdb(cfg, seriesFolder).catch(() => null);
  const tmdbId = resolvedSeries ? resolvedSeries.tmdbId : null;

  const sorted = [...pendingFiles].sort((a, b) => {
    const sa = a.isTrailer ? 0 : (a.season || 1);
    const sb = b.isTrailer ? 0 : (b.season || 1);
    if (sa !== sb) return sa - sb;
    return (a.episode || 0) - (b.episode || 0);
  });

  const episodeItems = [];
  let autoEpFallback = 1;
  for (const f of sorted) {
    const directDropboxUrl = await ensurePublicDropboxStreamUrl(cfg, f.fileId || f.pathDisplay);
    const season = f.season || 1;
    const episode = f.episode != null ? f.episode : autoEpFallback++;
    const esEpTitle = (!f.isTrailer && tmdbId)
      ? await getTmdbEpisodeSpanishName(cfg, tmdbId, season, episode)
      : '';
    const finalEpTitle = esEpTitle || (!f.isTrailer ? extractEpisodeTitleFromFilename(f.name) : '');
    episodeItems.push({
      isTrailer: Boolean(f.isTrailer),
      season,
      episode,
      chapterTitle: f.isTrailer ? 'Tráiler' : (finalEpTitle || ('Episodio ' + episode)),
      directDropboxUrl
    });
  }

  const res = await require('./teamg-play-sync').syncEpisodesToTeamGPlay({
    cfg,
    topFolder,
    seriesFolder,
    episodeItems,
    tmdbSeries: resolvedSeries,
    helpers: { strictSeriesKey, looseSeriesKey, stringSimilarity }
  });

  for (const f of pendingFiles) {
    state.processedTeamGPlayIds[f.fileId] = f.rev || '1';
  }
  return res;
}

async function initBaselineCursor(cols) {
  const cfg = await getConfig(cols);
  const st = await getState(cols);
  const res = await dropboxApi(cfg, '/files/list_folder/get_latest_cursor', {
    path: cfg.dropboxWatchPath,
    recursive: true,
    include_deleted: false
  });
  if (!res.ok || !res.data || !res.data.cursor) {
    throw new Error('No se pudo obtener cursor inicial de Dropbox: ' + JSON.stringify(res.data));
  }
  st.cursor = res.data.cursor;
  st.lastSyncAt = new Date().toISOString();
  st.lastError = '';
  await saveState(cols, st);
  return { ok: true, cursorSet: true, lastSyncAt: st.lastSyncAt };
}

async function flushMatchedPendingSeries(cols, apiCall) {
  const cfg = await getConfig(cols);
  const st = await getState(cols);
  const pendingKeys = Object.keys(st.pendingSeries || {}).filter(k => !inProcessPendingKeys.has(k));
  if (pendingKeys.length === 0) return { flushed: 0 };

  const allPlaylists = await cols.playlists.find({}, { _id: 1, name: 1 });
  const plNameById = new Map(allPlaylists.map(p => [String(p._id), p.name]));
  const allSeriesPlIds = allPlaylists
    .filter(p => !/^(?:teamg|cine\s)/i.test(p.name || ''))
    .map(p => String(p._id));

  let flushed = 0;
  const flushedKeys = [];
  const newMappings = {};
  const newProcessed = {};
  const newHistEntries = [];

  for (const key of pendingKeys) {
    if (inProcessPendingKeys.has(key)) continue;
    const item = st.pendingSeries[key];
    if (!item || !Array.isArray(item.episodes) || item.episodes.length === 0) {
      flushedKeys.push(key);
      flushed++;
      continue;
    }
    const candidates = (item.candidatePlaylists && item.candidatePlaylists.length)
      ? item.candidatePlaylists
      : allSeriesPlIds;
    const isIsolated4k = /4k/i.test(String(item.sourceRoot || '')) || (candidates.length === 1 && candidates[0] === 'fbd0bd5dc1e4ea0f');
    const match = await findExistingSeriesAcrossPlaylists(apiCall, candidates, item.folderName, st.seriesMappings)
      || (!isIsolated4k && item.suggestedTitle ? await findExistingSeriesAcrossPlaylists(apiCall, allSeriesPlIds, item.suggestedTitle, st.seriesMappings) : null);

    if (match && !inProcessPendingKeys.has(key)) {
      const pub = await publishEpisodesToExistingGroup({
        cols,
        cfg,
        apiCall,
        playlistId: match.playlistId,
        groupName: match.groupName,
        episodeFiles: item.episodes
      });
      if (inProcessPendingKeys.has(key)) continue;
      newMappings[strictSeriesKey(item.folderName)] = {
        playlistId: match.playlistId,
        groupName: match.groupName
      };
      for (const ep of item.episodes) {
        if (ep.fileId) newProcessed[ep.fileId] = ep.rev || '1';
      }
      if (pub.added > 0) {
        newHistEntries.unshift({
          at: new Date().toISOString(),
          kind: 'series',
          title: match.groupName,
          episodeLabel: pub.entries.map(e => e._episodeLabel).join(', '),
          playlistId: match.playlistId,
          playlistName: plNameById.get(String(match.playlistId)) || '',
          group: match.groupName,
          proxyUrl: pub.entries[0].url
        });
      }
      flushedKeys.push(key);
      flushed++;
    }
  }

  if (flushed > 0) {
    const latestSt = await getState(cols);
    Object.assign(latestSt.seriesMappings, newMappings);
    Object.assign(latestSt.processedIds, newProcessed);
    for (const k of flushedKeys) {
      if (!inProcessPendingKeys.has(k)) delete latestSt.pendingSeries[k];
    }
    latestSt.recentHistory = mergeRecentHistoryLists(newHistEntries, latestSt.recentHistory);
    await saveState(cols, latestSt);
  }
  return { flushed };
}

async function assignPendingSeries({ cols, apiCall, pendingKey, playlistId, groupName, coverUrl, posterUrl, useTmdbCover }) {
  if (inProcessPendingKeys.has(pendingKey)) {
    throw new Error('Esta serie ya se está procesando en este momento.');
  }
  inProcessPendingKeys.add(pendingKey);
  try {
    const cfg = await getConfig(cols);
    const st = await getState(cols);
    const item = st.pendingSeries[pendingKey];
    if (!item) throw new Error('La serie en espera ya no existe o ya fue publicada.');

    const targetPl = await cols.playlists.findOne({ _id: String(playlistId) }, { _id: 1, name: 1 });
    if (!targetPl) throw new Error('Playlist destino no encontrada.');

    const finalGroup = String(groupName || item.suggestedTitle || item.folderName).trim();
    if (!finalGroup) throw new Error('Ingresa el título de la serie.');

    let seriesLogo = '';
    let seriesPoster = '';

    if (coverUrl && /^https?:\/\//i.test(coverUrl.trim())) {
      const prep = await apiCall('/api/ott/admin/prepare-image', 'POST', { url: coverUrl.trim(), shape: 'horizontal' });
      if (prep && prep.url) seriesLogo = prep.url;
    }
    if (posterUrl && /^https?:\/\//i.test(posterUrl.trim())) {
      const prepP = await apiCall('/api/ott/admin/prepare-image', 'POST', { url: posterUrl.trim(), shape: 'vertical' });
      if (prepP && prepP.url) seriesPoster = prepP.url;
    }

    if (!seriesLogo && useTmdbCover !== false) {
      const tmdb = await resolveSeriesTmdb(cfg, finalGroup).catch(() => null);
      if (tmdb && (tmdb.backdropUrl || tmdb.posterUrl)) {
        const hBuf = await renderHorizontalCardBuffer({ title: finalGroup, backdropUrl: tmdb.backdropUrl, posterUrl: tmdb.posterUrl, logoUrl: tmdb.logoUrl }, false);
        seriesLogo = await storeIconBuffer(cols, cfg, hBuf);
        if (!seriesPoster && tmdb.posterUrl) {
          const vBuf = await renderVerticalPosterBuffer(tmdb.posterUrl);
          if (vBuf) seriesPoster = await storeIconBuffer(cols, cfg, vBuf);
        }
      }
    }

    const pub = await publishEpisodesToExistingGroup({
      cols,
      cfg,
      apiCall,
      playlistId: String(playlistId),
      groupName: finalGroup,
      episodeFiles: item.episodes,
      overrideCovers: {
        logo: seriesLogo,
        seriesLogo,
        seriesPoster
      }
    });

    try {
      await require('./teamg-play-sync').syncAssignedSeriesCategoryToTeamGPlay({
        playlistId: String(playlistId),
        playlistName: targetPl.name || '',
        groupName: finalGroup,
        folderName: item.folderName,
        tmdbId: item.tmdbId || null,
        helpers: { strictSeriesKey, looseSeriesKey, stringSimilarity },
        bumpLatestUpdate: true
      });
    } catch (tgErr) {
      console.warn('[TeamGPlay Sync] Assign category warning:', tgErr && tgErr.message);
    }

    // Reload latest state right before persisting so concurrent operations cannot wipe recentHistory
    const latestSt = await getState(cols);
    latestSt.seriesMappings[strictSeriesKey(item.folderName)] = {
      playlistId: String(playlistId),
      groupName: finalGroup
    };
    if (strictSeriesKey(finalGroup)) {
      latestSt.seriesMappings[strictSeriesKey(finalGroup)] = {
        playlistId: String(playlistId),
        groupName: finalGroup
      };
    }
    for (const ep of item.episodes) {
      if (ep.fileId) latestSt.processedIds[ep.fileId] = ep.rev || '1';
    }
    if (pub.added > 0) {
      const histEntry = {
        at: new Date().toISOString(),
        kind: 'series',
        title: finalGroup,
        episodeLabel: pub.entries.map(e => e._episodeLabel).join(', '),
        playlistId: String(playlistId),
        playlistName: targetPl.name || '',
        group: finalGroup,
        proxyUrl: pub.entries[0].url
      };
      latestSt.recentHistory = mergeRecentHistoryLists([histEntry], latestSt.recentHistory);
    }
    delete latestSt.pendingSeries[pendingKey];
    await saveState(cols, latestSt);

    return {
      ok: true,
      added: pub.added,
      groupName: finalGroup,
      playlistName: targetPl.name || ''
    };
  } finally {
    inProcessPendingKeys.delete(pendingKey);
  }
}

async function dismissPendingSeries(cols, pendingKey, ignoreForever = false) {
  const st = await getState(cols);
  const item = st.pendingSeries[pendingKey];
  if (item) {
    if (ignoreForever) {
      st.ignoredFolders[pendingKey] = true;
    }
    for (const ep of (item.episodes || [])) {
      if (ep.fileId) st.processedIds[ep.fileId] = ep.rev || 'ignored';
    }
    delete st.pendingSeries[pendingKey];
    await saveState(cols, st);
  }
  return { ok: true };
}

async function syncOnce(cols, apiCall) {
  if (inProcessRunning) return { ok: true, skipped: 'busy-local' };
  const cfg = await getConfig(cols);
  if (!cfg.enabled) return { ok: true, skipped: 'disabled' };
  if ((!cfg.dropboxRefreshToken && !cfg.dropboxAccessToken) || !cfg.cloudflareApiToken) {
    return { ok: false, skipped: 'unconfigured' };
  }

  inProcessRunning = true;
  try {
    const st = await getState(cols);
    const now = Date.now();
    if (st.lockUntil && st.lockUntil > now) {
      return { ok: true, skipped: 'locked' };
    }
    await cols.autosync.updateOne({ _id: 'state' }, { $set: { lockUntil: now + 75000 } });

    try {
      // First, check if any waiting new series was manually created by the admin in Cabinet
      await flushMatchedPendingSeries(cols, apiCall);

      // Reload state after potential flush
      const freshState = await getState(cols);
      const initialPendingKeys = new Set(Object.keys(freshState.pendingSeries || {}));
      if (!freshState.cursor) {
        await initBaselineCursor(cols);
        return { ok: true, initializedBaseline: true, moviesPublished: 0, episodesPublished: 0, pendingCount: Object.keys(freshState.pendingSeries).length };
      }

      let cursor = freshState.cursor;
      let hasMore = true;
      const changedFiles = [];
      let pages = 0;

      while (hasMore && pages < 15) {
        pages++;
        const delta = await dropboxApi(cfg, '/files/list_folder/continue', { cursor });
        if (!delta.ok) {
          if (delta.status === 409 && JSON.stringify(delta.data).includes('reset')) {
            await initBaselineCursor(cols);
            return { ok: true, resetBaseline: true };
          }
          throw new Error('Error leyendo cambios de Dropbox: ' + JSON.stringify(delta.data));
        }
        for (const ent of (delta.data.entries || [])) {
          if (ent && ent['.tag'] === 'file') changedFiles.push(ent);
        }
        cursor = delta.data.cursor || cursor;
        hasMore = Boolean(delta.data.has_more);
      }

      const allPlaylists = await cols.playlists.find({}, { _id: 1, name: 1 });
      const plNameById = new Map(allPlaylists.map(p => [String(p._id), p.name]));

      let moviesPublished = 0;
      let episodesPublished = 0;
      const seriesBatches = new Map();
      const changedSubtitlesByKey = new Map();
      const changedSubtitlesList = [];
      const folderListingCache = new Map();
      const subtitleCtx = { changedSubtitlesByKey, folderListingCache };

      for (const entry of changedFiles) {
        const fileId = entry.id || entry.path_lower;
        const rev = entry.rev || '1';
        if (freshState.processedIds[fileId] === rev) continue;
        if (SUBTITLE_EXT_RE.test(entry.name || '') && !TEMP_FILE_RE.test(entry.name || '')) {
          const sKey = getSubtitleLookupStem(entry.path_display || entry.path_lower, true);
          if (sKey && !changedSubtitlesByKey.has(sKey)) changedSubtitlesByKey.set(sKey, entry);
          changedSubtitlesList.push({ entry, fileId, rev });
        }
      }

      for (const entry of changedFiles) {
        const fileId = entry.id || entry.path_lower;
        const rev = entry.rev || '1';
        if (freshState.processedIds[fileId] === rev) continue;
        if (SUBTITLE_EXT_RE.test(entry.name || '')) continue;

        const cls = classifyDropboxEntry(entry, cfg.dropboxWatchPath);
        if (!cls) {
          freshState.processedIds[fileId] = rev;
          continue;
        }

        if (cls.kind === 'movie') {
          const pub = await publishMovieEntry({ cols, cfg, apiCall, entry, route: cls.route, subtitleCtx });
          freshState.processedIds[fileId] = rev;
          if (!pub.skippedDuplicate) {
            moviesPublished++;
            freshState.recentHistory.unshift({
              at: new Date().toISOString(),
              kind: 'movie',
              title: pub.title,
              episodeLabel: '',
              playlistId: pub.playlistId,
              playlistName: pub.playlistName,
              group: pub.group,
              proxyUrl: pub.proxyUrl
            });
          }
        } else if (cls.kind === 'series') {
          const folderKey = strictSeriesKey(cls.topFolder + '_' + cls.seriesFolder) || normFolderName(cls.seriesFolderPath);
          if (freshState.ignoredFolders[folderKey]) {
            freshState.processedIds[fileId] = rev;
            continue;
          }
          if (!seriesBatches.has(folderKey)) {
            seriesBatches.set(folderKey, { cls, files: [] });
          }
          const epParsed = parseEpisodeFromPath(cls.filename, cls.seasonSubfolder);
          seriesBatches.get(folderKey).files.push({
            fileId,
            rev,
            name: cls.filename,
            pathDisplay: entry.path_display || entry.path_lower,
            size: entry.size || 0,
            modifiedTime: entry.server_modified || '',
            isTrailer: epParsed.isTrailer,
            season: epParsed.season,
            episode: epParsed.episode
          });
        }
      }

      // Process grouped series batches
      for (const [folderKey, batch] of seriesBatches.entries()) {
        const { cls, files } = batch;
        if (strictSeriesKey(cls.seriesFolder) === 'dragonballz') {
          const dbzRes = await replaceDragonBallZEpisodes({ cols, cfg, apiCall, files });
          for (const f of files) {
            freshState.processedIds[f.fileId] = f.rev;
          }
          if (dbzRes.replaced > 0) {
            episodesPublished += dbzRes.replaced;
            freshState.recentHistory.unshift({
              at: new Date().toISOString(),
              kind: 'series',
              title: 'Dragon Ball Z (enlaces reemplazados)',
              episodeLabel: dbzRes.labels.join(', '),
              playlistId: DBZ_COLLECTION_PLAYLIST_ID,
              playlistName: 'Dragon Ball Colección',
              group: 'Dragon Ball Z',
              proxyUrl: dbzRes.proxyUrl
            });
          }
          continue;
        }
        const match = await findExistingSeriesAcrossPlaylists(
          apiCall,
          cls.route.candidatePlaylists,
          cls.seriesFolder,
          freshState.seriesMappings
        );

        if (match) {
          const pub = await publishEpisodesToExistingGroup({
            cols,
            cfg,
            apiCall,
            playlistId: match.playlistId,
            groupName: match.groupName,
            episodeFiles: files,
            subtitleCtx
          });
          freshState.seriesMappings[strictSeriesKey(cls.seriesFolder)] = {
            playlistId: match.playlistId,
            groupName: match.groupName
          };
          for (const f of files) {
            freshState.processedIds[f.fileId] = f.rev;
          }
          if (pub.added > 0) {
            episodesPublished += pub.added;
            freshState.recentHistory.unshift({
              at: new Date().toISOString(),
              kind: 'series',
              title: match.groupName,
              episodeLabel: pub.entries.map(e => e._episodeLabel).join(', '),
              playlistId: match.playlistId,
              playlistName: plNameById.get(String(match.playlistId)) || '',
              group: match.groupName,
              proxyUrl: pub.entries[0].url
            });
          }

          try {
            await syncSeriesBatchToTeamGPlay({
              cfg,
              state: freshState,
              topFolder: cls.topFolder,
              seriesFolder: match.groupName || cls.seriesFolder,
              files
            });
          } catch (tgErr) {
            console.warn('[TeamGPlay Sync] Series warning:', tgErr && tgErr.message);
          }
        } else {
          // NEW SERIES -> PAUSE (⏸️ En espera) for OTT TV until user assigns studio/playlist,
          // while syncing immediately to TeamG Play (default subcategoria: Netflix)!
          const existingPending = freshState.pendingSeries[folderKey];
          let tmdbHint = existingPending ? {
            title: existingPending.suggestedTitle,
            networkLabel: existingPending.suggestedNetwork,
            hintPlaylistId: existingPending.suggestedPlaylistId,
            tmdbId: existingPending.tmdbId
          } : await resolveSeriesTmdb(cfg, cls.seriesFolder).catch(() => null);

          const tmdbMatched = (tmdbHint && tmdbHint.title)
            ? await findExistingSeriesAcrossPlaylists(apiCall, cls.route.candidatePlaylists, tmdbHint.title, freshState.seriesMappings)
            : null;

          if (tmdbMatched) {
            const pub = await publishEpisodesToExistingGroup({
              cols,
              cfg,
              apiCall,
              playlistId: tmdbMatched.playlistId,
              groupName: tmdbMatched.groupName,
              episodeFiles: files,
              subtitleCtx
            });
            freshState.seriesMappings[strictSeriesKey(cls.seriesFolder)] = {
              playlistId: tmdbMatched.playlistId,
              groupName: tmdbMatched.groupName
            };
            for (const f of files) {
              freshState.processedIds[f.fileId] = f.rev;
            }
            if (pub.added > 0) {
              episodesPublished += pub.added;
              freshState.recentHistory.unshift({
                at: new Date().toISOString(),
                kind: 'series',
                title: tmdbMatched.groupName,
                episodeLabel: pub.entries.map(e => e._episodeLabel).join(', '),
                playlistId: tmdbMatched.playlistId,
                playlistName: plNameById.get(String(tmdbMatched.playlistId)) || '',
                group: tmdbMatched.groupName,
                proxyUrl: pub.entries[0].url
              });
            }
            try {
              await syncSeriesBatchToTeamGPlay({
                cfg,
                state: freshState,
                topFolder: cls.topFolder,
                seriesFolder: tmdbMatched.groupName || cls.seriesFolder,
                files,
                tmdbSeries: tmdbHint
              });
            } catch (tgErr) {
              console.warn('[TeamGPlay Sync] Series warning:', tgErr && tgErr.message);
            }
            continue;
          }

          if (cls.route.autoPublishPlaylistId) {
            const autoPlId = cls.route.autoPublishPlaylistId;
            const autoTitle = (tmdbHint && tmdbHint.title) || cls.seriesFolder;
            let seriesLogo = '';
            let seriesPoster = '';
            try {
              const cardBytes = await renderHorizontalCardBuffer({
                title: autoTitle,
                backdropUrl: tmdbHint && tmdbHint.backdropUrl,
                logoUrl: tmdbHint && tmdbHint.logoUrl
              }, Boolean(cls.route.is4k));
              seriesLogo = await storeIconBuffer(cols, cfg, cardBytes);
              if (tmdbHint && tmdbHint.posterUrl) {
                const vBuf = await fetchImageBuffer(tmdbHint.posterUrl);
                if (vBuf) seriesPoster = await storeIconBuffer(cols, cfg, vBuf);
              }
            } catch (_) {}

            const pub = await publishEpisodesToExistingGroup({
              cols,
              cfg,
              apiCall,
              playlistId: autoPlId,
              groupName: autoTitle,
              episodeFiles: files,
              overrideCovers: { logo: seriesLogo, seriesLogo, seriesPoster },
              subtitleCtx
            });
            freshState.seriesMappings[strictSeriesKey(cls.seriesFolder)] = {
              playlistId: autoPlId,
              groupName: autoTitle
            };
            for (const f of files) {
              freshState.processedIds[f.fileId] = f.rev;
            }
            if (pub.added > 0) {
              episodesPublished += pub.added;
              freshState.recentHistory.unshift({
                at: new Date().toISOString(),
                kind: 'series',
                title: autoTitle,
                episodeLabel: pub.entries.map(e => e._episodeLabel).join(', '),
                playlistId: autoPlId,
                playlistName: plNameById.get(String(autoPlId)) || '',
                group: autoTitle,
                proxyUrl: pub.entries[0].url
              });
            }
            try {
              await syncSeriesBatchToTeamGPlay({
                cfg,
                state: freshState,
                topFolder: cls.topFolder,
                seriesFolder: autoTitle || cls.seriesFolder,
                files,
                tmdbSeries: tmdbHint
              });
            } catch (tgErr) {
              console.warn('[TeamGPlay Sync] Auto-publish series warning:', tgErr && tgErr.message);
            }
            continue;
          }

          try {
            await syncSeriesBatchToTeamGPlay({
              cfg,
              state: freshState,
              topFolder: cls.topFolder,
              seriesFolder: cls.seriesFolder,
              files,
              tmdbSeries: tmdbHint
            });
          } catch (tgErr) {
            console.warn('[TeamGPlay Sync] New series warning:', tgErr && tgErr.message);
          }

          const mergedEpisodes = existingPending && Array.isArray(existingPending.episodes)
            ? [...existingPending.episodes]
            : [];
          const seenIds = new Set(mergedEpisodes.map(e => e.fileId));
          for (const f of files) {
            if (!seenIds.has(f.fileId)) {
              mergedEpisodes.push(f);
              seenIds.add(f.fileId);
            }
          }

          freshState.pendingSeries[folderKey] = {
            key: folderKey,
            folderPath: cls.seriesFolderPath,
            folderName: cls.seriesFolder,
            sourceRoot: cls.topFolder,
            candidatePlaylists: cls.route.candidatePlaylists,
            suggestedTitle: (tmdbHint && tmdbHint.title) || cls.seriesFolder,
            suggestedNetwork: (tmdbHint && tmdbHint.networkLabel) || '',
            suggestedPlaylistId: cls.route.suggestedPlaylistId || (tmdbHint && tmdbHint.hintPlaylistId) || '',
            tmdbId: (tmdbHint && tmdbHint.tmdbId) || null,
            firstDetectedAt: (existingPending && existingPending.firstDetectedAt) || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            episodes: mergedEpisodes
          };
        }
      }

      // Attach any newly arrived .srt/.vtt files to already-published movies/episodes
      for (const subItem of changedSubtitlesList) {
        try {
          const subUrl = await storeSubtitleFromDropbox(
            cols,
            cfg,
            subItem.entry.id || subItem.entry.path_display || subItem.entry.path_lower
          );
          if (subUrl) {
            await attachLateSubtitleToExistingChannel({
              cols,
              cfg,
              apiCall,
              subEntry: subItem.entry,
              watchPath: cfg.dropboxWatchPath,
              freshState,
              subtitleUrl: subUrl
            });
          }
        } catch (subErr) {
          console.warn('[Subtitle Backfill] Warning:', subErr && subErr.message);
        }
        freshState.processedIds[subItem.fileId] = subItem.rev;
      }

      // Re-merge any concurrent admin assignments/edits committed while Dropbox delta was running
      const concurrentSt = await getState(cols);
      freshState.seriesMappings = Object.assign({}, concurrentSt.seriesMappings || {}, freshState.seriesMappings || {});
      freshState.processedIds = Object.assign({}, concurrentSt.processedIds || {}, freshState.processedIds || {});
      freshState.ignoredFolders = Object.assign({}, concurrentSt.ignoredFolders || {}, freshState.ignoredFolders || {});
      freshState.recentHistory = mergeRecentHistoryLists(freshState.recentHistory, concurrentSt.recentHistory);
      for (const k of initialPendingKeys) {
        if (!concurrentSt.pendingSeries || !concurrentSt.pendingSeries[k]) {
          delete freshState.pendingSeries[k];
        }
      }

      freshState.cursor = cursor;
      freshState.lastSyncAt = new Date().toISOString();
      freshState.lastError = '';
      freshState.lockUntil = 0;
      await saveState(cols, freshState);

      return {
        ok: true,
        moviesPublished,
        episodesPublished,
        pendingCount: Object.keys(freshState.pendingSeries).length,
        lastSyncAt: freshState.lastSyncAt
      };
    } catch (innerErr) {
      await cols.autosync.updateOne({ _id: 'state' }, {
        $set: { lockUntil: 0, lastError: String(innerErr && innerErr.message || innerErr) }
      }).catch(() => {});
      throw innerErr;
    }
  } finally {
    inProcessRunning = false;
  }
}

async function getAdminSummary(cols) {
  const cfg = await getConfig(cols);
  const st = await getState(cols);
  const pendingList = Object.values(st.pendingSeries || {}).sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );
  return {
    ok: true,
    enabled: cfg.enabled,
    configured: Boolean((cfg.dropboxRefreshToken || cfg.dropboxAccessToken) && cfg.cloudflareApiToken),
    dropboxPermanent: Boolean(cfg.dropboxRefreshToken),
    hasDropboxAppKey: Boolean(cfg.dropboxAppKey && cfg.dropboxAppSecret),
    cursorInitialized: Boolean(st.cursor),
    watchPath: cfg.dropboxWatchPath,
    lastSyncAt: st.lastSyncAt || '',
    lastError: st.lastError || '',
    pendingSeries: pendingList.map(p => ({
      key: p.key,
      folderPath: p.folderPath,
      folderName: p.folderName,
      sourceRoot: p.sourceRoot,
      suggestedTitle: p.suggestedTitle,
      suggestedNetwork: p.suggestedNetwork || '',
      suggestedPlaylistId: p.suggestedPlaylistId || '',
      episodeCount: Array.isArray(p.episodes) ? p.episodes.length : 0,
      episodePreview: (p.episodes || []).slice(0, 8).map(e => e.isTrailer ? 'Tráiler' : (e.episode != null ? `T${e.season || 1} E${e.episode}` : e.name)),
      updatedAt: p.updatedAt
    })),
    recentHistory: (st.recentHistory || []).slice(0, 100)
  };
}

const DEFAULT_MOVIE_GROUPS_BY_KIND = {
  cine2026: ['SUPERHEROES', 'EVENTO - DOCUMENTAL', 'ANIMACION', 'TERROR | SUSPENSO', 'CFICCIÓN', 'FAMILIAR', 'COMEDIA', 'ACCION', 'ROMANCE', 'DRAMA'],
  cine4k: ['SuperHeroes', 'Eventos', 'ANIMACION', 'Terror | Suspenso', 'CIENCIA FICCION', 'FAMILIAR', 'COMEDIA', 'ACCION', 'DRAMA | ROMANCE'],
  cinegenero: ['SuperHeroes', 'Documental | Eventos', 'Animacion', 'Terror | Suspenso', 'Ciencia Ficcion', 'Familiar | Infantil', 'Comedia', 'Accion | Aventura', 'Drama | Romance']
};

async function getPlaylistGroups({ apiCall, playlistId }) {
  const pid = String(playlistId || '').trim();
  if (!pid) throw new Error('Playlist ID requerido.');
  const chData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: pid });
  const existing = Array.isArray(chData && chData.groups) ? chData.groups : [];
  const merged = [];
  const seen = new Set();
  for (const g of existing) {
    const s = String(g || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      merged.push(s);
    }
  }
  const routeMatch = Object.values(MOVIE_FOLDER_TO_PLAYLIST).find(r => String(r.playlistId) === pid);
  if (routeMatch && DEFAULT_MOVIE_GROUPS_BY_KIND[routeMatch.kind]) {
    for (const g of DEFAULT_MOVIE_GROUPS_BY_KIND[routeMatch.kind]) {
      if (!seen.has(g)) {
        seen.add(g);
        merged.push(g);
      }
    }
  }
  return merged;
}

async function updateHistoryDestination({ cols, apiCall, kind, oldPlaylistId, oldGroup, proxyUrl, newPlaylistId, newGroup }) {
  const dstPid = String(newPlaylistId || '').trim();
  const dstGroup = String(newGroup || '').trim();
  if (!dstPid) throw new Error('Selecciona una playlist destino.');
  if (!dstGroup) throw new Error('Ingresa o selecciona un grupo / género destino.');

  const targetPl = await cols.playlists.findOne({ _id: dstPid }, { _id: 1, name: 1 });
  if (!targetPl) throw new Error('Playlist destino no encontrada.');
  const dstPlName = targetPl.name || '';

  const st = await getState(cols);
  let srcPid = String(oldPlaylistId || '').trim();
  let srcGroup = String(oldGroup || '').trim();
  const targetUrl = String(proxyUrl || '').trim();

  if (!srcPid && targetUrl && Array.isArray(st.recentHistory)) {
    const foundHist = st.recentHistory.find(h => h && h.proxyUrl === targetUrl);
    if (foundHist) {
      srcPid = String(foundHist.playlistId || '').trim();
      if (!srcGroup) srcGroup = String(foundHist.group || '').trim();
    }
  }
  if (!srcPid) throw new Error('No se pudo identificar la playlist origen.');

  const isSeries = kind === 'series';
  const matchesChannel = (c) => {
    if (!c) return false;
    if (isSeries) {
      if (srcGroup) return String(c.group || '') === srcGroup;
      return targetUrl ? c.url === targetUrl : false;
    }
    if (targetUrl) return c.url === targetUrl;
    return srcGroup ? String(c.group || '') === srcGroup : false;
  };

  const srcData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: srcPid });
  const srcChannels = Array.isArray(srcData && srcData.channels) ? [...srcData.channels] : [];
  let movedCount = 0;

  if (srcPid === dstPid) {
    const nextChannels = srcChannels.map((c) => {
      if (!matchesChannel(c)) return c;
      movedCount++;
      return { ...c, group: dstGroup, extgrp: dstGroup };
    });
    if (movedCount === 0) {
      throw new Error('No se encontró el elemento en la playlist origen (es posible que ya haya sido movido o eliminado).');
    }
    await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
      id: srcPid,
      channels: nextChannels,
      _fromAutosync: true
    });
  } else {
    const movedChannels = [];
    const remainingSrc = [];
    for (const c of srcChannels) {
      if (matchesChannel(c)) {
        movedCount++;
        movedChannels.push({ ...c, group: dstGroup, extgrp: dstGroup });
      } else {
        remainingSrc.push(c);
      }
    }
    if (movedCount === 0) {
      throw new Error('No se encontró el elemento en la playlist origen (es posible que ya haya sido movido o eliminado).');
    }
    await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
      id: srcPid,
      channels: remainingSrc,
      _fromAutosync: true
    });
    const dstData = await apiCall('/api/ott/admin/playlist/channels', 'GET', {}, { id: dstPid });
    const dstChannels = Array.isArray(dstData && dstData.channels) ? [...dstData.channels] : [];
    const dstUrls = new Set(dstChannels.map(c => c && c.url).filter(Boolean));
    const toPrepend = movedChannels.filter(c => !c.url || !dstUrls.has(c.url));
    await apiCall('/api/ott/admin/playlist/save-channels', 'POST', {
      id: dstPid,
      channels: [...toPrepend, ...dstChannels],
      _fromAutosync: true
    });
  }

  if (isSeries) {
    try {
      await require('./teamg-play-sync').syncAssignedSeriesCategoryToTeamGPlay({
        playlistId: dstPid,
        playlistName: dstPlName,
        groupName: dstGroup,
        folderName: srcGroup || dstGroup,
        tmdbId: null,
        helpers: { strictSeriesKey, looseSeriesKey, stringSimilarity },
        bumpLatestUpdate: false
      });
    } catch (_) {}
  }

  const latestSt = await getState(cols);
  if (isSeries && latestSt.seriesMappings && typeof latestSt.seriesMappings === 'object') {
    for (const k of Object.keys(latestSt.seriesMappings)) {
      const m = latestSt.seriesMappings[k];
      if (m && String(m.playlistId || '') === srcPid && String(m.groupName || '') === srcGroup) {
        m.playlistId = dstPid;
        m.groupName = dstGroup;
      }
    }
  }

  if (Array.isArray(latestSt.recentHistory)) {
    for (const h of latestSt.recentHistory) {
      if (!h) continue;
      if (isSeries) {
        if (h.kind === 'series' && String(h.playlistId || '') === srcPid && String(h.group || '') === srcGroup) {
          h.playlistId = dstPid;
          h.playlistName = dstPlName;
          h.group = dstGroup;
          h.title = dstGroup;
        }
      } else if (targetUrl && h.proxyUrl === targetUrl) {
        h.playlistId = dstPid;
        h.playlistName = dstPlName;
        h.group = dstGroup;
      }
    }
  }

  await saveState(cols, latestSt);
  return {
    ok: true,
    movedCount,
    playlistId: dstPid,
    playlistName: dstPlName,
    group: dstGroup
  };
}

module.exports = {
  getConfig,
  getState,
  getDropboxOAuthUrl,
  exchangeDropboxAuthCode,
  initBaselineCursor,
  syncOnce,
  flushMatchedPendingSeries,
  assignPendingSeries,
  dismissPendingSeries,
  getPlaylistGroups,
  updateHistoryDestination,
  getAdminSummary,
  classifyDropboxEntry,
  parseEpisodeFromPath,
  cleanMovieFilename,
  mapMovieGenreToGroup,
  strictSeriesKey,
  looseSeriesKey,
  normalizeDropboxDirectUrl,
  renderHorizontalCardBuffer,
  isLatinTitle,
  pickBestMovieCandidate,
  translateEnglishToSpanish,
  stringSimilarity,
  extractEpisodeTitleFromFilename,
  getSubtitleLookupStem,
  classifySubtitleEntry,
  storeSubtitleFromDropbox,
  attachLateSubtitleToExistingChannel
};
