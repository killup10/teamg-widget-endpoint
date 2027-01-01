'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');
const sessions = new Map(), codecs = new Map(), probes = new Map();
const trackLists = new Map(), trackProbes = new Map(), remuxProcs = new Map();
const bridgeTargets = new Map();
let bridgeServer = null;
let bridgePort = 0;
let bridgeStarting = null;
const MAX_ACTIVE_TRACK_PROBES = 2;
const MAX_QUEUED_TRACK_PROBES = 8;
let activeTrackProbesCount = 0;
const trackProbeQueue = [];

function acquireTrackProbeSlot(timeoutMs = 6000) {
  if (activeTrackProbesCount < MAX_ACTIVE_TRACK_PROBES) {
    activeTrackProbesCount++;
    let released = false;
    return Promise.resolve(() => {
      if (released) return;
      released = true;
      activeTrackProbesCount = Math.max(0, activeTrackProbesCount - 1);
      const next = trackProbeQueue.shift();
      if (next) next();
    });
  }
  if (trackProbeQueue.length >= MAX_QUEUED_TRACK_PROBES) {
    return Promise.reject(new Error('Análisis de pistas de audio ocupado. Intenta nuevamente.'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const grant = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeTrackProbesCount++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeTrackProbesCount = Math.max(0, activeTrackProbesCount - 1);
        const next = trackProbeQueue.shift();
        if (next) next();
      });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = trackProbeQueue.indexOf(grant);
      if (idx !== -1) trackProbeQueue.splice(idx, 1);
      reject(new Error('Análisis de pistas de audio ocupado. Intenta nuevamente.'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    trackProbeQueue.push(grant);
  });
}
const LANG_LABELS = {
  jpn: 'Japonés', ja: 'Japonés', jap: 'Japonés',
  eng: 'Inglés', en: 'Inglés',
  spa: 'Español', es: 'Español', esp: 'Español',
  lat: 'Español Latino', 'es-419': 'Español Latino',
  por: 'Portugués', pt: 'Portugués',
  fra: 'Francés', fre: 'Francés', fr: 'Francés',
  ita: 'Italiano', it: 'Italiano',
  deu: 'Alemán', ger: 'Alemán', de: 'Alemán',
  kor: 'Coreano', ko: 'Coreano',
  zho: 'Chino', chi: 'Chino', zh: 'Chino',
  rus: 'Ruso', ru: 'Ruso',
  hin: 'Hindi', hi: 'Hindi',
  ara: 'Árabe', ar: 'Árabe',
  tur: 'Turco', tr: 'Turco'
};
function unwrapStreamUrl(rawUrl) {
  let cleanUrl = String(rawUrl || '').trim();
  for (let depth = 0; depth < 5; depth++) {
    if (cleanUrl.indexOf('api/ott/stream') === -1 || cleanUrl.indexOf('url=') === -1) break;
    try {
      const u = new URL(cleanUrl, 'http://localhost');
      const inner = u.searchParams.get('url');
      if (!inner || inner === cleanUrl) break;
      cleanUrl = String(inner).trim();
    } catch { break; }
  }
  return cleanUrl;
}
function formatTrackLabel(lang, title, idx) {
  const code = String(lang || '').trim().toLowerCase();
  const rawTitle = String(title || '').trim();
  let langName = LANG_LABELS[code] || '';
  if (!langName && rawTitle) {
    if (/japon[eé]s|japanese|\bjpn\b|\bjp\b/i.test(rawTitle)) langName = 'Japonés';
    else if (/ingl[eé]s|english|\beng\b/i.test(rawTitle)) langName = 'Inglés';
    else if (/latino/i.test(rawTitle)) langName = 'Español Latino';
    else if (/castellano/i.test(rawTitle)) langName = 'Español (Castellano)';
    else if (/espa[ñn]ol|spanish|\bspa\b/i.test(rawTitle)) langName = 'Español';
    else if (/portugu[eê]s|portuguese|\bpor\b/i.test(rawTitle)) langName = 'Portugués';
    else if (/franc[eé]s|french|\bfra\b|\bfre\b/i.test(rawTitle)) langName = 'Francés';
    else if (/italiano|italian|\bita\b/i.test(rawTitle)) langName = 'Italiano';
    else if (/alem[aá]n|german|\bdeu\b|\bger\b/i.test(rawTitle)) langName = 'Alemán';
    else if (/coreano|korean|\bkor\b/i.test(rawTitle)) langName = 'Coreano';
    else if (/chino|chinese|\bzho\b|\bchi\b/i.test(rawTitle)) langName = 'Chino';
    else if (/ruso|russian|\brus\b/i.test(rawTitle)) langName = 'Ruso';
  }
  if (langName && rawTitle) {
    if (/latino/i.test(rawTitle) && langName === 'Español') return 'Español Latino';
    if (/castellano/i.test(rawTitle) && langName === 'Español') return 'Español (Castellano)';
    return langName;
  }
  if (langName) return langName;
  if (rawTitle) return rawTitle;
  if (code && code !== 'und') return code.toUpperCase();
  return 'Pista ' + (idx + 1);
}
function parseAudioTracksFromStderr(stderr) {
  const text = String(stderr || '');
  let duration = 0;
  const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  if (durMatch) {
    duration = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
  }
  const lines = text.split(/\r?\n/);
  const audioTracks = [];
  let current = null;
  for (const line of lines) {
    const streamMatch = line.match(/^\s*Stream #0:(\d+)(?:\[[^\]]+\])?(?:\(([a-zA-Z0-9_-]+)\))?:\s*([A-Za-z]+):\s*([^\r\n]*)/);
    if (streamMatch) {
      const kind = streamMatch[3].toLowerCase();
      if (kind === 'audio') {
        const rest = streamMatch[4].trim();
        const codecMatch = rest.match(/^([a-zA-Z0-9_]+)/);
        current = {
          index: audioTracks.length,
          streamIndex: Number(streamMatch[1]),
          lang: (streamMatch[2] || '').toLowerCase(),
          codec: codecMatch ? codecMatch[1].toLowerCase() : '',
          title: ''
        };
        audioTracks.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (/^\s*(?:Output #|Stream mapping:|At least one output)/i.test(line)) {
      current = null;
      continue;
    }
    if (current) {
      const titleMatch = line.match(/^\s*title\s*:\s*(.+)$/i);
      if (titleMatch && !current.title) current.title = titleMatch[1].trim();
      const langMetaMatch = line.match(/^\s*language\s*:\s*(.+)$/i);
      if (langMetaMatch && !current.lang) current.lang = langMetaMatch[1].trim().toLowerCase();
    }
  }
  for (const trk of audioTracks) {
    trk.label = formatTrackLabel(trk.lang, trk.title, trk.index);
  }
  return { audioTracks, duration };
}
function ensureLocalBridge() {
  if (bridgeServer && bridgePort) return Promise.resolve(bridgePort);
  if (bridgeStarting) return bridgeStarting;
  bridgeStarting = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const id = String(req.url || '').split('?')[0].replace(/^\/+/, '');
      const entry = bridgeTargets.get(id);
      if (!entry || Date.now() > entry.expiresAt) {
        bridgeTargets.delete(id);
        res.writeHead(404);
        return res.end();
      }
      const method = (req.method === 'HEAD') ? 'HEAD' : 'GET';
      const fwdHeaders = {
        'User-Agent': 'Mozilla/5.0 (SmartTV; NetCast) AppleWebKit/534.34',
        Accept: '*/*'
      };
      if (req.headers && req.headers.range) fwdHeaders.Range = req.headers.range;
      let upReq = null, upRes = null, finished = false;
      const abortUpstream = () => {
        if (finished) return;
        finished = true;
        if (upRes) try { upRes.destroy(); } catch {}
        if (upReq) try { upReq.destroy(); } catch {}
      };
      res.on('close', () => {
        if (!res.writableFinished) abortUpstream();
      });
      const forward = (targetUrl, redirectsLeft, allowInsecureTls) => {
        if (finished || res.destroyed) return;
        let parsed;
        try {
          validUrl(targetUrl);
          parsed = new URL(targetUrl);
        } catch {
          if (!res.headersSent) res.writeHead(400);
          return res.end();
        }
        const ottApi = require('./ott-api');
        ottApi.assertSafeRemoteUrl(targetUrl).then(() => {
          if (finished || res.destroyed) return;
          const mod = parsed.protocol === 'https:' ? https : http;
          upReq = mod.request(targetUrl, {
            method,
            headers: fwdHeaders,
            lookup: ottApi.safeDnsLookup,
            rejectUnauthorized: !allowInsecureTls,
            timeout: 15000
          }, (upstream) => {
            upRes = upstream;
            if (upstream.statusCode >= 300 && upstream.statusCode < 400 && upstream.headers.location && redirectsLeft > 0) {
              const nextUrl = new URL(upstream.headers.location, targetUrl).toString();
              upstream.resume();
              return forward(nextUrl, redirectsLeft - 1, allowInsecureTls);
            }
            const outHeaders = {};
            for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
              if (upstream.headers[h] != null) outHeaders[h] = upstream.headers[h];
            }
            if (!res.headersSent) res.writeHead(upstream.statusCode || 200, outHeaders);
            if (method === 'HEAD') {
              finished = true;
              upstream.resume();
              return res.end();
            }
            upstream.on('error', () => { if (!res.writableEnded) try { res.end(); } catch {} });
            upstream.on('end', () => { finished = true; });
            upstream.pipe(res);
          });
          upReq.on('timeout', () => {
            try { upReq.destroy(new Error('Upstream timeout')); } catch {}
          });
          upReq.on('error', (err) => {
            const code = String((err && err.code) || '');
            if (!allowInsecureTls && process.env.STRICT_UPSTREAM_TLS !== '1' &&
                (code === 'CERT_HAS_EXPIRED' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'ERR_TLS_CERT_ALTNAME_INVALID')) {
              return forward(targetUrl, redirectsLeft, true);
            }
            if (!res.headersSent) res.writeHead(502);
            if (!res.writableEnded) try { res.end(); } catch {}
          });
          upReq.end();
        }).catch(() => {
          if (!res.headersSent) res.writeHead(403);
          if (!res.writableEnded) try { res.end(); } catch {}
        });
      };
      forward(entry.url, 5, false);
    });
    srv.on('error', (err) => {
      bridgeStarting = null;
      reject(err);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      bridgeServer = srv;
      bridgePort = addr && addr.port ? addr.port : 0;
      bridgeStarting = null;
      if (srv.unref) srv.unref();
      resolve(bridgePort);
    });
  });
  return bridgeStarting;
}
async function acquireBridgeUrl(targetUrl, ttlMs = 30000) {
  // M3U8 playlists contain relative segment URLs that FFmpeg must resolve against the upstream base URL.
  if (/\.m3u8(?:[?#]|$)/i.test(String(targetUrl || ''))) {
    return { url: targetUrl, release: () => {} };
  }
  const port = await ensureLocalBridge();
  const id = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  for (const [k, v] of bridgeTargets.entries()) {
    if (!v || now > v.expiresAt) bridgeTargets.delete(k);
  }
  bridgeTargets.set(id, { url: targetUrl, expiresAt: now + Math.max(5000, ttlMs) });
  return {
    url: 'http://127.0.0.1:' + port + '/' + id,
    release: () => { bridgeTargets.delete(id); }
  };
}
async function probeTracks(rawUrl) {
  const url = unwrapStreamUrl(rawUrl);
  validUrl(url);
  await require('./ott-api').assertSafeRemoteUrl(url);
  const cached = trackLists.get(url);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
    return { audioTracks: cached.audioTracks, duration: cached.duration };
  }
  if (trackProbes.has(url)) return trackProbes.get(url);
  const pending = (async () => {
    const releaseSlot = await acquireTrackProbeSlot(6000);
    const bridged = await acquireBridgeUrl(url, 15000);
    try {
      return await new Promise((resolve, reject) => {
        let stderr = '', timedOut = false;
        const startedAt = Date.now();
        const child = spawn(bin(), [
          '-hide_banner', '-nostdin', '-loglevel', 'info',
          '-rw_timeout', '8000000',
          '-protocol_whitelist', 'http,https,tcp,tls,crypto',
          '-analyzeduration', '3000000', '-probesize', '3000000',
          '-i', bridged.url
        ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 8000);
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
        child.on('error', () => { clearTimeout(timer); reject(new Error('Motor de análisis de audio no disponible')); });
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          const parsed = parseAudioTracksFromStderr(stderr);
          if (!parsed.audioTracks.length) {
            const diagnosticLines = stderr.split(/\r?\n/).filter(line =>
              /(?:error|failed|denied|HTTP error|invalid data|not found|timed out|TLS|SSL|protocol)/i.test(line)
            );
            const diagnostic = diagnosticLines.join(' ').replace(/https?:\/\/[^\s'"<>]+/gi, '[fuente]').slice(-500);
            if (timedOut) return reject(new Error('Tiempo agotado al consultar pistas de audio'));
            return reject(new Error(diagnostic || ('FFmpeg no encontró pistas de audio (código ' + code +
              ', señal ' + (signal || 'ninguna') + ', ' + (Date.now() - startedAt) + ' ms)')));
          }
          if (trackLists.size >= 500) trackLists.delete(trackLists.keys().next().value);
          trackLists.set(url, { audioTracks: parsed.audioTracks, duration: parsed.duration, ts: Date.now() });
          resolve(parsed);
        });
      });
    } finally {
      bridged.release();
      releaseSlot();
    }
  })().finally(() => trackProbes.delete(url));
  trackProbes.set(url, pending);
  return pending;
}
function streamAudioTrack(req, res, rawUrl, query = {}) {
  const url = unwrapStreamUrl(rawUrl);
  try { validUrl(url); } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(err.message);
  }
  const reqUrl = String(req.url || '');
  let outFormat = 'matroska';
  let contentType = 'video/x-matroska';
  let extraOutArgs = [];
  if (query.format === 'mpegts' || /\.ts(?:[?#]|$)/i.test(reqUrl)) {
    outFormat = 'mpegts';
    contentType = 'video/mp2t';
  } else if (query.format === 'mp4' || /\.mp4(?:[?#]|$)/i.test(url)) {
    outFormat = 'mp4';
    contentType = 'video/mp4';
    extraOutArgs = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof'];
  }
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Origin, Content-Type, Accept, User-Agent',
    'Content-Type': contentType,
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    return res.end();
  }
  require('./ott-api').assertSafeRemoteUrl(url).then(async () => {
    if (res.writableEnded || res.destroyed) return;
    const bridged = await acquireBridgeUrl(url, MAX_VOD_REMUX_MS);
    if (res.writableEnded || res.destroyed) {
      bridged.release();
      return;
    }
    const audioIdx = Math.max(0, parseInt(query.audioTrack, 10) || 0);
    const startSec = Math.max(0, Number(query.start) || 0);
    const ffArgs = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-rw_timeout', '15000000',
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-analyzeduration', '3000000', '-probesize', '3000000'
    ];
    if (startSec > 0) {
      // Video is stream-copied, so input seeking lands on the previous keyframe.
      // Keep the same pre-roll for the re-encoded audio instead of trimming it to
      // startSec; otherwise audio starts later than the copied video and drifts.
      ffArgs.push('-ss', String(startSec), '-noaccurate_seek');
    }
    ffArgs.push(
      '-i', bridged.url,
      '-map', '0:v:0',
      '-map', '0:a:' + audioIdx,
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000',
      '-max_muxing_queue_size', '1024',
      '-f', outFormat,
      ...extraOutArgs,
      'pipe:1'
    );
    const fallbackIp = String((req.headers && (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['user-agent'])) || 'default').split(',')[0].trim();
    const clientKey = String(query._clientKey || (query.deviceId ? ('dev:' + query.deviceId) : fallbackIp)).slice(0, 120);
    if (remuxProcs.has(clientKey)) {
      try { remuxProcs.get(clientKey).cleanup(); } catch {}
      remuxProcs.delete(clientKey);
    }
    const nowRemux = Date.now();
    for (const [k, procEntry] of remuxProcs.entries()) {
      if (!procEntry || procEntry.closed || (procEntry.child && procEntry.child.exitCode !== null) || (nowRemux - procEntry.lastActiveAt) > 90000) {
        try { if (procEntry && procEntry.cleanup) procEntry.cleanup(); } catch {}
        remuxProcs.delete(k);
      }
    }
    if (remuxProcs.size >= MAX_SESSIONS * 2) {
      bridged.release();
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end('Conversión de audio ocupada temporalmente');
    }
    const child = spawn(bin(), ffArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const procState = {
      child,
      closed: false,
      lastActiveAt: Date.now(),
      cleanup: null
    };
    const cleanup = () => {
      if (procState.closed) return;
      procState.closed = true;
      clearInterval(idleWatchdog);
      bridged.release();
      if (remuxProcs.get(clientKey) === procState) remuxProcs.delete(clientKey);
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    };
    procState.cleanup = cleanup;
    const idleWatchdog = setInterval(() => {
      if (Date.now() - procState.lastActiveAt > 90000) cleanup();
    }, 30000);
    if (idleWatchdog.unref) idleWatchdog.unref();
    remuxProcs.set(clientKey, procState);
    const maxLifeTimer = setTimeout(cleanup, MAX_VOD_REMUX_MS);
    if (maxLifeTimer.unref) maxLifeTimer.unref();
    req.on && req.on('close', () => { clearTimeout(maxLifeTimer); cleanup(); });
    res.on && res.on('close', () => { clearTimeout(maxLifeTimer); cleanup(); });
    res.writeHead(200, headers);
    child.stdout.on('data', () => { procState.lastActiveAt = Date.now(); });
    child.stdout.pipe(res);
    child.on('close', () => { clearTimeout(maxLifeTimer); cleanup(); });
    child.on('error', () => {
      clearTimeout(maxLifeTimer);
      cleanup();
      try { res.end(); } catch {}
    });
  }).catch((err) => {
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end(err.message || 'Invalid URL');
    }
  });
}
const MAX_SESSIONS = Math.max(1, Math.min(4, Number(process.env.ANDROID_AUDIO_MAX_SESSIONS) || 2));
const IDLE_MS = 45000, MAX_AGE_MS = 30 * 60 * 1000, MAX_VOD_REMUX_MS = 4 * 60 * 60 * 1000;
let runtimeReady;
let systemFfmpegAvailable;
const bin = () => {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  // Render's native Linux runtime includes FFmpeg. Prefer its distro build:
  // ffmpeg-static's Linux network stack can segfault while resolving HTTPS hosts.
  if (process.platform === 'linux') {
    if (systemFfmpegAvailable == null) {
      try {
        systemFfmpegAvailable = spawnSync('ffmpeg', ['-version'], {
          windowsHide: true, timeout: 3000, stdio: 'ignore'
        }).status === 0;
      } catch { systemFfmpegAvailable = false; }
    }
    if (systemFfmpegAvailable) return 'ffmpeg';
  }
  return require('ffmpeg-static');
};
const inputArgs = url => ['-hide_banner', '-nostdin', '-loglevel', 'info', '-rw_timeout', '8000000',
  '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-analyzeduration', '2000000', '-probesize', '2000000', '-i', url];
function validUrl(rawUrl) {
  const clean = unwrapStreamUrl(rawUrl);
  const parsed = new URL(clean);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Formato de señal no permitido');
  const ottApi = require('./ott-api');
  if (typeof ottApi.isBlockedInternalUrl === 'function' && ottApi.isBlockedInternalUrl(clean)) {
    throw new Error('Dirección de señal interna o privada no permitida');
  }
}
async function probe(rawUrl) {
  const url = unwrapStreamUrl(rawUrl);
  validUrl(url);
  await require('./ott-api').assertSafeRemoteUrl(url);
  const previous = codecs.get(url);
  if (previous && Date.now() - previous.ts < 10 * 60 * 1000) return previous.codec;
  if (probes.has(url)) return probes.get(url);
  if (probes.size >= 2) throw new Error('Comprobación de audio ocupada. Intenta nuevamente.');
  const pending = (async () => {
    const bridged = await acquireBridgeUrl(url, 15000);
    try {
      return await new Promise((resolve, reject) => {
        let stderr = '', timedOut = false;
        const child = spawn(bin(), inputArgs(bridged.url).concat(['-map', '0:a:0', '-c:a', 'copy', '-t', '0', '-f', 'null', '-']), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 8000);
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-32768); });
        child.on('error', () => { clearTimeout(timer); reject(new Error('Motor de conversión de audio no disponible')); });
        child.on('close', () => {
          clearTimeout(timer);
          const match = stderr.match(/Audio:\s*([a-z0-9_]+)/i);
          if (!match) return reject(new Error(timedOut ? 'La fuente no respondió al comprobar el audio' : 'No se pudo identificar el audio de la señal'));
          const codec = match[1].toLowerCase();
          if (codecs.size >= 256) codecs.delete(codecs.keys().next().value);
          codecs.set(url, { codec, ts: Date.now() }); resolve(codec);
        });
      });
    } finally {
      bridged.release();
    }
  })().finally(() => probes.delete(url));
  probes.set(url, pending);
  return pending;
}
function relayTransport(url, child, onError) {
  let request, response, closed = false;
  function close() {
    closed = true;
    if (response) response.destroy();
    if (request) request.destroy();
  }
  function fail(message) { if (!closed) { close(); onError(new Error(message)); } }
  function connect(target, redirects) {
    if (closed) return;
    const mod = new URL(target).protocol === 'https:' ? require('https') : require('http');
    const ottApi = require('./ott-api');
    request = mod.get(target, { lookup: ottApi.safeDnsLookup, headers:{'User-Agent':'Mozilla/5.0 (SmartTV; NetCast) AppleWebKit/534.34',Accept:'*/*'}}, res => {
      response = res;
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        const next = new URL(res.headers.location, target).toString();
        try { validUrl(next); } catch { res.destroy(); return fail('Redirección de señal no permitida'); }
        res.resume(); connect(next, redirects - 1); return;
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.destroy(); return fail('La fuente rechazó la conexión HTTP (' + res.statusCode + ')'); }
      res.on('error', () => fail('Se interrumpió la conexión con la fuente'));
      res.pipe(child.stdin);
    });
    request.setTimeout(12000, () => fail('La fuente no respondió al recibir la señal'));
    request.on('error', () => fail('No se pudo conectar con la fuente de la señal'));
  }
  child.stdin.on('error', () => {}); // Decoder exit can close the input before the HTTP socket.
  connect(url, 5);
  return { close };
}
async function dispose(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  if (session.input) session.input.close();
  if (session.child.exitCode === null) session.child.kill('SIGKILL');
  await fs.promises.rm(session.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
}
async function prepare(owner, rawUrl, forceHls = false) {
  const url = unwrapStreamUrl(rawUrl);
  validUrl(url);
  await require('./ott-api').assertSafeRemoteUrl(url);
  // Raw TS already requires packaging; FFmpeg discovers and converts its audio
  // in the same connection. A separate probe must not block live startup.
  const codec = forceHls ? 'auto' : await probe(url);
  const convertAudio = forceHls || ['mp2', 'aac_latm', 'ac3', 'eac3'].includes(codec);
  const relay = forceHls && !/(?:\.m3u8|\/playlist|\/chunks)/i.test(url);
  if (!convertAudio && !forceHls) return { transcoded: false, codec };
  for (const session of sessions.values()) if (session.owner === owner) await dispose(session.id);
  if (sessions.size >= MAX_SESSIONS) throw new Error('Conversión de audio ocupada. Intenta nuevamente.');
  const id = crypto.randomBytes(24).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamg-audio-'));
  const args = relay ? ['-hide_banner', '-nostdin', '-loglevel', 'info', '-analyzeduration', '6000000', '-probesize', '6000000', '-f', 'mpegts', '-i', 'pipe:0'] : inputArgs(url);
  const child = spawn(bin(), args.concat(['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy',
    ...(convertAudio ? ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k', '-ac', '2', '-ar', '48000'] : ['-c:a', 'copy']),
    '-max_muxing_queue_size', '1024', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '5',
    '-hls_flags', 'delete_segments+omit_endlist', '-hls_delete_threshold', '2',
    '-hls_segment_filename', path.join(dir, 'segment-%06d.ts'), path.join(dir, 'index.m3u8')]),
  { windowsHide: true, stdio: [relay ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-2400); });
  const session = { id, owner, url, dir, child, touched: Date.now(), created: Date.now(), failed: false };
  sessions.set(id, session);
  if (relay) session.input = relayTransport(url, child, error => {
    session.error = error.message; session.failed = true; dispose(id);
  });
  child.on('error', err => { console.warn('[AndroidAudio FFmpeg error]:', err.message); session.error = 'No se pudo preparar la señal compatible.'; session.failed = true; dispose(id); });
  child.on('close', (code, signal) => {
    if (!session.error) {
      const details = stderrTail.split('\n').map(line => line.trim())
        .filter(line => /error|failed|invalid|not found|impossible|could not|unable|permission/i.test(line))
        .slice(-4).join(' | ').replace(/https?:\/\/[^\s]+/g, '[fuente]').slice(-700);
      if (details) console.warn('[AndroidAudio FFmpeg exit ' + code + (signal ? ', ' + signal : '') + ']:', details);
      session.error = 'No se pudo preparar la señal compatible.';
    }
    session.failed = true; dispose(id);
  });
  session.ready = (async () => {
    const deadline = Date.now() + 16000;
    while (Date.now() < deadline && !session.failed) {
      try {
        const manifest = await fs.promises.readFile(path.join(dir, 'index.m3u8'), 'utf8');
        if (manifest.includes('#EXTINF:')) return;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await dispose(id);
    throw new Error(session.error || 'No se pudo preparar la señal compatible.');
  })();
  await session.ready;
  return { transcoded: true, codec, sessionId: id, url: '/api/ott/android-audio/' + id + '/index.m3u8' };
}
function stop(owner, id) {
  if (sessions.get(id)?.owner === owner) return dispose(id);
}
async function serve(req, res, pathname) {
  if (pathname === '/api/ott/android-audio/status') {
    if (runtimeReady == null) {
      runtimeReady = false;
      try { runtimeReady = require('node:child_process').spawnSync(bin(), ['-version'], { windowsHide: true, timeout: 3000, stdio: 'ignore' }).status === 0; } catch {}
    }
    res.writeHead(runtimeReady ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: runtimeReady, rawTsMode: 'http-relay-aac', startupDiagnostics: true })); return;
  }
  const match = pathname.match(/^\/api\/ott\/android-audio\/([a-f0-9]{48})\/(index\.m3u8|segment-\d{6,}\.ts)$/);
  const session = match && sessions.get(match[1]);
  if (!session || session.failed || Date.now() - session.created > MAX_AGE_MS) { res.writeHead(404); res.end(); return; }
  session.touched = Date.now();
  try {
    const data = await fs.promises.readFile(path.join(session.dir, match[2]));
    res.writeHead(200, { 'Content-Type': match[2].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      'Cache-Control': 'private, no-store', 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch { res.writeHead(404); res.end(); }
}
const reaper = setInterval(() => {
  for (const session of sessions.values()) {
    if (Date.now() - session.touched > IDLE_MS || Date.now() - session.created > MAX_AGE_MS) dispose(session.id);
    else fs.promises.readdir(session.dir).then(files => Promise.all(files.map(name => fs.promises.stat(path.join(session.dir, name)).catch(() => ({ size: 0 }))))).then(stats => {
      if (stats.reduce((sum, stat) => sum + stat.size, 0) > 96 * 1024 * 1024) dispose(session.id);
    }).catch(() => {});
  }
}, 5000);
reaper.unref();
module.exports = { prepare, stop, serve, probe, probeTracks, streamAudioTrack, parseAudioTracksFromStderr };
