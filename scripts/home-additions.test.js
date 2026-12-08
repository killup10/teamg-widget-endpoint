'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { summarizePlaylistAdditions, normalizeRecentAdditionItem } = require('../ott-api');

const html = fs.readFileSync('ott/index.html', 'utf8');

// 1. Backend grouping: episodes collapse into 1 card per series/anime; adult & trailers excluded; no sparkles.
const nowIso = new Date().toISOString();
const yesterdayIso = new Date(Date.now() - 86400000).toISOString();
const oldIso = new Date(Date.now() - 12 * 86400000).toISOString();

const channels = [
  { id: 'c1', name: 'Gladiador II 4K', group: 'Estrenos', url: 'https://cdn/gladiador2.mp4', logo: 'https://img/g2.jpg', addedAt: nowIso },
  { id: 'c2', name: 'Tráiler: Gladiador II', group: 'Estrenos', url: 'https://cdn/trailer.mp4', addedAt: nowIso },
  { id: 'c3', name: 'Película Adultos', group: '18+ Adultos', adult: true, url: 'https://cdn/x.mp4', addedAt: nowIso },
  { id: 'c4', name: 'Solo Leveling T2 E5', group: 'Solo Leveling', seriesLogo: 'https://img/sl.jpg', url: 'https://cdn/sl205.mkv', addedAt: oldIso },
  { id: 'c5', name: 'Solo Leveling T2 E6', group: 'Solo Leveling', seriesLogo: 'https://img/sl.jpg', url: 'https://cdn/sl206.mkv', addedAt: nowIso },
  { id: 'c6', name: 'The Bear T3 E1', group: 'The Bear', seriesPoster: 'https://img/bear.jpg', url: 'https://cdn/b301.mkv', addedAt: yesterdayIso },
  { id: 'c7', name: 'The Bear T3 E2', group: 'The Bear', seriesPoster: 'https://img/bear.jpg', url: 'https://cdn/b302.mkv', addedAt: yesterdayIso },
  { id: 'c8', name: 'The Bear T3 E3', group: 'The Bear', seriesPoster: 'https://img/bear.jpg', url: 'https://cdn/b303.mkv', addedAt: yesterdayIso }
];

const summary = summarizePlaylistAdditions(channels, 'Series y Cine 2026', Date.now());
assert.equal(summary.recentAdditions.length, 3, 'Must collapse 3 The Bear episodes into 1 card, skip old ep, skip trailer and skip adult');

const slCard = summary.recentAdditions.find(x => x.name === 'Solo Leveling');
assert.ok(slCard, 'Solo Leveling must appear in recentAdditions');
assert.equal(slCard.title, 'Solo Leveling · T2 E6');
assert.equal(slCard.badge, 'T2 E6');

const bearCard = summary.recentAdditions.find(x => x.name === 'The Bear');
assert.ok(bearCard, 'The Bear must appear grouped as 1 card');
assert.equal(bearCard.title, 'The Bear · T3 E1-E3');
assert.equal(bearCard.badge, 'T3 E1-E3');
assert.equal(bearCard.episodeFrom, 1);

const movieCard = summary.recentAdditions.find(x => x.kind === 'movie');
assert.equal(movieCard.title, 'Gladiador II 4K');
assert.equal(movieCard.badge, '4K');

// Legacy MongoDB stored series items (with +3 EPS / TEMPORADA) upgrade cleanly to exact T# E#
const legacySeries = normalizeRecentAdditionItem({
  kind: 'series',
  seriesId: 'series_sshp',
  name: 'Sin senos sí hay paraíso',
  title: 'Sin senos sí hay paraíso · T4 (+3 eps)',
  season: 4,
  episode: 5,
  addedCount: 3,
  badge: '+3 EPS',
  addedAt: nowIso
});
assert.equal(legacySeries.title, 'Sin senos sí hay paraíso · T4 E5');
assert.equal(legacySeries.badge, 'T4 E5');

assert.equal(summary.seriesLatest.find(x => x.id === slCard.seriesId).e, 6);

// Live TV lists ignore live .ts/.m3u8 channels so resyncs do not flood Home.
const liveSummary = summarizePlaylistAdditions([
  { id: 'l1', name: 'ESPN HD', group: 'Deportes', url: 'https://live/espn.m3u8', addedAt: nowIso }
], 'TV en Vivo GPlay', Date.now());
assert.equal(liveSummary.recentAdditions.length, 0, 'Live TV channels must not flood recentAdditions');

// 2. Frontend Home rendering: Option 1 + 3 without any sparkle emojis.
const startIdx = html.indexOf('function renderHomeOverview(area)');
const endIdx = html.indexOf('function restorePlaylistSurface()', startIdx);
const homeSlice = html.slice(startIdx, endIdx);
assert.ok(!homeSlice.includes('✨'), 'Home additions UI must not contain sparkle emojis');

const storage = {};
const dom = {};
const playlists = [
  {
    id: 'pl_anime',
    name: 'Anime',
    recentAdditions: [slCard],
    seriesLatest: summary.seriesLatest
  },
  {
    id: 'pl_series',
    name: 'Series y Cine',
    recentAdditions: [movieCard, bearCard],
    seriesLatest: summary.seriesLatest
  }
];

const mockState = {
  auth: { login: 'cliente_demo', deviceId: 'lg_tv_1' },
  playlists,
  recentContent: [
    { playlistId: 'pl_anime', title: 'Solo Leveling', logo: 'https://img/sl.jpg', seriesId: slCard.seriesId, season: 2, episode: 5 }
  ]
};

const ctx = {
  state: mockState,
  localStorage: {
    getItem: k => Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null,
    setItem: (k, v) => { storage[k] = String(v); }
  },
  escapeHtml: s => String(s || ''),
  resolveIconUrl: s => s,
  visiblePlaylists: () => playlists,
  getPlColor: () => '',
  getPlBadge: () => '',
  isHalloweenPl: () => false,
  getSeriesProgress: () => null,
  updateMainFocus: () => {},
  openRecentContent: () => {},
  loadPlaylistContent: pl => { ctx.loadedPl = pl; },
  $: id => dom[id] || (dom[id] = { style: {} })
};
dom['content-area'] = { innerHTML: '', style: {} };

vm.createContext(ctx);
vm.runInContext(homeSlice, ctx);

assert.ok(html.includes('.home-overview .home-preview-card { width: 24.4%; margin: 0 0.3%; height: 33.2vh; }'), 'Home preview cards must use 24.4% width (4-up widescreen)');
assert.ok(html.includes('.home-overview .home-preview-card .tile-thumb { height: 24.1vh; }'), 'Home preview thumbs must use exact 16:9 24.1vh height matching 24.4% width');

// Verify fitChannelImage NEVER stretches a 16:9 horizontal image inside a non-16:9 squareish box
const fitCtx = { window: {} };
vm.createContext(fitCtx);
vm.runInContext(html.slice(html.indexOf('function fitTvImage('), html.indexOf('function escapeHtml')), fitCtx);
const sqThumb = { className: 'tile-thumb', clientWidth: 312, clientHeight: 300, parentNode: { className: 'tile-item home-preview-card' } };
const img169InSquare = { parentNode: sqThumb, naturalWidth: 1280, naturalHeight: 720, style: {} };
fitCtx.fitChannelImage(img169InSquare);
assert.notEqual(img169InSquare.style.height, '100%', '16:9 horizontal image must NEVER vertically stretch inside a 312x300 box');
assert.equal(img169InSquare.style.width, '312px');
assert.equal(img169InSquare.style.height, '176px');

const wideThumb = { className: 'tile-thumb', clientWidth: 464, clientHeight: 261, parentNode: { className: 'tile-item home-preview-card' } };
const img169InWide = { parentNode: wideThumb, naturalWidth: 1280, naturalHeight: 720, style: {} };
fitCtx.fitChannelImage(img169InWide);
assert.equal(img169InWide.style.width, '100%', '16:9 horizontal image inside exact 16:9 464x261 box fills 100% cleanly');
assert.equal(img169InWide.style.height, '100%');

// Duplicate HD + 4K editions across different playlists collapse into 1 single card (preferring 4K)
playlists.push({
  id: 'pl_cine2026',
  name: 'Cine 2026',
  recentAdditions: [
    { id: 'dup_hd', name: 'Gladiador II (2024)', title: 'Gladiador II (2024)', url: 'https://cdn/gladiador2_hd.mp4', badge: 'NUEVO', addedAt: nowIso }
  ]
});
mockState.recentContent.push(
  { playlistId: 'pl_premium', id: 'b4k', name: 'La caída de la ballena 4K', title: 'La caída de la ballena 4K', url: 'https://cdn/ballena4k.mkv', logo: 'https://img/b.jpg' },
  { playlistId: 'pl_cine2026', id: 'bhd', name: 'La caída de la ballena (2026)', title: 'La caída de la ballena (2026)', url: 'https://cdn/ballenahd.mp4', logo: 'https://img/b.jpg' }
);

// Default mode shows watched items (deduplicated) + clean switch + NUEVO E6 smart badge + unread count (3 unique)
ctx.renderHomeOverview(dom['content-area']);
let out = dom['content-area'].innerHTML;
assert.ok(!out.includes('✨'), 'Rendered HTML must never include sparkle emojis');
assert.equal(mockState.recentContent.filter(x => /ballena/i.test(x.title)).length, 1, 'Duplicate HD/4K movie in recentContent must collapse to 1 entry');
assert.ok(out.includes('id="homeSwitchRecent"'), 'Must render Recent switch button');
assert.ok(out.includes('id="homeSwitchNew"'), 'Must render Recién agregado switch button');
assert.ok(out.includes('<span class="home-switch-count">3</span>'), 'Must show unread count of 3 unique titles');
assert.ok(out.includes('<div class="tile-new-ep-badge">NUEVO E6</div>'), 'Watched series behind latest episode must display NUEVO E6 badge');

// Switching to Recién agregado swaps to clean 6-card row, prefers 4K edition without duplicating HD, and clears unread count
ctx.setHomeRowMode('new', true);
out = dom['content-area'].innerHTML;
assert.ok(!out.includes('home-switch-count'), 'Unread count must clear after opening Recién agregado');
assert.ok(out.includes('Solo Leveling · T2 E6'), 'Must display exact added anime episode T2 E6');
assert.ok(out.includes('The Bear · T3 E1-E3'), 'Must display exact added series episode range T3 E1-E3');
assert.ok(out.includes('Gladiador II 4K'), 'Must display 4K edition of newly added movie');
assert.ok(!out.includes('Gladiador II (2024)'), 'Must NOT duplicate HD edition when 4K edition is already shown');

// Bottom tab badges (+1, +2) clear per folder when entering that playlist
assert.equal(ctx.getPlAdditionsBadge(playlists[0]), '+1');
assert.equal(ctx.getPlAdditionsBadge(playlists[1]), '+2');
ctx.markPlaylistAdditionsSeen(playlists[0]);
assert.equal(ctx.getPlAdditionsBadge(playlists[0]), '', 'Entering Anime playlist clears its +1 badge');
assert.equal(ctx.getPlAdditionsBadge(playlists[1]), '+2', 'Unvisited playlist keeps its +2 badge');

// New client with empty watch history sees Recién agregado directly instead of empty placeholder
mockState.recentContent = [];
mockState.homeRowMode = 'recent';
ctx.renderHomeOverview(dom['content-area']);
out = dom['content-area'].innerHTML;
assert.ok(out.includes('<h2>Recién agregado</h2>'), 'New client without history sees Recién agregado directly');
assert.ok(out.includes('Gladiador II 4K'));

// 3. Adding 15 movies in one playlist preserves all 15 in backend & Home (up to 24), ordered strictly newest-first
const manyMovies = [];
for (let m = 1; m <= 15; m++) {
  manyMovies.push({
    id: 'm_' + m,
    name: 'Estreno Numero ' + m,
    group: 'Estrenos',
    url: 'https://cdn/movie_' + m + '.mp4',
    addedAt: new Date(Date.now() - (16 - m) * 60000).toISOString()
  });
}
const manySummary = summarizePlaylistAdditions(manyMovies, 'Cine 2026', Date.now());
assert.equal(manySummary.recentAdditions.length, 15, 'Backend must keep all 15 newly added movies (cap is 25 per playlist)');
playlists.push({ id: 'pl_many', name: 'Cine Masivo', recentAdditions: manySummary.recentAdditions });
const collectedMany = ctx.collectHomeAdditions();
assert.ok(collectedMany.display.length >= 18, 'Home Recién agregado must display all 18 items (up to 24), not cut off at 8');
const idx15 = collectedMany.display.findIndex(x => x.title === 'Estreno Numero 15');
const idx1 = collectedMany.display.findIndex(x => x.title === 'Estreno Numero 1');
assert.ok(idx15 >= 0 && idx1 > idx15, 'Strict newest-first ordering must put Estreno Numero 15 before Estreno Numero 1');

// 4. Verify Home startup performance optimizations: lazy data-src past card 6, instant feed cache & deferred prefetch
const manyWithLogos = manyMovies.map(m => ({ ...m, logo: 'https://img/' + m.id + '.jpg' }));
playlists[playlists.length - 1].recentAdditions = manyWithLogos;
mockState.homeRowMode = 'new';
ctx.renderHomeOverview(dom['content-area']);
const lazyOut = dom['content-area'].innerHTML;
assert.ok(lazyOut.includes('id="recentContent0"') && lazyOut.includes('<img src="'), 'First 6 visible Home cards must load images immediately');
assert.ok(lazyOut.includes('<img data-src="'), 'Off-screen Home cards (index >= 6) must lazy-load via data-src on scroll');
assert.ok(html.includes('function saveFeedCacheSnapshot(') && html.includes('function loadFeedCacheSnapshot('), 'Must support instant Home boot from localStorage snapshot');
assert.ok(html.includes('state._prefetchTimer = setTimeout(runNext, 2500);'), 'Must defer background M3U prefetch on boot');

console.log('Home additions grouping, smart episode badges, folder badges and no-emoji rules verified.');
