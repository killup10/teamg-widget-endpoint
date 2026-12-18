'use strict';
const fs = require('fs');
const path = require('path');

if (!process.env.MONGODB_URI) {
  const envPath = path.resolve(__dirname, '..', '..', 'iptv-backend', '.env');
  if (fs.existsSync(envPath)) {
    const env = fs.readFileSync(envPath, 'utf8');
    const m = env.match(/MONGO_URI=(.+)/);
    if (m) process.env.MONGODB_URI = m[1].trim();
  }
}

const ottApi = require('../ott-api');
const intervalMs = Math.max(30000, Number(process.env.DROPBOX_AUTOSYNC_MS) || 60000);

async function tick() {
  try {
    const res = await ottApi.runDropboxAutoSyncTick();
    if (res && (res.moviesPublished || res.episodesPublished || res.initializedBaseline)) {
      console.log(`[${new Date().toISOString()}] AutoSync:`, JSON.stringify(res));
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] AutoSync error:`, err && err.message || err);
  }
}

console.log(`[TeamG Dropbox AutoSync] Vigilando cambios nuevos cada ${Math.round(intervalMs / 1000)}s...`);
tick();
setInterval(tick, intervalMs);
