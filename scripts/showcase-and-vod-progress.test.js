const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ottApi = require('../ott-api');
const html = fs.readFileSync(path.join(__dirname, '..', 'ott', 'index.html'), 'utf8');

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s !== -1, 'Missing startMarker: ' + startMarker);
  const e = src.indexOf(endMarker, s);
  assert.ok(e !== -1, 'Missing endMarker: ' + endMarker);
  return src.slice(s, e);
}

// 1. Backend: buildCatalogShowcase strips stream URLs, sets locked: true & playlistName, skips assigned/expired/music
(function testBackendCatalogShowcase() {
  const nowIso = new Date().toISOString();
  const allPlaylists = [
    {
      id: 'pl_live',
      name: 'Canales Estándar',
      recentAdditions: [
        { id: 'ch1', title: 'Canal 1', url: 'http://secret.live/1.m3u8', addedAt: nowIso }
      ]
    },
    {
      id: 'pl_cine2026',
      name: 'Cine Estrenos 2026',
      recentAdditions: [
        { id: 'mv1', name: 'Dune Parte Dos', title: 'Dune Parte Dos', url: 'http://secret.vod/dune2.mkv', logo: 'http://img/dune2.jpg', group: 'Estrenos', addedAt: nowIso },
        { id: 'mv2', name: 'Gladiador II', title: 'Gladiador II', url: 'http://secret.vod/glad2.mp4', logo: 'http://img/glad2.jpg', group: 'Estrenos', addedAt: nowIso }
      ]
    },
    {
      id: 'pl_series',
      name: 'Series VIP',
      recentAdditions: [
        { id: 'ep1', name: 'The Last of Us S02E03', title: 'The Last of Us', seriesId: 's_tlou', season: 2, episode: 3, url: 'http://secret.vod/tlou203.mkv', logo: 'http://img/tlou.jpg', badge: 'NUEVO E3', addedAt: nowIso }
      ]
    },
    {
      id: 'pl_expired',
      name: 'Especial Vencido',
      expiresAt: '2020-01-01T00:00:00Z',
      recentAdditions: [
        { id: 'exp1', title: 'Pelicula Vencida', url: 'http://secret.vod/exp.mp4', addedAt: nowIso }
      ]
    }
  ];

  const devPlaylists = [allPlaylists[0]]; // Standard client only has pl_live
  const showcase = ottApi.buildCatalogShowcase(allPlaylists, devPlaylists);

  assert.strictEqual(showcase.length, 3, 'Must include 3 unassigned non-expired additions');
  showcase.forEach(item => {
    assert.strictEqual(item.locked, true, 'Every showcase item must be marked locked: true');
    assert.strictEqual(item.url, undefined, 'Showcase items must NEVER leak video stream URLs');
    assert.ok(item.playlistName, 'Showcase items must carry playlistName for upgrade modal');
  });
  assert.ok(showcase.some(x => x.title === 'Dune Parte Dos' && x.playlistName === 'Cine Estrenos 2026'));
  assert.ok(showcase.some(x => x.seriesId === 's_tlou' && x.playlistName === 'Series VIP'));
})();

// 2. Frontend: Home Showcase ('PLAN VIP' badge, zero sparkle emojis, #upgrade-modal D-pad & trailer integration)
(function testHomeShowcaseAndUpgradeModal() {
  const nowIso = new Date().toISOString();
  const elements = {};
  function makeEl(id) {
    const classes = new Set();
    return {
      id,
      innerHTML: '',
      textContent: '',
      style: { display: 'none' },
      onclick: null,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); }
      }
    };
  }
  [
    'content-area', 'grid-scrollbar', 'homeSwitchRecent', 'homeSwitchNew',
    'upgrade-modal', 'upgradeModalTitle', 'upgradeModalCat', 'upgradeModalDesc',
    'btnUpgradeTrailer', 'btnUpgradeClose'
  ].forEach(id => { elements[id] = makeEl(id); });
  for (let i = 0; i < 6; i++) elements['recentContent' + i] = makeEl('recentContent' + i);

  let trailerOpened = null;
  let loadedPlaylist = null;

  const ctx = {
    KEY: { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, ESCAPE: 27, BACK: 461 },
    state: {
      screen: 'playlists',
      auth: { login: 'cliente_estandar', deviceId: 'tv_std' },
      homeRowMode: 'new',
      recentIdx: 0,
      currentFocusArea: 'recent',
      playlists: [
        {
          id: 'pl_generos',
          name: 'Cine por Géneros',
          recentAdditions: [
            { id: 'g1', name: 'Matrix', title: 'Matrix', url: 'http://vod/matrix.mp4', logo: 'http://img/matrix.jpg', badge: 'NUEVO', addedAt: nowIso }
          ]
        }
      ],
      showcaseAdditions: [
        // Duplicate title already in client's assigned playlist -> must be deduplicated so unlocked card wins
        { playlistId: 'pl_4k', playlistName: 'Cine 4K UHD', id: 'dup1', name: 'Matrix', title: 'Matrix', logo: 'http://img/matrix4k.jpg', addedAt: nowIso },
        // Exclusive VIP title -> must appear with PLAN VIP badge
        { playlistId: 'pl_2026', playlistName: 'Cine Estrenos 2026', id: 'vip1', name: 'Avatar 3', title: 'Avatar 3', logo: 'http://img/avatar3.jpg', addedAt: nowIso }
      ],
      recentContent: []
    },
    $: id => elements[id] || null,
    visiblePlaylists: null,
    resolveIconUrl: u => u || '',
    escapeHtml: s => String(s || ''),
    cleanTitleKey: s => String(s || '').toLowerCase().trim(),
    getPlColor: () => '',
    getPlBadge: () => '',
    isHalloweenPl: () => false,
    updateMainFocus: () => {},
    loadPlaylistContent: pl => { loadedPlaylist = pl; },
    openTrailerModal: (title, url) => { trailerOpened = { title, url }; },
    isBackKey: kc => kc === 461
  };
  ctx.visiblePlaylists = () => ctx.state.playlists;

  const homeSlice = sliceBetween(html, 'function renderHomeOverview(area)', 'function restorePlaylistSurface()');
  vm.runInNewContext(homeSlice, ctx);

  ctx.renderHomeOverview(elements['content-area']);
  const rendered = elements['content-area'].innerHTML;
  assert.ok(rendered.includes('Matrix'), 'Must render unlocked item from assigned playlist');
  assert.ok(rendered.includes('Avatar 3'), 'Must render locked showcase item from unassigned VIP playlist');
  assert.ok(rendered.includes('tile-locked-badge">PLAN VIP</div>'), 'Locked item must display PLAN VIP badge');
  assert.ok(!rendered.includes('✨'), 'Must not contain sparkle emojis');

  const rowState = ctx.getHomeRowState();
  assert.strictEqual(rowState.addedItems.length, 2, 'Duplicate title in showcase must not shadow unlocked title');
  const unlockedIdx = rowState.addedItems.findIndex(x => !x.locked);
  const lockedIdx = rowState.addedItems.findIndex(x => x.locked);
  assert.ok(unlockedIdx !== -1 && lockedIdx !== -1);

  // Clicking unlocked item loads its playlist normally
  ctx.openHomeCard(unlockedIdx);
  assert.strictEqual(loadedPlaylist && loadedPlaylist.id, 'pl_generos');
  assert.strictEqual(elements['upgrade-modal'].style.display, 'none');

  // Clicking locked item opens #upgrade-modal without touching playlist load
  loadedPlaylist = null;
  ctx.openHomeCard(lockedIdx);
  assert.strictEqual(loadedPlaylist, null, 'Locked item must NOT attempt to load unassigned playlist');
  assert.strictEqual(ctx.state.screen, 'upgrade', 'Screen state must switch to upgrade modal');
  assert.strictEqual(elements['upgrade-modal'].style.display, 'block');
  assert.strictEqual(elements['upgradeModalTitle'].textContent, 'Avatar 3');
  assert.ok(elements['upgradeModalCat'].textContent.includes('Cine Estrenos 2026'));
  assert.strictEqual(elements['btnUpgradeTrailer'].classList.contains('focused'), true, 'Initial focus must be on Ver tráiler');

  // D-pad RIGHT -> focuses Volver al inicio; LEFT -> returns to Ver tráiler; ENTER -> opens official trailer
  ctx.handleUpgradeModalNav(ctx.KEY.RIGHT, {});
  assert.strictEqual(elements['btnUpgradeClose'].classList.contains('focused'), true);
  ctx.handleUpgradeModalNav(ctx.KEY.LEFT, {});
  assert.strictEqual(elements['btnUpgradeTrailer'].classList.contains('focused'), true);
  ctx.handleUpgradeModalNav(ctx.KEY.ENTER, {});
  assert.strictEqual(elements['upgrade-modal'].style.display, 'none', 'Upgrade modal must close before trailer opens');
  assert.deepStrictEqual(trailerOpened, { title: 'Avatar 3', url: '' }, 'Ver tráiler must open official YouTube trailer search');

  // Reopen and press TV Back (461) -> closes cleanly back to playlists
  ctx.openHomeCard(lockedIdx);
  assert.strictEqual(ctx.state.screen, 'upgrade');
  ctx.handleUpgradeModalNav(461, {});
  assert.strictEqual(ctx.state.screen, 'playlists');
  assert.strictEqual(elements['upgrade-modal'].style.display, 'none');
})();

// 3. Exact VOD Progress: save, resume seek, Android TV remux start consumption, >=92% completion & UI bars
(function testExactVodProgressAndResume() {
  const storage = {};
  const localStorageMock = {
    getItem: k => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
    setItem: (k, v) => { storage[k] = String(v); }
  };

  const elements = {
    seriesResumeLabel: { textContent: '' },
    seriesEpisodesList: {
      innerHTML: '',
      children: [],
      appendChild(frag) { this.children = frag.children || []; }
    }
  };

  const ctx = {
    localStorage: localStorageMock,
    state: {
      auth: { login: 'cinefilo1', deviceId: 'tv_1' },
      recoveryVod: true,
      recoveryItem: null,
      recoveryPosition: 0,
      recoverySeek: 0,
      activeDuration: 0,
      currentSeries: null,
      currentPlaylist: { id: 'pl_cine', name: 'Cine 2026' }
    },
    $: id => elements[id] || null,
    escapeHtml: s => String(s || ''),
    cleanTitleKey: s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
    isMusicPlaying: () => false,
    getProgressTimeline: () => ({ current: ctx.state.recoveryPosition, duration: ctx.state.activeDuration }),
    clearChannelGridViewCache: () => {},
    getSeriesProgress: null,
    document: {
      createDocumentFragment() {
        return { children: [], appendChild(el) { this.children.push(el); } };
      },
      createElement() {
        return { className: '', innerHTML: '', onclick: null };
      }
    }
  };

  const vodSlice = sliceBetween(html, 'function formatShortTime(sec)', 'function probeSubtitles(rawUrl, channelSubs)');
  const epSlice = sliceBetween(html, 'function renderSeriesEpisodes()', 'function updateSeriesFocus()');
  vm.runInNewContext(vodSlice + '\n' + epSlice, ctx);

  // A. Movie saved at 23m 45s (1425s of 7200s = 20%)
  const movie = { id: 'm1', name: 'Oppenheimer (2023)', url: 'http://cdn.teamg.store/movies/oppenheimer.mkv' };
  const rec1 = ctx.saveVodProgress(movie, null, 1425, 7200);
  assert.strictEqual(rec1.pos, 1425);
  assert.strictEqual(rec1.pct, 20);
  assert.strictEqual(rec1.done, false);
  assert.strictEqual(ctx.formatShortTime(1425), '23:45');
  assert.strictEqual(ctx.formatShortTime(3725), '1:02:05');

  // Persisted across memory reset via localStorage
  ctx.state._vodProgMap = null;
  const loaded = ctx.getVodProgress(movie, null);
  assert.strictEqual(loaded.pos, 1425);
  assert.strictEqual(loaded.pct, 20);

  // Movie watched to 95% -> marked done: true, pos: 0 (starts from beginning next time, shows VISTO)
  const recDone = ctx.saveVodProgress(movie, null, 6850, 7200);
  assert.strictEqual(recDone.done, true);
  assert.strictEqual(recDone.pos, 0);
  assert.strictEqual(recDone.pct, 100);

  // B. Series episodes progress + Series Detail rendering + Next Episode advancement on resume button
  const series = {
    id: 'ser_arcane',
    name: 'Arcane',
    seasonKeys: [1],
    episodes: [
      { season: 1, episode: 1, name: 'Arcane S01E01', episodeTitle: 'Welcome to the Playground', url: 'http://vod/a1.mkv' },
      { season: 1, episode: 2, name: 'Arcane S01E02', episodeTitle: 'Some Mysteries Are Better Left Unsolved', url: 'http://vod/a2.mkv' }
    ],
    seasons: {}
  };
  series.seasons[1] = series.episodes;
  ctx.state.currentSeries = series;
  ctx.state.seriesSelectedSeason = 1;

  // Save E1 at 12m 10s (730s / 2400s = 30%)
  ctx.saveVodProgress(series.episodes[0], series, 730, 2400);
  ctx.getSeriesProgress = () => ({ season: 1, episode: 1, url: series.episodes[0].url });

  ctx.refreshSeriesResumeButton(series);
  assert.strictEqual(elements.seriesResumeLabel.textContent, 'Continuar viendo T1:E1 · 12:10');

  ctx.renderSeriesEpisodes();
  assert.strictEqual(elements.seriesEpisodesList.children.length, 2);
  assert.ok(elements.seriesEpisodesList.children[0].innerHTML.includes('T1 : E1 · 12:10'));
  assert.ok(elements.seriesEpisodesList.children[0].innerHTML.includes('tile-progress-fill" style="width:30%;"'));
  assert.ok(!elements.seriesEpisodesList.children[1].innerHTML.includes('tile-progress-fill'));

  // Finish E1 (94%) -> Resume button automatically advances to T1:E2 and E1 shows VISTO!
  ctx.saveVodProgress(series.episodes[0], series, 2260, 2400);
  ctx.refreshSeriesResumeButton(series);
  assert.strictEqual(elements.seriesResumeLabel.textContent, 'Continuar viendo T1:E2');
  assert.strictEqual(ctx.state._seriesResumeEp, series.episodes[1]);

  ctx.renderSeriesEpisodes();
  assert.ok(elements.seriesEpisodesList.children[0].innerHTML.includes('T1 : E1 · VISTO'));
  assert.ok(elements.seriesEpisodesList.children[0].innerHTML.includes('width:100%;'));

  // C. Android TV switchServerAudioTrack consumes state.recoverySeek without double-seeking
  const audioSlice = sliceBetween(html, 'function switchServerAudioTrack(', "$('btnPlayerAudio').onclick");
  let assignedSrc = '';
  const audioCtx = {
    window: { location: { protocol: 'https:', host: 'ott.teamg.store' } },
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 11; BRAVIA 4K VH2)' },
    API_BASE: 'https://ott.teamg.store',
    state: {
      recoverySeek: 845,
      activeDuration: 5400,
      selectedAudioTrackIdx: 0,
      audioRemuxOffset: 0,
      serverAudioTrackActive: false,
      playerGeneration: 1
    },
    $: id => {
      if (id === 'video-el') {
        return {
          style: { display: 'block' },
          pause() {},
          load() {},
          play() { return { catch() {} }; },
          set src(v) { assignedSrc = v; },
          get src() { return assignedSrc; }
        };
      }
      return { style: { display: 'none' } };
    },
    getRawPlaybackUrl: () => 'http://vod.teamg.store/pelicula_eac3.mkv',
    getProgressTimeline: () => ({ current: 0, duration: 5400 }),
    formatTime: s => String(s),
    destroyHls: () => {},
    showTuning: () => {},
    hideTuning: () => {},
    showToast: () => {},
    formatAudioLangLabel: () => 'Español Latino',
    setTimeout: () => 1,
    clearInterval: () => {},
    setInterval: () => 1
  };
  vm.runInNewContext(audioSlice, audioCtx);
  const switched = audioCtx.switchServerAudioTrack(0);
  assert.strictEqual(switched, true);
  assert.ok(assignedSrc.includes('&start=845'), 'Android TV FFmpeg remux must start directly at saved recoverySeek=845');
  assert.strictEqual(audioCtx.state.recoverySeek, 0, 'recoverySeek must be cleared so monitorPlaybackRecovery does not double-seek');
  assert.strictEqual(audioCtx.state.audioRemuxOffset, 845);
})();

console.log('showcase-and-vod-progress: OK');
