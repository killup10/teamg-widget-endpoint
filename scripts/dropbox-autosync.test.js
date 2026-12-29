'use strict';
const assert = require('node:assert/strict');
delete process.env.MONGODB_URI;
process.env.ADMIN_KEY = 'autosync-test-admin';

const autosync = require('../dropbox-autosync');
const store = require('../ott-store');
const { handle, makeInternalAdminApiCall } = require('../ott-api');

// 1. Filename cleaning & episode parsing
assert.deepEqual(
  autosync.cleanMovieFilename('Origenes.secretos.2020.WEB-DL.1080p-Cast.mkv'),
  { title: 'Origenes secretos', year: '2020' }
);
assert.deepEqual(
  autosync.cleanMovieFilename('Terror en el Amazonas.mkv'),
  { title: 'Terror en el Amazonas', year: '' }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('Stick.2025.S02E08.Fast.Greens.mkv', ''),
  { isTrailer: false, season: 2, episode: 8 }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('2x5.mkv', ''),
  { isTrailer: false, season: 2, episode: 5 }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('Cap 14.mp4', 'Temporada 3'),
  { isTrailer: false, season: 3, episode: 14 }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('Tráiler oficial temporada 2.mp4', ''),
  { isTrailer: true, season: 0, episode: 0 }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('Gantz - 07 [BD-1080p][Lat+ReLat+Cast+Eng+Jap+Subs].mkv', ''),
  { isTrailer: false, season: 1, episode: 7 }
);
assert.deepEqual(
  autosync.parseEpisodeFromPath('M40DKEHLSKES8287BCS1X13.mkv', ''),
  { isTrailer: false, season: 1, episode: 13 }
);

// 2. Folder classification across movies and series
const c1 = autosync.classifyDropboxEntry({
  '.tag': 'file',
  name: 'Pelicula.2026.1080p.mkv',
  size: 900000000,
  path_display: '/TeamG Store/CINE 2026/Pelicula.2026.1080p.mkv'
}, '/TeamG Store');
assert.equal(c1.kind, 'movie');
assert.equal(c1.route.playlistId, '9a13a2e0159629af');

const c2 = autosync.classifyDropboxEntry({
  '.tag': 'file',
  name: 'Pelicula.4K.mkv',
  size: 900000000,
  path_display: '/TeamG Store/CINE 4K/Pelicula.4K.mkv'
}, '/TeamG Store');
assert.equal(c2.kind, 'movie');
assert.equal(c2.route.is4k, true);
assert.equal(c2.route.playlistId, 'da180f29ef46250f');

const c3 = autosync.classifyDropboxEntry({
  '.tag': 'file',
  name: '2x9.mkv',
  size: 900000000,
  path_display: '/TeamG Store/SERIES/Sticks Cracks del golf/2x9.mkv'
}, '/TeamG Store');
assert.equal(c3.kind, 'series');
assert.equal(c3.seriesFolder, 'Sticks Cracks del golf');

// 3. Series matching keys (accent/colon/stopword resilience)
assert.equal(
  autosync.strictSeriesKey('Sticks Cracks del golf'),
  autosync.strictSeriesKey('Sticks: Cracks del golf')
);
assert.equal(
  autosync.looseSeriesKey('Los Anillos del poder'),
  autosync.looseSeriesKey('Los anillos De Poder')
);
assert.equal(
  autosync.looseSeriesKey('Beast game'),
  autosync.looseSeriesKey('Beast Games')
);

// 4. Dropbox URL cleaning
assert.equal(
  autosync.normalizeDropboxDirectUrl('https://www.dropbox.com/scl/fi/abc123/Movie.mkv?rlkey=xyz987&st=111&dl=0'),
  'https://dl.dropbox.com/scl/fi/abc123/Movie.mkv?rlkey=xyz987'
);

// 5. Exact genre group mapping per movie playlist
assert.equal(autosync.mapMovieGenreToGroup([27, 53], 'Terror X', 'cine2026'), 'TERROR | SUSPENSO');
assert.equal(autosync.mapMovieGenreToGroup([27], 'Terror X', 'cine4k'), 'Terror | Suspenso');
assert.equal(autosync.mapMovieGenreToGroup([28, 12], 'Accion X', 'cinegenero'), 'Accion | Aventura');

// 6. Admin status API check (never leaks tokens)
(async () => {
  const cols = await store.init();
  await cols.autosync.insertOne({
    _id: 'config',
    enabled: true,
    dropboxAppKey: 'key123',
    dropboxAppSecret: 'sec123',
    dropboxAccessToken: 'tok_secret_never_leak',
    cloudflareApiToken: 'cf_secret_never_leak'
  });
  const apiCall = makeInternalAdminApiCall(cols, 'ott.teamg.store');
  const st = await apiCall('/api/ott/admin/autosync/status', 'GET');
  assert.equal(st.ok, true);
  assert.equal(st.configured, true);
  const serialized = JSON.stringify(st);
  assert.equal(
    autosync.strictSeriesKey('Ranma ½'),
    autosync.strictSeriesKey('Ranma 1/2'),
    'Must normalize Unicode fractions like ½ to match 1/2'
  );
  assert.ok(!serialized.includes('tok_secret_never_leak'), 'Must never leak Dropbox token');
  assert.equal(
    autosync.strictSeriesKey('Ranma ½'),
    autosync.strictSeriesKey('Ranma 1/2'),
    'Must normalize Unicode fractions like ½ to match 1/2'
  );
  assert.ok(!serialized.includes('cf_secret_never_leak'), 'Must never leak Cloudflare token');

  assert.equal(autosync.isLatinTitle('El crucero de los ladrones'), true);
  assert.equal(autosync.isLatinTitle('चोर निकल के भागा २'), false);
  const picked = autosync.pickBestMovieCandidate([
    { id: 9502, title: 'Kung Fu Panda', release_date: '2008-06-04', backdrop_path: '/a.jpg' },
    { id: 1558788, title: 'Kung Fu', release_date: '2025-10-07', backdrop_path: '/b.jpg' }
  ], 'Kung fu', true);
  assert.equal(picked.id, 1558788);

  assert.equal(
    autosync.strictSeriesKey('Ranma ½'),
    autosync.strictSeriesKey('Ranma 1/2'),
    'Must normalize Unicode fractions like ½ to match 1/2'
  );
  assert.ok(
    autosync.stringSimilarity(
      autosync.strictSeriesKey('Dexter resureccion'),
      autosync.strictSeriesKey('Dexter: Resurrection')
    ) >= 0.85,
    'Must fuzzy-match minor typos/Spanish vs English spelling'
  );

  const cardBuf = await autosync.renderHorizontalCardBuffer({ title: 'Película Prueba 4K', backdropUrl: '', logoUrl: '' }, true);
  assert.equal(
    autosync.strictSeriesKey('Ranma ½'),
    autosync.strictSeriesKey('Ranma 1/2'),
    'Must normalize Unicode fractions like ½ to match 1/2'
  );
  assert.ok(Buffer.isBuffer(cardBuf) && cardBuf.length > 2000 && cardBuf[0] === 0xff && cardBuf[1] === 0xd8, 'Must render valid JPEG card via sharp');

  // 7. TeamG Play dual-sync rules (plans, direct Dropbox links, default Netflix series)
  const tgSync = require('../teamg-play-sync');
  assert.deepEqual(tgSync.getMovieSectionAndPlans('cine2026'), { mainSection: 'CINE_2026', is4K: false, requiresPlan: ['premium', 'cinefilo'] });
  assert.deepEqual(tgSync.getMovieSectionAndPlans('cine4k'), { mainSection: 'CINE_4K', is4K: true, requiresPlan: ['premium', 'cinefilo'] });
  assert.deepEqual(tgSync.getMovieSectionAndPlans('cinegenero'), { mainSection: 'POR_GENERO', is4K: false, requiresPlan: ['premium', 'cinefilo', 'estandar', 'sports'] });

  const tgDocs = [];
  const fakeCol = {
    find: () => ({ toArray: async () => tgDocs }),
    findOne: async (q) => tgDocs.find(d => (!q.tipo || d.tipo === q.tipo) && (!q.url || d.url === q.url)) || null,
    insertOne: async (d) => { const doc = { ...d, _id: 'tg_' + (tgDocs.length + 1) }; tgDocs.push(doc); return { insertedId: doc._id }; },
    updateOne: async (q, u) => { const doc = tgDocs.find(d => d._id === q._id); if (doc && u.$set) Object.assign(doc, u.$set); return { matchedCount: doc ? 1 : 0 }; }
  };
  const mRes = await tgSync.syncMovieToTeamGPlay({
    cfg: {},
    routeKind: 'cinegenero',
    meta: { title: 'Prueba Género', year: '2026' },
    directDropboxUrl: 'https://dl.dropbox.com/scl/fi/abc/prueba.mkv?rlkey=123',
    collectionOverride: fakeCol
  });
  assert.equal(mRes.ok, true);
  assert.deepEqual(tgDocs[0].requiresPlan, ['premium', 'cinefilo', 'estandar', 'sports']);
  assert.equal(tgDocs[0].url, 'https://dl.dropbox.com/scl/fi/abc/prueba.mkv?rlkey=123');

  const sRes = await tgSync.syncEpisodesToTeamGPlay({
    cfg: {},
    topFolder: 'SERIES',
    seriesFolder: 'Serie Nueva Test',
    episodeItems: [{ isTrailer: false, season: 1, episode: 1, chapterTitle: 'Piloto', directDropboxUrl: 'https://dl.dropbox.com/scl/fi/s1/e1.mkv?rlkey=1' }],
    tmdbSeries: { title: 'Serie Nueva Test' },
    helpers: autosync,
    collectionOverride: fakeCol
  });
  assert.equal(sRes.created, true);
  assert.equal(tgDocs[1].subcategoria, 'Netflix');
  assert.deepEqual(tgDocs[1].requiresPlan, ['premium', 'cinefilo']);
  assert.equal(tgDocs[1].seasons[0].chapters[0].title, 'Piloto');

  assert.equal(
    autosync.extractEpisodeTitleFromFilename('Sin.senos.si.hay.paraiso.2016.S04E20.Una.nueva.esperanza.E20.mkv'),
    'Una nueva esperanza'
  );

  const sortedChs = tgSync.sortTeamGSeasonChapters([
    { title: 'Episodio 21', url: 'https://dl.dropbox.com/scl/fi/8599x8abc/S04E21.mkv?rlkey=1' },
    { title: 'Episodio 28', url: 'https://dl.dropbox.com/scl/fi/99x1xyz/S04E28.mkv?rlkey=2' },
    { title: 'Episodio 20', url: 'https://dl.dropbox.com/scl/fi/71x1def/S04E20.mkv?rlkey=3' }
  ]);
  assert.deepEqual(sortedChs.map(c => c.title), ['Episodio 20', 'Episodio 21', 'Episodio 28']);

  // 7. Subtitle extractor & companion SRT matching
  const subExt = require('./extract-subtitles');
  const pickedTrack = subExt.pickBestSubtitleTrack([
    { id: 6, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'spa', track_name: 'Sub Español [Netflix][Forzados]' } },
    { id: 7, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'spa', track_name: 'Sub Español [Netflix][Oficial]' } },
    { id: 9, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'spa', track_name: 'Sub Castellano [Netflix][Oficial]' } },
    { id: 11, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'eng', track_name: 'Sub English [Oficial]' } }
  ]);
  assert.equal(pickedTrack.track.id, 7, 'Must prefer Español Oficial over Forzados and Castellano');

  const pickedLatinoOverCastellano = subExt.pickBestSubtitleTrack([
    { id: 1, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'spa', track_name: 'Castellano [Netflix][Oficial]' } },
    { id: 2, type: 'subtitles', codec: 'SubStationAlpha', properties: { language: 'spa', track_name: 'Español' } }
  ]);
  assert.equal(pickedLatinoOverCastellano.track.id, 2, 'Must prefer generic Español/Latino over Castellano');

  const pickedCastellanoFallback = subExt.pickBestSubtitleTrack([
    { id: 1, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'spa', track_name: 'Castellano [Oficial]' } },
    { id: 2, type: 'subtitles', codec: 'SubRip/SRT', properties: { language: 'eng', track_name: 'English' } }
  ]);
  assert.equal(pickedCastellanoFallback.track.id, 1, 'Must fall back to Castellano when no Latino/neutral Spanish exists');

  const assConverted = subExt.convertAssToSrt('Dialogue: 0,0:00:01.25,0:00:04.50,Default,,0,0,0,,{\\i1}Hola\\N{\\i0}Mundo');
  assert.ok(assConverted.includes('00:00:01,250 --> 00:00:04,500\nHola\nMundo'));

  assert.equal(
    autosync.getSubtitleLookupStem('/TeamG Store/Animes/Gantz Stage/Gantz - 03.es.srt', true),
    autosync.getSubtitleLookupStem('/TeamG Store/Animes/Gantz Stage/Gantz - 03.mkv', false)
  );
  const subCls = autosync.classifySubtitleEntry({
    '.tag': 'file',
    name: 'Gantz - 03.srt',
    size: 42000,
    path_display: '/TeamG Store/Animes/Gantz Stage/Varios archivos/Gantz - 03.srt'
  }, '/TeamG Store');
  assert.equal(subCls.kind, 'series');
  assert.equal(subCls.seriesFolder, 'Gantz Stage');
  assert.deepEqual(autosync.parseEpisodeFromPath('Gantz 2nd Stage - 05 [BD-1080p].mkv', ''), { isTrailer: false, season: 2, episode: 5 });
  assert.deepEqual(autosync.parseEpisodeFromPath('Gantz - 03 [BD-1080p].mkv', 'Stage 1'), { isTrailer: false, season: 1, episode: 3 });
  assert.deepEqual(autosync.parseEpisodeFromPath('TRCKR26AQ369EDC258RFV147BLP1X10.mkv', ''), { isTrailer: false, season: 1, episode: 10 });
  assert.deepEqual(autosync.parseEpisodeFromPath('TRCKRBS86VF856CFD267MG2X20.mkv', ''), { isTrailer: false, season: 2, episode: 20 });

  const blackCloverSorted = tgSync.sortTeamGSeasonChapters([
    { title: 'Episodio 12', url: 'https://dl.dropbox.com/scl/fi/a/5x12.mkv?rlkey=1' },
    { title: 'Final Declaration', url: 'https://dl.dropbox.com/scl/fi/b/Black-Clover-5x13-Final-Declaration-1080p.mkv?rlkey=2' },
    { title: 'Capítulo 9', url: 'https://dl.dropbox.com/scl/fi/c/Black-Clover-T02E179.mkv?rlkey=3' },
    { title: 'Capítulo 8', url: 'https://dl.dropbox.com/scl/fi/d/Black-Clover-T02E1788.mkv?rlkey=4' }
  ]);
  assert.deepEqual(blackCloverSorted.map(c => c.title), ['Capítulo 8', 'Capítulo 9', 'Episodio 12', 'Final Declaration']);

  const s4kCls = autosync.classifyDropboxEntry({
    '.tag': 'file',
    name: 'Harry Potter (2026) S01E01 El Niño que Sobrevivió.mkv',
    size: 500000000,
    path_display: '/TeamG Store/Series 4k/Harry Potter (2026)/Harry Potter (2026) S01E01 El Niño que Sobrevivió.mkv'
  }, '/TeamG Store');
  assert.equal(s4kCls.kind, 'series');
  assert.equal(s4kCls.route.suggestedPlaylistId, 'fbd0bd5dc1e4ea0f');

  const s4kRes = await tgSync.syncEpisodesToTeamGPlay({
    cfg: {},
    topFolder: 'Series 4k',
    seriesFolder: 'Serie Nueva Test',
    episodeItems: [{ isTrailer: false, season: 1, episode: 1, chapterTitle: 'Piloto 4K', directDropboxUrl: 'https://dl.dropbox.com/scl/fi/s1/e1-4k.mkv?rlkey=1' }],
    tmdbSeries: { title: 'Serie Nueva Test' },
    helpers: autosync,
    collectionOverride: fakeCol
  });
  assert.equal(s4kRes.created, true, '4K series must not merge into existing HD series');
  assert.equal(tgDocs[2].is4K, true);

  // 8. Assigning a pending series must preserve recentHistory (no race with playlist/save-channels flush)
  //    and sync admin-selected studio category (e.g. HBO Max) to TeamG Play
  assert.deepEqual(
    tgSync.mapOttPlaylistToTeamGPlayMeta('3deaaa09fc2d2dca', 'HBO Max Series'),
    { tipo: 'serie', subtipo: 'serie', subcategoria: 'HBO Max' }
  );
  const catSyncRes = await tgSync.syncAssignedSeriesCategoryToTeamGPlay({
    playlistId: '3deaaa09fc2d2dca',
    playlistName: 'HBO Max Series',
    groupName: 'Serie Nueva Test',
    folderName: 'Serie Nueva Test',
    helpers: autosync,
    collectionOverride: fakeCol
  });
  assert.equal(catSyncRes.ok, true);
  assert.equal(tgDocs[1].subcategoria, 'HBO Max');

  await cols.playlists.insertOne({
    _id: '3deaaa09fc2d2dca',
    name: 'HBO Max Series',
    type: 'vod',
    sourceType: 'custom',
    customM3u: '#EXTM3U\n',
    recentAdditions: []
  });
  await cols.autosync.updateOne(
    { _id: 'state' },
    {
      $set: {
        cursor: 'cur_test',
        processedIds: {},
        seriesMappings: {},
        pendingSeries: {
          harrypotter: {
            folderName: 'Harry Potter',
            suggestedTitle: 'Harry Potter',
            topFolder: 'SERIES',
            candidatePlaylists: ['3deaaa09fc2d2dca'],
            firstSeenAt: '2026-12-25T16:43:20.000Z',
            episodes: [
              { fileId: 'id:hp1', rev: '1', name: 'Harry.Potter.S01E01.mkv', pathDisplay: '/TeamG Store/SERIES/Harry Potter/Harry.Potter.S01E01.mkv', isTrailer: false, season: 1, episode: 1 },
              { fileId: 'id:hp2', rev: '1', name: 'Harry.Potter.S01E02.mkv', pathDisplay: '/TeamG Store/SERIES/Harry Potter/Harry.Potter.S01E02.mkv', isTrailer: false, season: 1, episode: 2 }
            ]
          }
        },
        ignoredFolders: {},
        recentHistory: [
          {
            at: '2026-12-25T15:45:47.029Z',
            kind: 'series',
            title: 'De nueve a seis',
            episodeLabel: 'T1 E7',
            playlistId: '133eb6eb02baf425',
            playlistName: 'Series Asiaticas HD',
            group: 'De nueve a seis',
            proxyUrl: 'https://teamg.store/denueveaseis1x7.mkv'
          }
        ]
      }
    }
  );

  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/sharing/list_shared_links')) {
      const body = JSON.parse(opts.body || '{}');
      const fid = String(body.path || 'file').replace(/[^a-z0-9]/gi, '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          links: [{ url: `https://www.dropbox.com/scl/fi/${fid}/ep.mkv?rlkey=rk1&dl=0` }]
        })
      };
    }
    if (u.includes('api.cloudflare.com')) {
      if ((opts.method || 'GET') === 'GET') {
        return { ok: false, status: 404, text: async () => '' };
      }
      return { ok: true, status: 200, text: async () => '{"success":true}' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
  };

  try {
    const assignRes = await apiCall('/api/ott/admin/autosync/assign', 'POST', {
      pendingKey: 'harrypotter',
      playlistId: '3deaaa09fc2d2dca',
      groupName: 'Harry Potter',
      useTmdbCover: false
    });
    assert.equal(assignRes.ok, true);
    assert.equal(assignRes.assignResult.added, 2);

    // Wait for any background microtasks/timers to settle and verify recentHistory wasn't overwritten
    await new Promise(r => setTimeout(r, 30));

    const afterStatus = await apiCall('/api/ott/admin/autosync/status', 'GET');
    assert.equal(afterStatus.pendingSeries.length, 0, 'Pending series must be cleared after assignment');
    assert.equal(afterStatus.recentHistory.length, 2, 'Both newly assigned series and previous history must remain');
    assert.equal(afterStatus.recentHistory[0].title, 'Harry Potter');
    assert.equal(afterStatus.recentHistory[0].episodeLabel, 'T1 E1, T1 E2');
    assert.equal(afterStatus.recentHistory[0].playlistName, 'HBO Max Series');
    assert.equal(afterStatus.recentHistory[1].title, 'De nueve a seis');

    const savedPl = await cols.playlists.findOne({ _id: '3deaaa09fc2d2dca' });
    assert.ok(Array.isArray(savedPl.recentAdditions) && savedPl.recentAdditions.length === 1);
    assert.equal(savedPl.recentAdditions[0].title, 'Harry Potter · T1 E1-E2');
    assert.equal(savedPl.recentAdditions[0].group, 'Harry Potter');
  } finally {
    global.fetch = origFetch;
  }

  const rarExt = require('./extract-rars');
  assert.deepEqual(rarExt.classifyRarVolume('Pelicula.2026.part1.rar'), {
    isArchive: true,
    isFirstVolume: true,
    baseStem: 'Pelicula.2026',
    kind: 'multipart_rar',
    partNum: 1
  });
  assert.equal(rarExt.classifyRarVolume('Pelicula.2026.part2.rar').isFirstVolume, false);
  assert.equal(rarExt.classifyRarVolume('Pelicula.2026.rar').isFirstVolume, true);

  console.log('dropbox-autosync.test.js PASSED (card bytes:', cardBuf.length + ')');
})();
