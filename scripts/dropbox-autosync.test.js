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

  console.log('dropbox-autosync.test.js PASSED (card bytes:', cardBuf.length + ')');
})();
