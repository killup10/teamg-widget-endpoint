'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('ott/index.html', 'utf8');

// 1. Verify playlist cache TTL is 15 min (not 6h), prefetch has timeout, and Dropbox fallback signs proxy auth.
assert.ok(html.includes('var PLAYLIST_CLIENT_CACHE_TTL_MS = 900000;'), 'Playlist client cache TTL must be 15 minutes');
assert.ok(!html.includes('nowTime - cached.time < 21600000'), 'Must not keep 6-hour stale playlist cache');
assert.ok(html.includes('var prefetchFresh = state._prefetchStartedAt && (nowTime - state._prefetchStartedAt < 15000);'), 'Must never adopt a stale prefetch XHR older than 15s');
assert.ok(html.includes('state._prefetchTimeoutTimer = pfTimer;'), 'Background prefetch must enforce a timeout');
if (html.includes('isDropboxMediaUrl(streamUrl)')) {
  assert.ok(html.includes('if (typeof appendOttProxyAuth === \'function\') dbxProxyUrl = appendOttProxyAuth(dbxProxyUrl);'), 'Dropbox proxy fallback must attach OTT proxy auth');
}

// 2. Execute recoverPlayback() in a VM to verify: attempt 2 refreshes playlist URL, and attempt > 4 stops the loop!
const recStart = html.indexOf('function refreshRecoveryItemUrl(');
const recEnd = html.indexOf('function monitorPlaybackRecovery(', recStart);
assert.ok(recStart > 0 && recEnd > recStart, 'Must locate refreshRecoveryItemUrl and recoverPlayback');
const recSlice = html.slice(recStart, recEnd);

let scheduledFn = null;
let tuningHidden = 0;
let bufferingState = null;
let lastToast = '';
let playedUrls = [];
let xhrUrls = [];

class MockXHR {
  open(method, url) { this.url = url; xhrUrls.push(url); }
  send() {
    this.readyState = 4;
    this.status = 200;
    this.responseText = '#EXTM3U\n#EXTINF:-1,Pelicula Demo\nhttps://cdn.fresh.example/movie_new_token.mp4\n';
    if (this.onreadystatechange) this.onreadystatechange();
  }
  abort() {}
}

const item = { id: 'm1', name: 'Pelicula Demo', group: 'Cine', url: 'https://cdn.old.example/expired.mp4' };
const ctx = {
  API_BASE: '',
  XMLHttpRequest: MockXHR,
  setTimeout: (fn) => { scheduledFn = fn; return 1; },
  clearTimeout: () => {},
  state: {
    screen: 'player',
    recoveryItem: item,
    recoveryTimer: null,
    recoveryAttempts: 0,
    recoveryVod: true,
    recoveryPosition: 120,
    currentPlaylist: { id: 'pl_cine', name: 'Cine 2026' },
    auth: { token: 'tok123', deviceId: 'dev123' },
    _playlistCache: {}
  },
  isMusicPlaying: () => false,
  failMusicPlayback: () => {},
  hideTuning: () => { tuningHidden++; },
  setBuffering: (v) => { bufferingState = v; },
  showToast: (m) => { lastToast = m; },
  parseM3U: () => [{ id: 'm1', name: 'Pelicula Demo', group: 'Cine', url: 'https://cdn.fresh.example/movie_new_token.mp4' }],
  aggregateSeriesList: (arr) => arr,
  extractGroupsFromChannels: () => ['Cine'],
  playItem: (it) => { playedUrls.push(it.url); }
};

vm.createContext(ctx);
vm.runInContext(recSlice, ctx);

// Attempt 1: retries existing URL
ctx.recoverPlayback();
assert.equal(ctx.state.recoveryAttempts, 1);
assert.equal(bufferingState, true);
assert.ok(scheduledFn);
scheduledFn();
assert.equal(playedUrls[0], 'https://cdn.old.example/expired.mp4');

// Attempt 2: refreshes playlist with &_cb= and replays with fresh URL
scheduledFn = null;
ctx.recoverPlayback();
assert.equal(ctx.state.recoveryAttempts, 2);
scheduledFn();
assert.equal(xhrUrls.length, 1, 'Attempt 2 must fetch fresh playlist');
assert.ok(xhrUrls[0].includes('&_cb='), 'Fresh playlist request must include cache-buster');
assert.equal(playedUrls[1], 'https://cdn.fresh.example/movie_new_token.mp4', 'Must replay with updated fresh stream URL');

// Attempts 3 and 4
for (let a = 3; a <= 4; a++) {
  scheduledFn = null;
  ctx.recoverPlayback();
  assert.equal(ctx.state.recoveryAttempts, a);
  assert.ok(scheduledFn);
  scheduledFn();
}

// Attempt 5 (> MAX_RECOVERY_ATTEMPTS=4): MUST stop the infinite loop!
scheduledFn = null;
tuningHidden = 0;
ctx.recoverPlayback();
assert.equal(scheduledFn, null, 'Must NOT schedule another retry after 4 attempts');
assert.equal(bufferingState, false, 'Must turn off buffering indicator when stopping loop');
assert.equal(tuningHidden, 1, 'Must hide tuning overlay when stopping loop');
assert.ok(/No se pudo conectar/i.test(lastToast), 'Must show clear error toast to user');

console.log('AFK cache expiry, prefetch timeout, URL refresh and bounded playback recovery verified.');
