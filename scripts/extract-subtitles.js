'use strict';
/**
 * Extractor automático de subtítulos SRT desde archivos MKV usando MKVToolNix.
 * Diseñado para correr en la PC del administrador (donde ya están los MKV locales),
 * dejando el .srt con el mismo nombre junto al .mkv para que Dropbox y AutoSync lo suban.
 *
 * Uso:
 *   node scripts/extract-subtitles.js "D:\...\Carpeta"
 *   node scripts/extract-subtitles.js "D:\...\Carpeta" --force
 *   node scripts/extract-subtitles.js "D:\...\TeamG Store" --watch
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_MKVTOOLNIX_DIR = 'C:\\Program Files\\MKVToolNix';
const MKVMERGE_EXE = process.env.MKVMERGE_PATH || path.join(DEFAULT_MKVTOOLNIX_DIR, 'mkvmerge.exe');
const MKVEXTRACT_EXE = process.env.MKVEXTRACT_PATH || path.join(DEFAULT_MKVTOOLNIX_DIR, 'mkvextract.exe');

const TEXT_SUB_CODECS = [
  { re: /subrip|srt/i, kind: 'srt', baseScore: 30 },
  { re: /webvtt|vtt/i, kind: 'vtt', baseScore: 25 },
  { re: /substationalpha|ass|ssa/i, kind: 'ass', baseScore: 15 },
  { re: /utf-8|text/i, kind: 'srt', baseScore: 10 }
];

function classifyTrackCodec(codec) {
  const c = String(codec || '');
  if (/pgs|hdmv|vobsub|dvd|dvb|bitmap/i.test(c)) return null;
  for (const entry of TEXT_SUB_CODECS) {
    if (entry.re.test(c)) return entry;
  }
  return null;
}

function scoreSubtitleTrack(track) {
  if (!track || track.type !== 'subtitles') return -Infinity;
  const codecInfo = classifyTrackCodec(track.codec);
  if (!codecInfo) return -Infinity;

  const props = track.properties || {};
  const lang = String(props.language || '').toLowerCase();
  const name = String(props.track_name || '').toLowerCase();
  const isForcedFlag = Boolean(props.forced_track);

  let score = codecInfo.baseScore;

  const isSpanish = /^(spa|es|lat|esp)$/.test(lang) ||
    /\b(espa[ñn]ol|latino|castellano|spanish|spa)\b/i.test(name);
  const isEnglish = /^(eng|en)$/.test(lang) || /\b(english|ingl[eé]s|eng)\b/i.test(name);

  if (isSpanish) score += 1000;
  else if (isEnglish) score += 100;
  else if (lang === 'und' || !lang) score += 50;
  else score -= 200;

  // Preferir siempre Latino / Español neutro sobre Castellano (usar Castellano solo si no hay otro)
  if (/\b(latino|lat|latam|américa|america|mexico|méxico|neutro)\b/i.test(name) || /(?:es-419|es-mx|lat)/i.test(lang)) score += 150;
  if (/\b(castellano|cast|espa[ñn]a|spain)\b/i.test(name) || /(?:es-es)/i.test(lang)) score -= 150;
  if (/\b(netflix|oficial|full|completa|completo)\b/i.test(name)) score += 30;

  // Evitar forzados / carteles si hay pista completa disponible
  if (isForcedFlag || /\b(forzado|forzados|forced|signs|songs|carteles|letreros)\b/i.test(name)) {
    score -= 400;
  }
  if (/\b(sdh|cc|hearing|comentarios|commentary)\b/i.test(name)) {
    score -= 80;
  }

  return score;
}

function pickBestSubtitleTrack(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const t of tracks) {
    const s = scoreSubtitleTrack(t);
    if (s > bestScore) {
      bestScore = s;
      best = t;
    }
  }
  if (!best || bestScore === -Infinity) return null;
  const props = best.properties || {};
  const lang = String(props.language || '').toLowerCase();
  const name = String(props.track_name || '').toLowerCase();
  const isSpanish = /^(spa|es|lat|esp)$/.test(lang) ||
    /\b(espa[ñn]ol|latino|castellano|spanish|spa)\b/i.test(name);
  if (!isSpanish && lang !== 'und' && lang !== '') {
    // Si no hay español, solo extraer si no hay otro idioma raro? Permitimos inglés como fallback o solo español:
    // Dejamos que extraiga inglés si no hay español, salvo que se pida --spanish-only.
  }
  return {
    track: best,
    score: bestScore,
    codecInfo: classifyTrackCodec(best.codec),
    isSpanish
  };
}

function assTimeToSrtTime(t) {
  // H:MM:SS.cc -> HH:MM:SS,mmm
  const m = String(t || '').trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return '00:00:00,000';
  const hh = m[1].padStart(2, '0');
  const mm = m[2];
  const ss = m[3];
  const frac = m[4].length === 2 ? m[4] + '0' : m[4].padEnd(3, '0').slice(0, 3);
  return `${hh}:${mm}:${ss},${frac}`;
}

function convertAssToSrt(assText) {
  const lines = String(assText || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const cues = [];
  for (const line of lines) {
    if (!/^Dialogue:/i.test(line)) continue;
    const body = line.replace(/^Dialogue:\s*/i, '');
    // Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text (10 fields, last may contain commas)
    const parts = [];
    let rest = body;
    for (let i = 0; i < 9; i++) {
      const idx = rest.indexOf(',');
      if (idx < 0) break;
      parts.push(rest.slice(0, idx));
      rest = rest.slice(idx + 1);
    }
    if (parts.length < 9) continue;
    const start = assTimeToSrtTime(parts[1]);
    const end = assTimeToSrtTime(parts[2]);
    const cleanText = rest
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/gi, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\h/g, ' ')
      .trim();
    if (!cleanText) continue;
    cues.push({ start, end, text: cleanText });
  }
  return cues.map((c, idx) => `${idx + 1}\n${c.start} --> ${c.end}\n${c.text}\n`).join('\n');
}

function companionSubtitleExists(mkvPath) {
  const dir = path.dirname(mkvPath);
  const stem = path.basename(mkvPath, path.extname(mkvPath));
  const candidates = [
    path.join(dir, stem + '.srt'),
    path.join(dir, stem + '.vtt'),
    path.join(dir, stem + '.es.srt'),
    path.join(dir, stem + '.spa.srt'),
    path.join(dir, stem + '.lat.srt')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 20) return c;
  }
  return '';
}

function isWindowsOnlineOnly(filePath) {
  if (process.platform !== 'win32') return false;
  const ps = `try { $a = [int](Get-Item -LiteralPath $env:TARGET_ITEM_PATH -ErrorAction Stop).Attributes; if (($a -band 0x441000) -ne 0) { '1' } else { '0' } } catch { '1' }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TARGET_ITEM_PATH: String(filePath || '') }
  });
  return String(r.stdout || '').trim() !== '0';
}

function listLocalMkvFilesWindows(targetPath) {
  const ps = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-ChildItem -LiteralPath $env:TARGET_SCAN_DIR -Recurse -File -Filter '*.mkv' -ErrorAction SilentlyContinue | Where-Object { (([int]$_.Attributes) -band 0x441000) -eq 0 } | ForEach-Object { $_.FullName }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, TARGET_SCAN_DIR: String(targetPath || '') }
  });
  if (r.status !== 0) return null;
  return String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function extractMkvSubtitle(mkvPath, options = {}) {
  const { force = false, spanishOnly = true } = options;
  if (!fs.existsSync(MKVMERGE_EXE) || !fs.existsSync(MKVEXTRACT_EXE)) {
    throw new Error(`MKVToolNix no encontrado en ${DEFAULT_MKVTOOLNIX_DIR}`);
  }
  if (isWindowsOnlineOnly(mkvPath)) {
    return { status: 'skipped_online_only', mkvPath };
  }
  if (!force) {
    const existing = companionSubtitleExists(mkvPath);
    if (existing) {
      return { status: 'skipped_exists', mkvPath, outPath: existing };
    }
  }

  const probe = spawnSync(MKVMERGE_EXE, ['-J', mkvPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (probe.status !== 0) {
    return { status: 'error', mkvPath, error: (probe.stderr || probe.stdout || 'mkvmerge failed').trim() };
  }

  let info;
  try {
    info = JSON.parse(probe.stdout);
  } catch (e) {
    return { status: 'error', mkvPath, error: 'JSON inválido de mkvmerge' };
  }

  const picked = pickBestSubtitleTrack(info.tracks || []);
  if (!picked) {
    return { status: 'no_text_subtitles', mkvPath };
  }
  if (spanishOnly && !picked.isSpanish) {
    return { status: 'no_spanish_subtitles', mkvPath, foundLang: (picked.track.properties && picked.track.properties.language) || 'und' };
  }

  const dir = path.dirname(mkvPath);
  const stem = path.basename(mkvPath, path.extname(mkvPath));
  const outExt = picked.codecInfo.kind === 'vtt' ? '.vtt' : '.srt';
  const finalOutPath = path.join(dir, stem + outExt);
  const tempOutPath = picked.codecInfo.kind === 'ass'
    ? path.join(dir, `${stem}.__tmp_extract.ass`)
    : finalOutPath;

  const extRes = spawnSync(MKVEXTRACT_EXE, ['tracks', mkvPath, `${picked.track.id}:${tempOutPath}`], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });

  if (extRes.status !== 0 || !fs.existsSync(tempOutPath)) {
    try { if (fs.existsSync(tempOutPath)) fs.unlinkSync(tempOutPath); } catch (_) {}
    return { status: 'error', mkvPath, error: (extRes.stderr || extRes.stdout || 'mkvextract failed').trim() };
  }

  if (picked.codecInfo.kind === 'ass') {
    const assRaw = fs.readFileSync(tempOutPath, 'utf8');
    const srtText = convertAssToSrt(assRaw);
    try { fs.unlinkSync(tempOutPath); } catch (_) {}
    if (!srtText.trim()) {
      return { status: 'error', mkvPath, error: 'Subtítulo ASS vacío tras conversión' };
    }
    fs.writeFileSync(finalOutPath, srtText, 'utf8');
  }

  const props = picked.track.properties || {};
  return {
    status: 'extracted',
    mkvPath,
    outPath: finalOutPath,
    trackId: picked.track.id,
    trackName: props.track_name || '',
    language: props.language || '',
    codec: picked.track.codec || ''
  };
}

function walkMkvFiles(targetPath) {
  const out = [];
  if (!fs.existsSync(targetPath)) return out;
  const st = fs.statSync(targetPath);
  if (st.isFile()) {
    if (/\.mkv$/i.test(targetPath) && !isWindowsOnlineOnly(targetPath)) out.push(targetPath);
    return out;
  }
  if (process.platform === 'win32') {
    const winList = listLocalMkvFilesWindows(targetPath);
    if (Array.isArray(winList)) return winList;
  }
  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(targetPath, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkMkvFiles(full));
    } else if (ent.isFile() && /\.mkv$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

function logBatchResult(f, res) {
  if (res.status === 'extracted') {
    console.log(`[OK] ${path.basename(f)} -> ${path.basename(res.outPath)} (Track ${res.trackId}: ${res.trackName || res.language})`);
  } else if (res.status === 'skipped_exists') {
    console.log(`[SKIP] ${path.basename(f)} (ya tiene ${path.basename(res.outPath)})`);
  } else if (res.status === 'skipped_online_only') {
    console.log(`[NUBE] ${path.basename(f)} (solo en línea, omitido sin descargar)`);
  } else if (res.status === 'no_text_subtitles' || res.status === 'no_spanish_subtitles') {
    console.log(`[SIN SUB ESP] ${path.basename(f)} (${res.status})`);
  } else {
    console.error(`[ERROR] ${path.basename(f)}: ${res.error}`);
  }
}

function runBatch(targetPath, options) {
  const files = walkMkvFiles(targetPath);
  const summary = { total: files.length, extracted: 0, skipped: 0, noSubs: 0, errors: 0, results: [] };
  for (const f of files) {
    const res = extractMkvSubtitle(f, options);
    summary.results.push(res);
    logBatchResult(f, res);
    if (res.status === 'extracted') summary.extracted++;
    else if (res.status === 'skipped_exists' || res.status === 'skipped_online_only') summary.skipped++;
    else if (res.status === 'no_text_subtitles' || res.status === 'no_spanish_subtitles') summary.noSubs++;
    else summary.errors++;
  }
  return summary;
}

function startWatcher(targetPath, options) {
  const pendingTimers = new Map();
  console.log(`\nVigilando en segundo plano (0% CPU, solo archivos locales): ${targetPath}`);
  fs.watch(targetPath, { recursive: true }, (_eventType, filename) => {
    if (!filename || !/\.mkv$/i.test(filename)) return;
    const fullPath = path.join(targetPath, filename);
    if (pendingTimers.has(fullPath)) clearTimeout(pendingTimers.get(fullPath));
    pendingTimers.set(fullPath, setTimeout(() => {
      pendingTimers.delete(fullPath);
      try {
        if (!fs.existsSync(fullPath)) return;
        const res = extractMkvSubtitle(fullPath, options);
        if (res.status !== 'skipped_exists' && res.status !== 'skipped_online_only') {
          logBatchResult(fullPath, res);
        }
      } catch (e) {
        console.error('[Watch error]', e.message);
      }
    }, 5000));
  });
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const allowAnyLang = args.includes('--any-lang');
  const watch = args.includes('--watch');
  const watchOnly = args.includes('--watch-only');
  const target = args.find(a => !a.startsWith('--'));
  if (!target) {
    console.error('Uso: node scripts/extract-subtitles.js "<carpeta_o_mkv>" [--force] [--any-lang] [--watch] [--watch-only]');
    process.exit(1);
  }
  const options = { force, spanishOnly: !allowAnyLang };
  if (!watchOnly) {
    const summary = runBatch(target, options);
    console.log(`\nResumen: ${summary.extracted} extraídos, ${summary.skipped} omitidos, ${summary.noSubs} sin subtítulo español, ${summary.errors} errores.`);
  }
  if (watch || watchOnly) {
    startWatcher(target, options);
  }
}

module.exports = {
  scoreSubtitleTrack,
  pickBestSubtitleTrack,
  convertAssToSrt,
  extractMkvSubtitle,
  walkMkvFiles
};
