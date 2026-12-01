'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('ott/index.html', 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add: c => set.add(c),
    remove: c => set.delete(c),
    contains: c => set.has(c),
    _set: set
  };
}

function makeEl(id) {
  return {
    id,
    style: {},
    children: [],
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 600,
    scrollHeight: 600,
    clientWidth: 1200,
    scrollWidth: 1200,
    offsetTop: 0,
    offsetLeft: 0,
    offsetHeight: 100,
    offsetWidth: 180,
    innerHTML: '',
    textContent: '',
    classList: makeClassList(),
    appendChild(child) { this.children.push(child); },
    contains: () => false,
    scrollIntoView() {},
    removeAttribute() {},
    load() {},
    pause() {}
  };
}

const nowIso = new Date().toISOString();
const seriesBear = {
  id: 'series_bear',
  isSeries: true,
  name: 'The Bear',
  group: 'Series',
  poster: 'https://img/bear.jpg',
  logo: 'https://img/bear.jpg',
  totalSeasons: 3,
  totalEpisodes: 3,
  seasonKeys: [1, 2, 3],
  seasons: {
    1: [{ id: 'e1', name: 'Ep 1', season: 1, episode: 1, url: 'https://cdn/1.mkv' }],
    2: [{ id: 'e2', name: 'Ep 2', season: 2, episode: 1, url: 'https://cdn/2.mkv' }],
    3: [{ id: 'e3', name: 'Ep 3', season: 3, episode: 1, url: 'https://cdn/3.mkv' }]
  },
  episodes: [
    { id: 'e1', name: 'Ep 1', season: 1, episode: 1, url: 'https://cdn/1.mkv' },
    { id: 'e2', name: 'Ep 2', season: 2, episode: 1, url: 'https://cdn/2.mkv' },
    { id: 'e3', name: 'Ep 3', season: 3, episode: 1, url: 'https://cdn/3.mkv' }
  ]
};

const playlists = [
  {
    id: 'pl_cine',
    name: 'Cine 2026',
    recentAdditions: [
      { kind: 'movie', id: 'm1', name: 'Gladiador II', title: 'Gladiador II', group: 'Estrenos', url: 'https://cdn/g2.mp4', logo: 'https://img/g2.jpg', badge: '4K', addedAt: nowIso }
    ],
    seriesLatest: []
  },
  {
    id: 'pl_series',
    name: 'Series',
    recentAdditions: [
      { kind: 'series', seriesId: 'series_bear', name: 'The Bear', title: 'The Bear · T3 (+3 eps)', group: 'Series', logo: 'https://img/bear.jpg', season: 3, episode: 1, badge: '+3 EPS', addedAt: nowIso }
    ],
    seriesLatest: [{ id: 'series_bear', title: 'The Bear', s: 3, e: 1, addedAt: nowIso }]
  }
];

const dom = {};
function $(id) {
  return dom[id] || (dom[id] = makeEl(id));
}

// Populate Home bottom tabs and top buttons
$('bottom-tabs-bar').children = [makeEl('tab0'), makeEl('tab1'), makeEl('tab2')];
['btnRefresh', 'btnEdit', 'btnSettings', 'btnClose', 'content-area', 'view-playlists', 'view-series-detail'].forEach($);

let clockNow = 100000;
const RealDate = Date;
class FakeDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clockNow])); }
  static now() { return clockNow; }
}

const storage = {};
const ctx = {
  Date: FakeDate,
  Math,
  Number,
  String,
  Boolean,
  Array,
  Object,
  RegExp,
  JSON,
  isFinite,
  isNaN,
  parseInt,
  window: { history: { length: 2, back() {} }, close() {} },
  navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 11; BRAVIA 4K VH2) AppleWebKit/537.36' },
  document: {
    createElement: tag => makeEl(tag),
    createDocumentFragment: () => ({ children: [], appendChild(el) { this.children.push(el); } }),
    querySelector: () => null,
    getElementsByClassName: cls => {
      if (cls === 'series-season-tab') return [makeEl('s1'), makeEl('s2'), makeEl('s3')];
      if (cls === 'series-ep-tile') return [makeEl('ep0')];
      return [];
    }
  },
  localStorage: {
    getItem: k => Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null,
    setItem: (k, v) => { storage[k] = String(v); }
  },
  setTimeout: fn => ({ fn }),
  clearTimeout() {},
  clearInterval() {},
  PAGE_SIZE: 18,
  normalizePlaylistSearch: s => String(s || '').toLowerCase(),
  escapeHtml: s => String(s || ''),
  resolveIconUrl: s => s || '',
  fitTvImage() {},
  updateTopBar() {},
  updateSearchVisibility() {},
  updateSearchBanner() {},
  syncTabEdges() {},
  showToast: msg => { ctx.lastToast = msg; },
  refreshPlaylists: () => { ctx.refreshed = true; },
  openOptions: () => { ctx.openedOptions = true; },
  openSearch: () => { ctx.openedSearch = true; },
  playItem: item => { ctx.playedItem = item; },
  $: $,
  state: {
    screen: 'playlists',
    auth: { token: 'tok', login: 'cliente1', deviceId: 'sony_tv' },
    playlists,
    channels: [],
    groups: [],
    favorites: {},
    currentPlaylist: null,
    currentGroup: '__all',
    categoryConfirmed: false,
    currentFocusArea: 'tabs',
    tabIdx: 0,
    tileIdx: 0,
    recentIdx: 0,
    topIconIdx: 0,
    currentPage: 0,
    recentContent: [
      { playlistId: 'pl_cine', id: 'm0', name: 'Dune 2', title: 'Dune 2', url: 'https://cdn/d2.mp4', logo: 'https://img/d2.jpg' },
      { playlistId: 'pl_series', title: 'The Bear', logo: 'https://img/bear.jpg', seriesId: 'series_bear', season: 2, episode: 1 }
    ]
  }
};

vm.createContext(ctx);

function loadSlice(startMarker, endMarker) {
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker, s);
  assert.ok(s !== -1 && e !== -1, 'Slice not found: ' + startMarker);
  vm.runInContext(html.slice(s, e), ctx);
}

loadSlice('var KEY = {', 'function isDrawerVisible()');
vm.runInContext('function isDrawerVisible() { return false; } function safeScrollIntoView() {}', ctx);
loadSlice('function focusRecentContent()', 'function openSearch()');
loadSlice('function cleanTitleKey(', 'function extractTrailerInfo(');
loadSlice('function getSeriesProgress(', 'var trailerGen = 0;');
loadSlice('function renderSeriesSeasons()', 'function getSeriesEpisodesColumns()');
loadSlice('function getFilteredChannels(', 'function getTileDimensions()');
loadSlice('function rememberRecentContent(', 'function updateTopBar()');
loadSlice('function isPlExpired(', 'function stopTabEdgeScroll()');
loadSlice('function captureCatalogNavigation()', 'function switchCategoryTab(');
vm.runInContext(`
  function switchCategoryTab(dir) {
    ctxTabMoves = (typeof ctxTabMoves === 'number' ? ctxTabMoves : 0) + dir;
    state.tabIdx = Math.max(0, Math.min(2, (state.tabIdx || 0) + dir));
  }
  function renderTabs() {}
  function renderChannels() {
    $('content-area').children = state.channels.map((c, idx) => makeEl('tile_' + idx));
  }
  function loadPlaylistContent(pl) {
    if (!state.currentPlaylist && state.screen === 'playlists') state.homeReturnNavigation = captureCatalogNavigation();
    state.currentPlaylist = pl;
    markPlaylistAdditionsSeen(pl);
    state.channels = [
      { id: 'm1', name: 'Gladiador II', group: 'Estrenos', url: 'https://cdn/g2.mp4' },
      seriesBear
    ];
    state.groups = ['Estrenos', 'Series'];
    state.currentGroup = '__all';
    state.categoryConfirmed = false;
    state.currentFocusArea = 'tabs';
    if (state.pendingRecentContent) resolveRecentContent();
  }
`, ctx);
ctx.makeEl = makeEl;
ctx.seriesBear = seriesBear;

const globalKeySlice = html.slice(
  html.indexOf('var lastKeyCode = 0;'),
  html.indexOf('if (document.addEventListener)', html.indexOf('function onGlobalKeyDown('))
);
vm.runInContext(globalKeySlice, ctx);

// Sync simulated DOM elements created inside renderHomeOverview
const origRenderHome = ctx.renderHomeOverview;
ctx.renderHomeOverview = function(area) {
  origRenderHome(area);
  const out = area.innerHTML;
  // Verify filter pills use <div> (never <button>) to prevent Android TV WebView spatial focus issues
  assert.ok(!/<button[^>]*home-filter-pill/i.test(out), 'Filter controls must use <div> instead of <button>');
  for (let i = 0; i < 6; i++) {
    delete dom['recentContent' + i];
    delete dom['homeFilter' + i];
  }
  for (let i = 0; i < 12; i++) delete dom['homeAdded' + i];
  for (let i = 0; i < 6; i++) {
    if (out.includes('id="recentContent' + i + '"')) dom['recentContent' + i] = makeEl('recentContent' + i);
    if (out.includes('id="homeFilter' + i + '"')) dom['homeFilter' + i] = makeEl('homeFilter' + i);
  }
  for (let i = 0; i < 12; i++) {
    if (out.includes('id="homeAdded' + i + '"')) dom['homeAdded' + i] = makeEl('homeAdded' + i);
  }
};

function pressKey(keyCode, keyName) {
  clockNow += 100; // Advance past 40ms mechanical debounce
  ctx.state.backKeyHeld = false;
  let prevented = false;
  ctx.onGlobalKeyDown({
    keyCode,
    key: keyName || '',
    preventDefault() { prevented = true; },
    stopPropagation() {}
  });
  return prevented;
}

// Initial Home render
ctx.renderHomeOverview($('content-area'));
ctx.updateMainFocus(false);
assert.equal(ctx.state.currentFocusArea, 'tabs');

// ============================================================================
// 1. LG NetCast / webOS Remote (Arrows 37-40, OK 13, Back 461, Green 404)
// ============================================================================
pressKey(38); // UP from tabs -> bottom Home row (Recién agregado, homeAdded0)
assert.equal(ctx.state.currentFocusArea, 'homeNew');
assert.equal(ctx.state.currentFocusedEl.id, 'homeAdded0');

pressKey(39); // RIGHT -> homeAdded1
assert.equal(ctx.state.homeNewIdx, 1);
assert.equal(ctx.state.currentFocusedEl.id, 'homeAdded1');

pressKey(38); // UP from homeNew -> Quick Filter pills (homeFilter0 = Todo)
assert.equal(ctx.state.currentFocusArea, 'homeFilters');
assert.equal(ctx.state.currentFocusedEl.id, 'homeFilter0');

pressKey(39); // RIGHT on filter bar -> filters live to Películas (homeFilter1)
assert.equal(ctx.state.homeNewFilter, 'movies');
assert.equal(ctx.state.currentFocusArea, 'homeFilters');
assert.equal(ctx.state.currentFocusedEl.id, 'homeFilter1');

pressKey(37); // LEFT on filter bar -> restores Todo (homeFilter0)
assert.equal(ctx.state.homeNewFilter, 'all');

pressKey(38); // UP from filters -> top Home row (Último contenido abierto, recentContent0)
assert.equal(ctx.state.currentFocusArea, 'recent');
assert.equal(ctx.state.currentFocusedEl.id, 'recentContent0');

pressKey(39); // RIGHT -> recentContent1
assert.equal(ctx.state.recentIdx, 1);
assert.equal(ctx.state.currentFocusedEl.id, 'recentContent1');

pressKey(461); // LG NetCast/webOS BACK returns cleanly to bottom tabs
assert.equal(ctx.state.currentFocusArea, 'tabs');

// ============================================================================
// 2. Samsung Tizen / Orsay Remote (Orsay Up 29460, Down 29461, Enter 29443, Tizen Back 10009, Green 20)
// ============================================================================
pressKey(20); // Samsung Green key jumps straight to Último contenido abierto (recent)
assert.equal(ctx.state.currentFocusArea, 'recent');

pressKey(404); // Pressing Green key again jumps down to Recién agregado (homeNew)
assert.equal(ctx.state.currentFocusArea, 'homeNew');

pressKey(29460); // Orsay UP -> homeFilters
assert.equal(ctx.state.currentFocusArea, 'homeFilters');

pressKey(29461); // Orsay DOWN -> back to homeNew
assert.equal(ctx.state.currentFocusArea, 'homeNew');

pressKey(10009); // Samsung Tizen BACK -> returns to tabs
assert.equal(ctx.state.currentFocusArea, 'tabs');

// ============================================================================
// 3. Sony Bravia / Android TV Remote (DPAD_CENTER 23, BrowserBack 166, Android Back 4, key='ArrowRight')
// ============================================================================
pressKey(0, 'ArrowUp'); // Modern key-only event (keyCode 0) -> homeNew card 0
assert.equal(ctx.state.currentFocusArea, 'homeNew');
assert.equal(ctx.state.homeNewIdx, 0);

pressKey(0, 'ArrowRight'); // Focus card 1 ("The Bear · T3 (+3 eps)")
assert.equal(ctx.state.homeNewIdx, 1);

// Press Sony/Android DPAD_CENTER (keyCode 23) to open newly added Series!
const enterPrevented = pressKey(23, 'Enter');
assert.equal(enterPrevented, true, 'Enter/DPAD_CENTER must call preventDefault to avoid duplicate synthetic clicks');
assert.equal(ctx.state.screen, 'series-detail', 'DPAD_CENTER (23) must open series detail from Recién agregado');
assert.equal(ctx.state.seriesSelectedSeason, 3, 'Must preselect newly added Season 3');
assert.equal(ctx.state.seriesSeasonIdx, 2, 'seriesSeasonIdx must match Season 3 index for D-pad LEFT/RIGHT season tabs');

// Press Sony/Android BrowserBack (166) -> closes series-detail onto visible catalog card (NOT hidden tabs!)
vm.runInContext("function handleSeriesDetailNav(kc, e) { if (isBackKey(kc, e)) closeSeriesDetail(); }", ctx);
pressKey(166, 'BrowserBack');
assert.equal(ctx.state.screen, 'playlists');
assert.equal(ctx.state.currentFocusArea, 'content', 'Closing series detail opened from Home must land on visible content card');
assert.equal(ctx.state.tileIdx, 1, 'Focus must highlight The Bear card in the catalog grid');

// Press raw Android KEYCODE_BACK (4) -> exits immersive content to category tabs
clockNow += 500; // Advance past 350ms playlist Back guard
pressKey(4, 'GoBack');
assert.equal(ctx.state.currentFocusArea, 'tabs');
assert.equal(ctx.state.categoryConfirmed, false);

// Press Android KEYCODE_BACK (4) once more -> returns to Home preserving Recién agregado card #2!
clockNow += 500;
pressKey(4, 'GoBack');
assert.equal(ctx.state.currentPlaylist, null, 'Must be back on Home');
assert.equal(ctx.state.currentFocusArea, 'homeNew', 'Must restore focus to Recién agregado row');
assert.equal(ctx.state.homeNewIdx, 1, 'Must restore focus to card #2 where user entered from');

console.log('Cross-platform D-pad navigation verified for LG (NetCast/webOS), Samsung (Tizen/Orsay) and Sony/Android TV.');
