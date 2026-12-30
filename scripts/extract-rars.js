'use strict';
/**
 * Extractor automático de archivos RAR / multi-parte en Windows usando WinRAR (UnRAR.exe).
 * - Solo procesa archivos locales (nunca descarga archivos "Solo en línea" de Dropbox).
 * - Espera a que el archivo termine de descargarse (tamaño estable y sin bloqueo).
 * - Soporta .rar simples y multi-parte (.part1.rar / .part01.rar / .r00).
 * - Tras extraer con éxito (exit code 0), elimina el .rar (y sus partes) para no duplicar espacio en Dropbox.
 *
 * Uso:
 *   node scripts/extract-rars.js "D:\Argentina01\argentina01 Dropbox\TeamG Store" --watch-only
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const UNRAR_EXE = process.env.UNRAR_PATH || 'C:\\Program Files\\WinRAR\\UnRAR.exe';
const SEVENZ_EXE = process.env.SEVENZ_PATH || 'C:\\Program Files\\7-Zip\\7z.exe';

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

function classifyRarVolume(filename) {
  const name = path.basename(String(filename || ''));
  const partMatch = name.match(/^(.*)\.part(\d+)\.rar$/i);
  if (partMatch) {
    const partNum = parseInt(partMatch[2], 10);
    return {
      isArchive: true,
      isFirstVolume: partNum === 1,
      baseStem: partMatch[1],
      kind: 'multipart_rar',
      partNum
    };
  }
  if (/\.rar$/i.test(name)) {
    return {
      isArchive: true,
      isFirstVolume: true,
      baseStem: name.replace(/\.rar$/i, ''),
      kind: 'single_rar',
      partNum: 1
    };
  }
  return { isArchive: false, isFirstVolume: false, baseStem: '', kind: '', partNum: 0 };
}

function findMatchingVolumesInDir(dir, firstVolumeFilename) {
  const info = classifyRarVolume(firstVolumeFilename);
  if (!info.isArchive) return [];
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir);
  if (info.kind === 'multipart_rar') {
    const escBase = info.baseStem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escBase}\\.part\\d+\\.rar$`, 'i');
    return entries.filter(n => re.test(n)).map(n => path.join(dir, n));
  }
  // Also collect old-style .r00, .r01, ... if present next to .rar
  const escBase = info.baseStem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const oldRe = new RegExp(`^${escBase}\\.(?:rar|r\\d{2,3})$`, 'i');
  return entries.filter(n => oldRe.test(n)).map(n => path.join(dir, n));
}

function isFileUnlockedAndStable(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const st1 = fs.statSync(filePath);
    if (st1.size < 100) return false;
    const fd = fs.openSync(filePath, 'r');
    fs.closeSync(fd);
    return true;
  } catch (_) {
    return false;
  }
}

function extractArchiveFile(archivePath, options = {}) {
  const { deleteOnSuccess = true } = options;
  if (!fs.existsSync(archivePath)) return { status: 'missing', archivePath };
  if (isWindowsOnlineOnly(archivePath)) return { status: 'skipped_online_only', archivePath };

  const info = classifyRarVolume(archivePath);
  if (!info.isArchive) return { status: 'not_archive', archivePath };
  if (!info.isFirstVolume) return { status: 'skipped_secondary_part', archivePath };

  const dir = path.dirname(archivePath);
  const volumes = findMatchingVolumesInDir(dir, path.basename(archivePath));
  for (const v of volumes) {
    if (isWindowsOnlineOnly(v)) return { status: 'skipped_online_only', archivePath: v };
    if (!isFileUnlockedAndStable(v)) return { status: 'busy_downloading', archivePath: v };
  }

  let res;
  if (fs.existsSync(UNRAR_EXE)) {
    // e = extract to current dir without nested folders, -y = assume yes, -o+ = overwrite, -p- = do not query password
    res = spawnSync(UNRAR_EXE, ['e', '-y', '-o+', '-p-', archivePath, dir + path.sep], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
  } else if (fs.existsSync(SEVENZ_EXE)) {
    res = spawnSync(SEVENZ_EXE, ['e', '-y', `-o${dir}`, '-p-', archivePath], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
  } else {
    return { status: 'error', archivePath, error: 'No se encontró UnRAR.exe ni 7z.exe' };
  }

  if (res.status !== 0) {
    return {
      status: 'error',
      archivePath,
      error: (res.stderr || res.stdout || `Exit code ${res.status}`).trim().slice(0, 300)
    };
  }

  if (deleteOnSuccess) {
    for (const v of volumes) {
      try {
        if (fs.existsSync(v)) fs.unlinkSync(v);
      } catch (e) {
        console.warn('[WARN] No se pudo borrar:', v, e.message);
      }
    }
  }
  return { status: 'extracted', archivePath, removedVolumes: deleteOnSuccess ? volumes.length : 0 };
}

function startRarWatcher(targetPath, options = {}) {
  const pendingTimers = new Map();
  const activeSet = new Set();

  function scheduleCheck(fullPath, delayMs = 6000) {
    if (!/\.rar$/i.test(fullPath)) return;
    const dir = path.dirname(fullPath);
    const info = classifyRarVolume(fullPath);
    // If a secondary part (.part2.rar) finishes downloading, re-check .part1.rar in the same dir
    let targetVol = fullPath;
    if (info.kind === 'multipart_rar' && !info.isFirstVolume) {
      const part1 = fs.existsSync(dir)
        ? fs.readdirSync(dir).find(n => {
            const c = classifyRarVolume(n);
            return c.kind === 'multipart_rar' && c.isFirstVolume && c.baseStem.toLowerCase() === info.baseStem.toLowerCase();
          })
        : '';
      if (!part1) return;
      targetVol = path.join(dir, part1);
    }

    if (pendingTimers.has(targetVol)) clearTimeout(pendingTimers.get(targetVol));
    pendingTimers.set(targetVol, setTimeout(() => {
      pendingTimers.delete(targetVol);
      if (activeSet.has(targetVol) || !fs.existsSync(targetVol)) return;
      activeSet.add(targetVol);
      try {
        const res = extractArchiveFile(targetVol, options);
        if (res.status === 'busy_downloading') {
          scheduleCheck(targetVol, 8000);
        } else if (res.status === 'extracted') {
          console.log(`[RAR OK] ${path.basename(targetVol)} extraído y limpiado (${res.removedVolumes} archivo(s)).`);
        } else if (res.status === 'error') {
          console.error(`[RAR ERROR] ${path.basename(targetVol)}: ${res.error}`);
        }
      } finally {
        activeSet.delete(targetVol);
      }
    }, delayMs));
  }

  console.log(`Vigilando RARs en segundo plano (solo archivos locales): ${targetPath}`);
  fs.watch(targetPath, { recursive: true }, (_ev, filename) => {
    if (!filename || !/\.rar$/i.test(filename)) return;
    scheduleCheck(path.join(targetPath, filename), 6000);
  });
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const keepRar = args.includes('--keep');
  const watchOnly = args.includes('--watch-only');
  const target = args.find(a => !a.startsWith('--'));
  if (!target) {
    console.error('Uso: node scripts/extract-rars.js "<carpeta>" [--keep] [--watch-only]');
    process.exit(1);
  }
  const options = { deleteOnSuccess: !keepRar };
  if (watchOnly) {
    startRarWatcher(target, options);
  } else {
    console.log('Iniciando modo vigilante RAR en:', target);
    startRarWatcher(target, options);
  }
}

module.exports = {
  classifyRarVolume,
  findMatchingVolumesInDir,
  extractArchiveFile
};
