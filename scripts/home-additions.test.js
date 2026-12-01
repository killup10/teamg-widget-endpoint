'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { summarizePlaylistAdditions } = require('../ott-api');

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
assert.equal(slCard.title, 'Solo Leveling · 2×6');
assert.equal(slCard.badge, 'NUEVO EP.');

const bearCard = summary.recentAdditions.find(x => x.name === 'The Bear');
assert.ok(bearCard, 'The Bear must appear grouped as 1 card');
assert.equal(bearCard.title, 'The Bear · T3 (+3 eps)');
assert.equal(bearCard.badge, '+3 EPS');

const movieCard = summary.recentAdditions.find(x => x.kind === 'movie');
assert.equal(movieCard.title, 'Gladiador II 4K');
assert.equal(movieCard.badge, '4K');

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

// Both rows render simultaneously on Home (Último contenido abierto + Recién agregado + quick filters Todo/Películas/Series/Anime)
ctx.renderHomeOverview(dom['content-area']);
let out = dom['content-area'].innerHTML;
assert.ok(!out.includes('✨'), 'Rendered HTML must never include sparkle emojis');
assert.ok(out.includes('home-overview dual-rows'), 'Dual-row layout class must activate when both recent and newly added exist');
assert.ok(out.includes('Último contenido abierto') && out.includes('Recién agregado'), 'Both rows must be visible simultaneously');
assert.ok(out.includes('<span class="home-switch-count">3</span>'), 'Must show unread count of 3');
assert.ok(out.includes('<div class="tile-new-ep-badge">NUEVO E6</div>'), 'Watched series behind latest episode must display NUEVO E6 badge');
assert.ok(out.includes('id="homeFilter0"') && out.includes('Todo'), 'Must render Todo filter pill');
assert.ok(out.includes('Películas') && out.includes('Series') && out.includes('Anime'), 'Must render Películas, Series and Anime quick filter pills');
assert.ok(out.includes('Solo Leveling · 2×6'), 'Must display grouped anime episode in Recién agregado row');
assert.ok(out.includes('The Bear · T3 (+3 eps)'), 'Must display grouped series season batch in Recién agregado row');
assert.ok(out.includes('Gladiador II 4K'), 'Must display newly added movie in Recién agregado row');

// Filtering by Películas keeps only movies in Recién agregado and clears unread count
ctx.setHomeNewFilter('movies', true);
out = dom['content-area'].innerHTML;
assert.ok(!out.includes('home-switch-count'), 'Unread count must clear after interacting with Recién agregado');
assert.ok(out.includes('Gladiador II 4K'), 'Movies filter must show newly added movie');
assert.ok(!out.includes('The Bear · T3 (+3 eps)'), 'Movies filter must hide series');

// Filtering by Anime keeps only anime in Recién agregado
ctx.setHomeNewFilter('anime', true);
out = dom['content-area'].innerHTML;
assert.ok(out.includes('Solo Leveling · 2×6'), 'Anime filter must show newly added anime');
assert.ok(!out.includes('Gladiador II 4K'), 'Anime filter must hide movies');
ctx.setHomeNewFilter('all', false);

// Bottom tab badges (+1, +2) clear per folder when entering that playlist
assert.equal(ctx.getPlAdditionsBadge(playlists[0]), '+1');
assert.equal(ctx.getPlAdditionsBadge(playlists[1]), '+2');
ctx.markPlaylistAdditionsSeen(playlists[0]);
assert.equal(ctx.getPlAdditionsBadge(playlists[0]), '', 'Entering Anime playlist clears its +1 badge');
assert.equal(ctx.getPlAdditionsBadge(playlists[1]), '+2', 'Unvisited playlist keeps its +2 badge');

// New client with empty watch history sees Recién agregado directly with quick filters instead of empty placeholder
mockState.recentContent = [];
ctx.renderHomeOverview(dom['content-area']);
out = dom['content-area'].innerHTML;
assert.ok(out.includes('Recién agregado'), 'New client without history sees Recién agregado directly');
assert.ok(out.includes('Gladiador II 4K'));

console.log('Home additions grouping, smart episode badges, folder badges and no-emoji rules verified.');
