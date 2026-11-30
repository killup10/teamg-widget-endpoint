'use strict';
const assert = require('node:assert/strict');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const vm = require('node:vm');

delete process.env.MONGODB_URI;
process.env.ADMIN_KEY = 'xss-ssrf-test-admin';

const ottApi = require('../ott-api');
const androidAudio = require('../android-audio');

function extractFn(source, marker, endMarker) {
  const s = source.indexOf(marker);
  const e = source.indexOf(endMarker, s);
  assert.ok(s !== -1 && e !== -1, 'Missing slice: ' + marker);
  return source.slice(s, e);
}

(async () => {
  // ==========================================================================
  // 1. XSS Hardening across web/cabinet.html, admin/index.html, ott/index.html
  // ==========================================================================
  const cabinetHtml = fs.readFileSync('web/cabinet.html', 'utf8');
  const adminHtml = fs.readFileSync('admin/index.html', 'utf8');
  const ottHtml = fs.readFileSync('ott/index.html', 'utf8');

  const cabCtx = { document: { querySelectorAll: () => [] } };
  vm.createContext(cabCtx);
  vm.runInContext(extractFn(cabinetHtml, 'function esc(s)', 'function refresh()'), cabCtx);

  const payload = `'><img src=x onerror="alert(1)">" autofocus onfocus='steal()`;
  const cabEscaped = cabCtx.esc(payload);
  assert.ok(!cabEscaped.includes('<') && !cabEscaped.includes('>'), 'cabinet esc() must escape angle brackets');
  assert.ok(!cabEscaped.includes('"') && !cabEscaped.includes("'"), 'cabinet esc() must escape single and double quotes');

  const admCtx = {};
  vm.createContext(admCtx);
  vm.runInContext(extractFn(adminHtml, 'function esc(s)', 'document.getElementById("btnIn")'), admCtx);
  const admEscaped = admCtx.esc(payload);
  assert.ok(!admEscaped.includes('<') && !admEscaped.includes('>') && !admEscaped.includes('"') && !admEscaped.includes("'"),
    'admin esc() must escape angle brackets and quotes');

  assert.ok(ottHtml.includes("Dispositivo vinculado (' + escapeHtml(state.auth.login) + ')"),
    'ott/index.html must escape state.auth.login in statusEl.innerHTML');

  // Verify /api/ott/code/generate strips dangerous chars from deviceId
  let codeStatus, codeBody;
  await ottApi.handle(
    { method: 'POST', headers: {} },
    { writeHead(s) { codeStatus = s; }, end(raw) { codeBody = JSON.parse(raw); } },
    '/api/ott/code/generate',
    {},
    { deviceId: `tv_1'><img src=x onerror=alert(1)>`, name: `Sala ' Principal` }
  );
  assert.equal(codeStatus, 200);
  assert.equal(codeBody.ok, true);

  let codesListBody;
  await ottApi.handle(
    { method: 'GET', headers: { 'x-admin-key': process.env.ADMIN_KEY } },
    { writeHead() {}, end(raw) { codesListBody = JSON.parse(raw); } },
    '/api/ott/admin/codes',
    {},
    {}
  );
  const savedCode = codesListBody.codes[0];
  assert.ok(!/[<>'"]/.test(savedCode.deviceId), 'Sanitized deviceId must not contain HTML/quote characters');

  // ==========================================================================
  // 2. SSRF Hardening: Nested URLs, IPv6-mapped IPv4, Hex/Int IPs, DNS, 302s
  // ==========================================================================
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1:8080/internal',
    'http://172.16.5.4/secret',
    'http://192.168.1.1/admin',
    'http://100.64.0.1/cgnat',
    'http://0.0.0.0:3000/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::ffff:192.168.1.1]/',
    'http://[fe80::1]/',
    'http://[fd00::1]/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://metadata.google.internal/computeMetadata/v1/',
    // Nested unwrapStreamUrl SSRF bypass vector:
    'https://example.com/api/ott/stream?url=' + encodeURIComponent('http://169.254.169.254/latest/meta-data/'),
    'https://example.com/api/ott/stream?url=' + encodeURIComponent('https://cdn.example/api/ott/stream?url=' + encodeURIComponent('http://10.0.0.5/secret'))
  ];

  for (const bad of blockedUrls) {
    assert.equal(ottApi.isBlockedInternalUrl(bad), true, 'Must block internal/bypass URL: ' + bad);
  }

  // Loopback blocked when isProdRuntime is active
  process.env.RENDER = 'true';
  try {
    assert.equal(ottApi.isBlockedInternalUrl('http://127.0.0.1:3000/'), true);
    assert.equal(ottApi.isBlockedInternalUrl('http://localhost:3000/'), true);
    assert.equal(ottApi.isBlockedInternalUrl('http://[::1]:3000/'), true);
    assert.equal(ottApi.isBlockedInternalUrl('http://[::ffff:127.0.0.1]/'), true);
  } finally {
    delete process.env.RENDER;
  }

  // Public URLs must remain allowed
  assert.equal(ottApi.isBlockedInternalUrl('https://cdn.example.com/live/master.m3u8'), false);

  // /api/ott/audio-tracks and /api/ott/subtitles must reject nested SSRF URLs with 400
  for (const endpoint of ['/api/ott/audio-tracks', '/api/ott/subtitles']) {
    let st;
    const nestedSub = 'https://example.com/api/ott/stream?url=' + encodeURIComponent('http://169.254.169.254/secret.srt');
    await ottApi.handle(
      { method: 'GET', headers: {} },
      { writeHead(c) { st = c; }, end() {} },
      endpoint,
      { url: nestedSub },
      {}
    );
    assert.equal(st, 400, endpoint + ' must reject nested SSRF URL');
  }

  // android-audio probeTracks must reject nested SSRF URLs before spawning ffmpeg
  await assert.rejects(
    () => androidAudio.probeTracks('https://example.com/api/ott/stream?url=' + encodeURIComponent('http://169.254.169.254/video.mkv')),
    /no permitida/i
  );

  // DNS rebinding guard (safeDnsLookup) must block domains resolving to 127.0.0.1 or 169.254.169.254
  const origLookup = dns.lookup;
  dns.lookup = (host, opts, cb) => {
    const fn = typeof opts === 'function' ? opts : cb;
    if (host === 'rebind-loopback.example') return fn(null, [{ address: '127.0.0.1', family: 4 }]);
    if (host === 'rebind-meta.example') return fn(null, [{ address: '169.254.169.254', family: 4 }]);
    if (host === 'public-cdn.example') return fn(null, [{ address: '93.184.216.34', family: 4 }]);
    return origLookup.call(dns, host, opts, cb);
  };
  try {
    await new Promise((resolve) => {
      ottApi.safeDnsLookup('rebind-loopback.example', {}, (err) => {
        assert.ok(err && err.code === 'EBLOCKED', 'DNS rebinding to 127.0.0.1 must be blocked');
        resolve();
      });
    });
    await new Promise((resolve) => {
      ottApi.safeDnsLookup('rebind-meta.example', {}, (err) => {
        assert.ok(err && err.code === 'EBLOCKED', 'DNS rebinding to 169.254.169.254 must be blocked');
        resolve();
      });
    });
    await new Promise((resolve) => {
      ottApi.safeDnsLookup('public-cdn.example', {}, (err, addr) => {
        assert.equal(err, null);
        assert.equal(addr, '93.184.216.34');
        resolve();
      });
    });
  } finally {
    dns.lookup = origLookup;
  }

  // Redirect chain SSRF test: public /redirect -> 302 to http://169.254.169.254/ must be blocked with 400
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise(r => redirector.listen(0, '127.0.0.1', r));
  try {
    const hopOrigin = 'http://127.0.0.1:' + redirector.address().port + '/hop.m3u8';
    const hopStatus = await new Promise((resolve) => {
      let status = 0;
      ottApi.handleStream(
        { method: 'GET', headers: {} },
        { writeHead(s) { status = s; }, end() { resolve(status); }, once() {} },
        { url: hopOrigin }
      );
    });
    assert.equal(hopStatus, 400, 'handleStream must block 302 redirects to internal/metadata IPs');
  } finally {
    redirector.close();
  }

  console.log('XSS and SSRF hardening unit tests passed successfully.');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
