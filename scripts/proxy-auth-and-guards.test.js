'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

delete process.env.MONGODB_URI;
process.env.ADMIN_KEY = 'proxy-guard-test-admin';

const ottApi = require('../ott-api');
const ottStore = require('../ott-store');
const ottMusic = require('../ott-music');
const androidAudio = require('../android-audio');

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  const chunks = [];
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
  };
  res.write = (c) => {
    if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    return true;
  };
  res.end = (c) => {
    if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    res.writableEnded = true;
    res.body = Buffer.concat(chunks);
    res.emit('finish');
    res.emit('close');
  };
  return res;
}

(async () => {
  // 1. HMAC Proxy Ticket signing, scope checking & expiration
  const streamTicket = ottApi.signProxyTicket('stream', 3600);
  assert.equal(ottApi.verifyProxyTicket(streamTicket, ['stream']), true, 'Valid stream ticket must pass');
  assert.equal(ottApi.verifyProxyTicket(streamTicket, ['music']), false, 'Mismatched scope must fail');
  assert.equal(ottApi.verifyProxyTicket(streamTicket.slice(0, -1) + (streamTicket.endsWith('a') ? 'b' : 'a'), ['stream']), false, 'Tampered ticket must fail');
  const expiredTicket = '1000.stream.000000000000000000000000';
  assert.equal(ottApi.verifyProxyTicket(expiredTicket, ['stream']), false, 'Expired ticket must fail');

  // 2. Zero-disruption catalog fallback vs blocking unknown external abuse
  const cols = await ottStore.init();
  await cols.playlists.insertOne({
    _id: 'pl_test_cat',
    name: 'Cine Oficial',
    customM3u: '#EXTM3U\n#EXTINF:-1 tvg-logo="http://covers.mi-cdn-cliente.net/p1.jpg",Pelicula 1\nhttp://vod.mi-cdn-cliente.net/movies/p1.mkv\n'
  });
  ottApi.invalidateCatalogHostIndex();

  // Unauthenticated external attacker trying to proxy arbitrary third-party host -> 403 Forbidden
  const evilAccess = await ottApi.authorizeMediaProxyRequest(
    { headers: {} },
    {},
    'https://attacker-pirate-host.example/10gb-file.mkv'
  );
  assert.equal(evilAccess.ok, false, 'Unknown external host without auth must be rejected');

  // Pre-update customer TV playing a stream from the OTT catalog's own M3U host -> Allowed (zero client impact!)
  const catalogAccess = await ottApi.authorizeMediaProxyRequest(
    { headers: {} },
    {},
    'http://vod.mi-cdn-cliente.net/movies/otra-peli.mkv'
  );
  assert.equal(catalogAccess.ok, true, 'Known catalog upstream host must remain allowed for pre-update TVs');

  // Signed ticket allows authorized CDN edge segment even on a dynamic edge hostname
  const authedEdgeAccess = await ottApi.authorizeMediaProxyRequest(
    { headers: {} },
    { pt: streamTicket },
    'https://edge-node-44.cdn-provider.example/seg-001.ts'
  );
  assert.equal(authedEdgeAccess.ok, true, 'Signed proxy ticket must authorize dynamic CDN edge segments');

  // /api/ott/audio-tracks blocks unauthenticated unknown URLs with 403 before touching FFmpeg
  const probeBlockedRes = makeRes();
  await ottApi.handle(
    { method: 'GET', headers: {} },
    probeBlockedRes,
    '/api/ott/audio-tracks',
    { url: 'https://evil-unassigned.example/movie.mkv' },
    {}
  );
  assert.equal(probeBlockedRes.statusCode, 403, '/api/ott/audio-tracks must reject unauthorized arbitrary URLs');

  // /api/ott/subtitles blocks unauthenticated unknown URLs with 403
  const subBlockedRes = makeRes();
  await ottApi.handle(
    { method: 'GET', headers: {} },
    subBlockedRes,
    '/api/ott/subtitles',
    { url: 'https://evil-unassigned.example/sub.srt' },
    {}
  );
  assert.equal(subBlockedRes.statusCode, 403, '/api/ott/subtitles must reject unauthorized arbitrary URLs');

  // 3. Music Open Redirect closed while preserving trusted music CDNs & signed tickets
  const phishingRes = makeRes();
  await ottMusic.handleMusicStream(
    { method: 'GET', headers: {} },
    phishingRes,
    '/api/ott/music/stream.mp4',
    { src: 'https://fake-login-phishing.evil.example/steal' }
  );
  assert.equal(phishingRes.statusCode, 403, 'Arbitrary ?src= domain must NOT 302 redirect');
  assert.equal(phishingRes.headers.location, undefined);

  const dropboxMusicRes = makeRes();
  await ottMusic.handleMusicStream(
    { method: 'GET', headers: {} },
    dropboxMusicRes,
    '/api/ott/music/stream.mp4',
    { src: 'https://www.dropbox.com/s/abc123/cancion.m4a?dl=0' }
  );
  assert.equal(dropboxMusicRes.statusCode, 302, 'Trusted Dropbox music track must still redirect cleanly');
  assert.ok(dropboxMusicRes.headers.location.includes('dl=1'));

  const musicTicket = ottApi.signProxyTicket('music', 3600);
  const signedCustomMusicRes = makeRes();
  await ottMusic.handleMusicStream(
    { method: 'GET', headers: {} },
    signedCustomMusicRes,
    '/api/ott/music/stream.mp4',
    { src: 'https://custom-audio-cdn.example/song.m4a', pt: musicTicket }
  );
  assert.equal(signedCustomMusicRes.statusCode, 302, 'Server-signed pt ticket must allow custom music directUrl');

  // 4. Image proxy (/api/ott/img): rejects non-images (415), rejects >2MB (413), blocks unknown hotlinkers (403), serves valid JPEG (200) + HEAD/304
  const root = path.resolve(__dirname, '..');
  const serverRequire = createRequire(path.join(root, 'server.js'));
  let serverHandler = null;
  let mockImgPayload = { status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]) };
  const mockHttp = {
    createServer(fn) { serverHandler = fn; return { listen() {} }; },
    get(target, opts, cb) {
      const reqEvt = new EventEmitter();
      reqEvt.destroy = () => {};
      process.nextTick(() => {
        const up = new EventEmitter();
        up.statusCode = mockImgPayload.status;
        up.headers = mockImgPayload.headers;
        up.resume = () => {};
        up.destroy = () => {};
        cb(up);
        if (mockImgPayload.body) up.emit('data', mockImgPayload.body);
        up.emit('end');
      });
      return reqEvt;
    }
  };
  const srvCtx = {
    require: (name) => {
      if (name === 'http' || name === 'https') return mockHttp;
      if (name === './ott-api') return ottApi;
      return serverRequire(name);
    },
    __dirname: root,
    process: { env: {} },
    URL, Buffer, ArrayBuffer, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} }
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), srvCtx);

  // 4a. Unauthorized unknown image host without same-site Referer or token -> 403
  const hotlinkRes = makeRes();
  serverHandler({ method: 'GET', url: '/api/ott/img?url=' + encodeURIComponent('https://random-unrelated-site.example/pic.jpg'), headers: {} }, hotlinkRes);
  await new Promise(r => hotlinkRes.once('close', r));
  assert.equal(hotlinkRes.statusCode, 403, 'Unknown image host without auth/referer must return 403');

  // 4b. Non-image Content-Type (text/plain) on an allowed host -> 415 Unsupported Media Type
  mockImgPayload = { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('not an image') };
  const txtImgRes = makeRes();
  serverHandler({ method: 'GET', url: '/api/ott/img?url=' + encodeURIComponent('https://images.unsplash.com/fake.txt'), headers: {} }, txtImgRes);
  await new Promise(r => txtImgRes.once('close', r));
  assert.equal(txtImgRes.statusCode, 415, 'Non-image response must be rejected with 415');

  // 4c. Oversized >2MB image -> 413 Payload Too Large
  mockImgPayload = { status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.alloc(2 * 1024 * 1024 + 64, 0xFF) };
  const bigImgRes = makeRes();
  serverHandler({ method: 'GET', url: '/api/ott/img?url=' + encodeURIComponent('https://images.unsplash.com/huge.jpg'), headers: {} }, bigImgRes);
  await new Promise(r => bigImgRes.once('close', r));
  assert.equal(bigImgRes.statusCode, 413, 'Images larger than 2 MB must be aborted with 413');

  // 4d. Valid JPEG from catalog cover host -> 200 OK + ETag + 304 on If-None-Match
  const validJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9]);
  mockImgPayload = { status: 200, headers: { 'content-type': 'image/jpeg' }, body: validJpeg };
  const okImgRes = makeRes();
  serverHandler({ method: 'GET', url: '/api/ott/img?url=' + encodeURIComponent('http://covers.mi-cdn-cliente.net/p1.jpg'), headers: {} }, okImgRes);
  await new Promise(r => okImgRes.once('close', r));
  assert.equal(okImgRes.statusCode, 200, 'Catalog cover host JPEG must succeed without breaking legacy TVs');
  assert.deepEqual(okImgRes.body, validJpeg);
  assert.ok(okImgRes.headers.etag, 'Cached image must include ETag');

  const cached304Res = makeRes();
  serverHandler({
    method: 'GET',
    url: '/api/ott/img?url=' + encodeURIComponent('http://covers.mi-cdn-cliente.net/p1.jpg'),
    headers: { 'if-none-match': okImgRes.headers.etag }
  }, cached304Res);
  await new Promise(r => cached304Res.once('close', r));
  assert.equal(cached304Res.statusCode, 304, 'Repeat image load with ETag must return 304 Not Modified (0 bytes)');

  // 5. Frontend TV helper appendOttProxyAuth preserves ?url= prefix and catalog-images.js unwraps cleanly
  const ottHtml = fs.readFileSync(path.join(root, 'ott', 'index.html'), 'utf8');
  const fnStart = ottHtml.indexOf('function resolveIconUrl(');
  const fnEnd = ottHtml.indexOf('function fitTvImage(', fnStart);
  const tvCtx = {
    API_BASE: 'https://ott.teamg.store',
    navigator: { userAgent: 'Mozilla/5.0 (SmartTV; NetCast)' },
    window: { location: { protocol: 'http:' } },
    isSmartTvDevice: () => true,
    state: { auth: { token: 'v1.tok.sig', deviceId: 'lg_sala_1' } }
  };
  vm.runInNewContext(ottHtml.slice(fnStart, fnEnd), tvCtx);
  const proxiedStream = tvCtx.appendOttProxyAuth('https://ott.teamg.store/api/ott/stream.m3u8?url=http%3A%2F%2Flive%2F1.m3u8');
  assert.ok(proxiedStream.startsWith('https://ott.teamg.store/api/ott/stream.m3u8?url='), 'Must keep ?url= first');
  assert.ok(proxiedStream.includes('&token=v1.tok.sig&deviceId=lg_sala_1'), 'Must append token and deviceId');

  const wrappedImg = tvCtx.resolveIconUrl('https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.webp');
  assert.ok(wrappedImg.includes('/api/ott/img?url=') && wrappedImg.includes('&token=v1.tok.sig'));

  const catWin = { navigator: { userAgent: 'NetCast' }, setTimeout: () => 1, clearTimeout: () => {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'ott', 'catalog-images.js'), 'utf8'), { window: catWin });
  assert.equal(
    catWin.TeamGCatalogImages.thumbnail(wrappedImg),
    'https://is1-ssl.mzstatic.com/image/thumb/a/200x200bb.jpg',
    'catalog-images.js must unwrap /api/ott/img?url=...&token=... cleanly without corrupting image URL'
  );

  console.log('proxy-auth-and-guards: OK');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
