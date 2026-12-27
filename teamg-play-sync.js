'use strict';

let cachedTeamGDb = null;

async function getTeamGVideosCollection() {
  const uri = process.env.MONGODB_URI;
  if (!uri) return null;
  if (!cachedTeamGDb) {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(uri);
    await client.connect();
    cachedTeamGDb = client.db(process.env.TEAMG_PLAY_DB || 'teamg_db');
  }
  return cachedTeamGDb.collection('videos');
}

function formatRuntime(minutes) {
  if (!minutes || minutes <= 0) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

async function tmdbGetWithBearer(tmdbToken, apiPath, params = {}) {
  if (!tmdbToken) return null;
  const qs = new URLSearchParams(params).toString();
  const url = 'https://api.themoviedb.org/3' + apiPath + (qs ? ('?' + qs) : '');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + tmdbToken, Accept: 'application/json' },
      signal: ctl.signal
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFullTmdbForTeamGPlay(cfg, mediaType, tmdbId, fallbackTitle) {
  const token = cfg && cfg.tmdbToken;
  if (!token || !tmdbId) return null;
  const append = 'credits,release_dates,content_ratings,videos';
  let details = await tmdbGetWithBearer(token, `/${mediaType}/${tmdbId}`, {
    language: 'es-MX',
    append_to_response: append
  });
  if (!details || !details.overview || !details.genres || !details.genres.length) {
    const es = await tmdbGetWithBearer(token, `/${mediaType}/${tmdbId}`, {
      language: 'es-ES',
      append_to_response: append
    });
    if (es) {
      if (!details) details = es;
      else {
        if (!details.overview && es.overview) details.overview = es.overview;
        if ((!details.genres || !details.genres.length) && es.genres && es.genres.length) details.genres = es.genres;
        if (!details.poster_path && es.poster_path) details.poster_path = es.poster_path;
        if (!details.backdrop_path && es.backdrop_path) details.backdrop_path = es.backdrop_path;
        if (!details.tagline && es.tagline) details.tagline = es.tagline;
      }
    }
  }
  if (!details) return null;

  const voteAverage = (details.vote_count || 0) > 0 ? (details.vote_average ?? null) : null;
  const userScore = voteAverage != null ? Math.round(voteAverage * 10) : null;
  const rawReleaseDate = details.release_date || details.first_air_date || '';
  const runtimeMinutes = details.runtime || (Array.isArray(details.episode_run_time) ? details.episode_run_time[0] : null) || null;
  const duration = formatRuntime(runtimeMinutes);

  const crew = (details.credits && Array.isArray(details.credits.crew)) ? details.credits.crew : [];
  const director =
    (crew.find(c => c.job === 'Director') && crew.find(c => c.job === 'Director').name) ||
    (crew.find(c => c.job === 'Series Director') && crew.find(c => c.job === 'Series Director').name) ||
    (Array.isArray(details.created_by) && details.created_by.length > 0
      ? details.created_by.map(c => c.name).filter(Boolean).join(', ')
      : '') ||
    (crew.find(c => c.department === 'Directing') && crew.find(c => c.department === 'Directing').name) ||
    '';

  const rawCast = (details.credits && Array.isArray(details.credits.cast)) ? details.credits.cast : [];
  const cast = rawCast.slice(0, 8).map(c => ({
    name: c.name || '',
    character: c.character || '',
    profileUrl: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : '',
    gender: c.gender ?? 0
  })).filter(c => Boolean(c.name));

  let certification = '';
  if (details.release_dates && Array.isArray(details.release_dates.results)) {
    const target = details.release_dates.results.find(r => r.iso_3166_1 === 'PE' || r.iso_3166_1 === 'ES' || r.iso_3166_1 === 'US');
    certification = (target && target.release_dates && target.release_dates[0] && target.release_dates[0].certification) || '';
  } else if (details.content_ratings && Array.isArray(details.content_ratings.results)) {
    const target = details.content_ratings.results.find(r => r.iso_3166_1 === 'PE' || r.iso_3166_1 === 'ES' || r.iso_3166_1 === 'US');
    certification = (target && target.rating) || '';
  }

  let trailerUrl = '';
  if (details.videos && Array.isArray(details.videos.results)) {
    const yt = details.videos.results.find(v => v.site === 'YouTube' && v.type === 'Trailer');
    if (yt && yt.key) trailerUrl = `https://www.youtube.com/watch?v=${yt.key}`;
  }

  const posterUrl = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : '';
  const backdropUrl = details.backdrop_path ? `https://image.tmdb.org/t/p/original${details.backdrop_path}` : '';

  return {
    tmdbId: Number(tmdbId),
    tmdbMediaType: mediaType,
    title: fallbackTitle || details.title || details.name || '',
    description: details.overview || '',
    genres: Array.isArray(details.genres) ? details.genres.map(g => g.name).filter(Boolean) : [],
    releaseDate: rawReleaseDate,
    releaseYear: rawReleaseDate ? parseInt(rawReleaseDate.slice(0, 4), 10) : undefined,
    duration,
    runtime: runtimeMinutes,
    tmdbRating: voteAverage,
    userScore,
    director,
    cast,
    tagline: details.tagline || '',
    certification,
    thumbnail: posterUrl,
    tmdbThumbnail: posterUrl,
    bannerImage: backdropUrl,
    trailerUrl
  };
}

function mapFolderToTeamGPlaySeriesType(topFolder) {
  const k = String(topFolder || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (k === 'animes') return { tipo: 'anime', subtipo: 'anime', defaultSubcategoria: undefined };
  if (k === 'series animadas') return { tipo: 'serie', subtipo: 'serie', defaultSubcategoria: 'Animadas' };
  if (k === 'series asiaticas') return { tipo: 'dorama', subtipo: 'dorama', defaultSubcategoria: 'Netflix' };
  if (k === 'novelas') return { tipo: 'novela', subtipo: 'novela', defaultSubcategoria: 'Netflix' };
  if (k === 'zona kids') return { tipo: 'zona kids', subtipo: 'zona kids', defaultSubcategoria: undefined };
  return { tipo: 'serie', subtipo: 'serie', defaultSubcategoria: 'Netflix' };
}

function getMovieSectionAndPlans(routeKind) {
  if (routeKind === 'cine2026') {
    return { mainSection: 'CINE_2026', is4K: false, requiresPlan: ['premium', 'cinefilo'] };
  }
  if (routeKind === 'cine4k') {
    return { mainSection: 'CINE_4K', is4K: true, requiresPlan: ['premium', 'cinefilo'] };
  }
  return { mainSection: 'POR_GENERO', is4K: false, requiresPlan: ['premium', 'cinefilo', 'estandar', 'sports'] };
}

async function syncMovieToTeamGPlay({ cfg, routeKind, meta, directDropboxUrl, collectionOverride }) {
  const col = collectionOverride || await getTeamGVideosCollection();
  if (!col) return { skipped: 'no-db' };

  const sec = getMovieSectionAndPlans(routeKind);
  const existingByUrl = await col.findOne({ tipo: 'pelicula', url: directDropboxUrl }, { projection: { _id: 1, title: 1 } });
  if (existingByUrl) return { skipped: 'duplicate-url', id: String(existingByUrl._id) };

  if (meta && meta.tmdbId) {
    const existingByTmdb = await col.findOne(
      { tipo: 'pelicula', tmdbId: Number(meta.tmdbId), mainSection: sec.mainSection },
      { projection: { _id: 1, title: 1 } }
    );
    if (existingByTmdb) return { skipped: 'duplicate-tmdb', id: String(existingByTmdb._id) };
  }

  const enriched = (meta && meta.tmdbId)
    ? await fetchFullTmdbForTeamGPlay(cfg, 'movie', meta.tmdbId, meta.title).catch(() => null)
    : null;

  const now = new Date();
  const doc = {
    title: (meta && meta.title) || (enriched && enriched.title) || 'Sin título',
    description: (enriched && enriched.description) || '',
    url: directDropboxUrl,
    tipo: 'pelicula',
    subtipo: 'pelicula',
    subcategoria: 'Netflix',
    seasons: [],
    watchProgress: [],
    mainSection: sec.mainSection,
    genres: (enriched && enriched.genres) || [],
    requiresPlan: sec.requiresPlan,
    releaseYear: (enriched && enriched.releaseYear) || (meta && meta.year ? parseInt(meta.year, 10) : undefined),
    isFeatured: false,
    active: true,
    showInBanner: false,
    showInHalloween: false,
    halloweenKidsOnly: false,
    hasNewEpisodes: false,
    is4K: sec.is4K,
    is60FPS: false,
    latestUpdate: null,
    thumbnail: (enriched && enriched.thumbnail) || (meta && meta.posterUrl) || '',
    logo: '',
    customThumbnail: '',
    bannerImage: (enriched && enriched.bannerImage) || (meta && meta.backdropUrl) || '',
    tmdbThumbnail: (enriched && enriched.tmdbThumbnail) || (meta && meta.posterUrl) || '',
    tmdbRating: enriched ? enriched.tmdbRating : null,
    tmdbId: (enriched && enriched.tmdbId) || (meta && meta.tmdbId) || null,
    tmdbMediaType: 'movie',
    releaseDate: (enriched && enriched.releaseDate) || '',
    duration: (enriched && enriched.duration) || '',
    runtime: (enriched && enriched.runtime) || null,
    userScore: enriched ? enriched.userScore : null,
    director: (enriched && enriched.director) || '',
    cast: (enriched && enriched.cast) || [],
    tagline: (enriched && enriched.tagline) || '',
    certification: (enriched && enriched.certification) || '',
    trailerUrl: (enriched && enriched.trailerUrl) || '',
    createdAt: now,
    updatedAt: now
  };

  const ins = await col.insertOne(doc);
  return { ok: true, id: String(ins.insertedId), title: doc.title, mainSection: doc.mainSection };
}

function findMatchingTeamGSeries(existingDocs, folderName, tmdbId, helpers) {
  if (tmdbId) {
    const byId = existingDocs.find(d => Number(d.tmdbId) === Number(tmdbId));
    if (byId) return byId;
  }
  const sKey = helpers.strictSeriesKey(folderName);
  const lKey = helpers.looseSeriesKey(folderName);

  const exact = existingDocs.find(d => helpers.strictSeriesKey(d.title) === sKey);
  if (exact) return exact;

  if (lKey.length >= 4) {
    const loose = existingDocs.find(d => helpers.looseSeriesKey(d.title) === lKey);
    if (loose) return loose;
  }

  let best = null;
  let bestSim = 0.79;
  for (const d of existingDocs) {
    const dStrict = helpers.strictSeriesKey(d.title);
    if (sKey.length >= 7 && dStrict.length >= 7 && sKey.slice(0, 4) === dStrict.slice(0, 4)) {
      const sim = helpers.stringSimilarity(sKey, dStrict);
      if (sim > bestSim) {
        bestSim = sim;
        best = d;
      }
    }
  }
  return best;
}

function extractTeamGChapterOrder(ch) {
  const title = String((ch && ch.title) || '').trim();
  // 1. Explicit season-relative title like "Capítulo 8", "Episodio 12", "T5 E8" always wins over absolute anime numbering in URL
  let m = title.match(/^(?:episodio|cap[ií]tulo|ep\.?)\s*(\d{1,4})\b/i) || title.match(/^T\d{1,2}\s*E(\d{1,4})\b/i);
  if (m) return parseInt(m[1], 10);

  // 2. Otherwise inspect the video filename in the URL
  const rawUrl = String((ch && ch.url) || '').split('?')[0];
  const filename = rawUrl.split('/').pop() || '';
  m = filename.match(/(?:S|T)\d{1,2}[\s._-]*E(\d{1,4})/i)
    || filename.match(/(?:^|[^0-9])\d{1,2}x(\d{1,4})(?:[^0-9]|$)/i)
    || filename.match(/[A-Z]\d{1,2}X(\d{1,4})\.[a-z0-9]{2,4}$/i)
    || filename.match(/-\d+\.(\d{1,4})\.[a-z0-9]{2,4}$/i);
  if (m) return parseInt(m[1], 10);

  m = title.match(/\b(?:episodio|cap[ií]tulo|ep\.?)\s*(\d{1,4})\b/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

function sortTeamGSeasonChapters(chapters) {
  if (!Array.isArray(chapters) || chapters.length <= 1) return chapters;
  return chapters
    .map((ch, idx) => ({ ch, idx, ep: extractTeamGChapterOrder(ch) }))
    .sort((a, b) => {
      if (a.ep != null && b.ep != null && a.ep !== b.ep) return a.ep - b.ep;
      if (a.ep != null && b.ep == null) return 1;
      if (a.ep == null && b.ep != null) return -1;
      return a.idx - b.idx;
    })
    .map(x => x.ch);
}

async function syncEpisodesToTeamGPlay({ cfg, topFolder, seriesFolder, episodeItems, tmdbSeries, helpers, collectionOverride }) {
  const col = collectionOverride || await getTeamGVideosCollection();
  if (!col) return { skipped: 'no-db' };
  if (!Array.isArray(episodeItems) || episodeItems.length === 0) return { added: 0 };

  const typeInfo = mapFolderToTeamGPlaySeriesType(topFolder);
  const want4K = /\b4k\b/i.test(String(topFolder || ''));
  const tmdbId = tmdbSeries && tmdbSeries.tmdbId ? Number(tmdbSeries.tmdbId) : null;

  const existingSeriesDocs = await col.find(
    { tipo: { $ne: 'pelicula' } },
    { projection: { _id: 1, title: 1, tipo: 1, subcategoria: 1, tmdbId: 1, seasons: 1, trailerUrl: 1, is4K: 1 } }
  ).toArray();

  const qualityMatchedDocs = existingSeriesDocs.filter(d => Boolean(d.is4K) === want4K);
  const matched = findMatchingTeamGSeries(qualityMatchedDocs, seriesFolder, tmdbId, helpers);
  const now = new Date();

  if (matched) {
    const seasons = Array.isArray(matched.seasons) ? matched.seasons.map(s => ({
      seasonNumber: Number(s.seasonNumber) || 1,
      title: s.title || ('Temporada ' + (s.seasonNumber || 1)),
      chapters: Array.isArray(s.chapters) ? [...s.chapters] : []
    })) : [];

    let added = 0;
    let trailerUpdated = false;
    let nextTrailerUrl = matched.trailerUrl || '';

    for (const item of episodeItems) {
      if (item.isTrailer) {
        if (!nextTrailerUrl && item.directDropboxUrl) {
          nextTrailerUrl = item.directDropboxUrl;
          trailerUpdated = true;
        }
        continue;
      }
      const sNum = Number(item.season) || 1;
      let seasonObj = seasons.find(s => Number(s.seasonNumber) === sNum);
      if (!seasonObj) {
        seasonObj = { seasonNumber: sNum, title: 'Temporada ' + sNum, chapters: [] };
        seasons.push(seasonObj);
        seasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
      }

      const dup = seasonObj.chapters.some(ch => ch.url === item.directDropboxUrl || (item.chapterTitle && ch.title === item.chapterTitle));
      if (dup) continue;

      seasonObj.chapters.push({
        title: item.chapterTitle || ('Episodio ' + (item.episode || (seasonObj.chapters.length + 1))),
        url: item.directDropboxUrl,
        thumbnail: '',
        duration: '0:00',
        description: ''
      });
      seasonObj.chapters = sortTeamGSeasonChapters(seasonObj.chapters);
      added++;
    }

    if (added > 0 || trailerUpdated) {
      const upd = { seasons, updatedAt: now };
      if (added > 0) {
        upd.hasNewEpisodes = true;
        upd.latestUpdate = now;
      }
      if (trailerUpdated) upd.trailerUrl = nextTrailerUrl;
      await col.updateOne({ _id: matched._id }, { $set: upd });
    }
    return { ok: true, created: false, id: String(matched._id), title: matched.title, added };
  }

  // Series does NOT exist in TeamG Play -> create it automatically with TMDB & default subcategoria ("Netflix" for series)
  const enriched = tmdbId
    ? await fetchFullTmdbForTeamGPlay(cfg, 'tv', tmdbId, (tmdbSeries && tmdbSeries.title) || seriesFolder).catch(() => null)
    : null;

  const seasons = [];
  let customTrailer = '';
  let added = 0;

  for (const item of episodeItems) {
    if (item.isTrailer) {
      if (!customTrailer && item.directDropboxUrl) customTrailer = item.directDropboxUrl;
      continue;
    }
    const sNum = Number(item.season) || 1;
    let seasonObj = seasons.find(s => Number(s.seasonNumber) === sNum);
    if (!seasonObj) {
      seasonObj = { seasonNumber: sNum, title: 'Temporada ' + sNum, chapters: [] };
      seasons.push(seasonObj);
      seasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
    }
    seasonObj.chapters.push({
      title: item.chapterTitle || ('Episodio ' + (item.episode || (seasonObj.chapters.length + 1))),
      url: item.directDropboxUrl,
      thumbnail: '',
      duration: '0:00',
      description: ''
    });
    seasonObj.chapters = sortTeamGSeasonChapters(seasonObj.chapters);
    added++;
  }

  const newDoc = {
    title: (tmdbSeries && tmdbSeries.title) || (enriched && enriched.title) || seriesFolder,
    description: (enriched && enriched.description) || '',
    url: '',
    tipo: typeInfo.tipo,
    subtipo: typeInfo.subtipo,
    seasons,
    watchProgress: [],
    mainSection: 'POR_GENERO',
    genres: (enriched && enriched.genres) || [],
    requiresPlan: ['premium', 'cinefilo'],
    releaseYear: (enriched && enriched.releaseYear) || undefined,
    isFeatured: false,
    active: true,
    showInBanner: false,
    showInHalloween: false,
    halloweenKidsOnly: false,
    hasNewEpisodes: added > 0,
    is4K: want4K,
    is60FPS: false,
    latestUpdate: added > 0 ? now : null,
    thumbnail: (enriched && enriched.thumbnail) || (tmdbSeries && tmdbSeries.posterUrl) || '',
    logo: '',
    customThumbnail: '',
    bannerImage: (enriched && enriched.bannerImage) || (tmdbSeries && tmdbSeries.backdropUrl) || '',
    tmdbThumbnail: (enriched && enriched.tmdbThumbnail) || (tmdbSeries && tmdbSeries.posterUrl) || '',
    tmdbRating: enriched ? enriched.tmdbRating : null,
    tmdbId: tmdbId || (enriched && enriched.tmdbId) || null,
    tmdbMediaType: 'tv',
    releaseDate: (enriched && enriched.releaseDate) || '',
    duration: (enriched && enriched.duration) || '',
    runtime: (enriched && enriched.runtime) || null,
    userScore: enriched ? enriched.userScore : null,
    director: (enriched && enriched.director) || '',
    cast: (enriched && enriched.cast) || [],
    tagline: (enriched && enriched.tagline) || '',
    certification: (enriched && enriched.certification) || '',
    trailerUrl: customTrailer || (enriched && enriched.trailerUrl) || '',
    createdAt: now,
    updatedAt: now
  };
  if (typeInfo.defaultSubcategoria) {
    newDoc.subcategoria = typeInfo.defaultSubcategoria;
  }

  const ins = await col.insertOne(newDoc);
  return { ok: true, created: true, id: String(ins.insertedId), title: newDoc.title, subcategoria: newDoc.subcategoria || '', added };
}

function mapOttPlaylistToTeamGPlayMeta(playlistId, playlistName) {
  const pid = String(playlistId || '').trim();
  const pname = String(playlistName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (pid === '5c9b213d5897c57c' || /\bnetflix\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Netflix' };
  if (pid === '43312c015d305b33' || /\bprime/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Prime Video' };
  if (pid === 'a40cce1cf72e0189' || /\bdisney\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Disney' };
  if (pid === '3deaaa09fc2d2dca' || /\bhbo\b|\bmax\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'HBO Max' };
  if (pid === '4cb9116ecf29567e' || /\bapple\b|\bparamount\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Apple TV' };
  if (pid === '505e26ef759b45ac' || /\bretro\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Retro' };
  if (pid === '8ec45060457e1171' || /\banimadas\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Animadas' };
  if (pid === 'b87689f70498c659' || pid === '437a0bee8e51ba38' || /\blatinas\b|\baclamadas\b|\bhulu\b/.test(pname)) return { tipo: 'serie', subtipo: 'serie', subcategoria: 'Hulu y Otros' };
  if (pid === 'c960d3c40ebc3bb1' || pid === '35b8d62df344f473' || /\banimes?\b/.test(pname)) return { tipo: 'anime', subtipo: 'anime', subcategoria: null };
  if (pid === '133eb6eb02baf425' || /\basiaticas\b|\bdoramas?\b/.test(pname)) return { tipo: 'dorama', subtipo: 'dorama', subcategoria: 'Netflix' };
  if (pid === 'bd383b6632c66ff3' || /\bnovelas?\b/.test(pname)) return { tipo: 'novela', subtipo: 'novela', subcategoria: 'Netflix' };
  if (pid === '4bf392d88912ef02' || /\bkids\b/.test(pname)) return { tipo: 'zona kids', subtipo: 'zona kids', subcategoria: null };
  return null;
}

async function syncAssignedSeriesCategoryToTeamGPlay({ playlistId, playlistName, groupName, folderName, tmdbId, helpers, bumpLatestUpdate = true, collectionOverride }) {
  const mapped = mapOttPlaylistToTeamGPlayMeta(playlistId, playlistName);
  if (!mapped) return { skipped: 'unmapped-playlist' };
  const col = collectionOverride || await getTeamGVideosCollection();
  if (!col) return { skipped: 'no-db' };

  const existingSeriesDocs = await col.find(
    { tipo: { $ne: 'pelicula' } },
    { projection: { _id: 1, title: 1, tipo: 1, subtipo: 1, subcategoria: 1, tmdbId: 1 } }
  ).toArray();

  const matched =
    (groupName ? findMatchingTeamGSeries(existingSeriesDocs, groupName, tmdbId, helpers) : null) ||
    (folderName && folderName !== groupName ? findMatchingTeamGSeries(existingSeriesDocs, folderName, tmdbId, helpers) : null);
  if (!matched) return { skipped: 'not-found' };

  const now = new Date();
  const setFields = {
    tipo: mapped.tipo,
    subtipo: mapped.subtipo,
    updatedAt: now
  };
  if (bumpLatestUpdate) {
    setFields.hasNewEpisodes = true;
    setFields.latestUpdate = now;
  }
  const updateOp = { $set: setFields };
  if (mapped.subcategoria) {
    setFields.subcategoria = mapped.subcategoria;
  } else {
    updateOp.$unset = { subcategoria: '' };
  }
  await col.updateOne({ _id: matched._id }, updateOp);
  return { ok: true, id: String(matched._id), title: matched.title, tipo: mapped.tipo, subcategoria: mapped.subcategoria || '' };
}

module.exports = {
  getTeamGVideosCollection,
  syncMovieToTeamGPlay,
  syncEpisodesToTeamGPlay,
  mapOttPlaylistToTeamGPlayMeta,
  syncAssignedSeriesCategoryToTeamGPlay,
  getMovieSectionAndPlans,
  mapFolderToTeamGPlaySeriesType,
  findMatchingTeamGSeries,
  sortTeamGSeasonChapters
};
