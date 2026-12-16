'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

delete process.env.MONGODB_URI;
process.env.ADMIN_KEY = 'test-activated-date-admin';
process.env.TOKEN_SECRET = 'test-activated-date-secret';

const store = require('../ott-store');
const api = require('../ott-api');

function request(method, pathname, query = {}, body = {}, admin = false) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      headers: {
        host: 'localhost',
        ...(admin ? { 'x-admin-key': process.env.ADMIN_KEY } : {})
      }
    };
    let status = 200;
    let raw = '';
    const res = {
      writeHead(code) { status = code; },
      setHeader() {},
      end(chunk) {
        if (chunk) raw += chunk;
        try {
          resolve({ status, body: raw ? JSON.parse(raw) : {} });
        } catch {
          resolve({ status, body: raw });
        }
      }
    };
    api.handle(req, res, pathname, query, body).catch(reject);
  });
}

(async () => {
  const cols = await store.init();
  const salt = '12345678';
  await cols.users.insertOne({
    _id: 'u_act_1',
    login: 'cliente_act',
    salt,
    pass: store.hashPass('123456', salt),
    role: 'fake',
    active: true,
    created: '2026-11-01T10:00:00.000Z'
  });
  await cols.playlists.insertOne({
    _id: 'pl_act_1',
    name: 'Plan Principal',
    url: 'https://example.com/main.m3u',
    created: '2026-11-01T10:00:00.000Z'
  });
  await cols.playlists.insertOne({
    _id: 'pl_act_2',
    name: 'Plan Extra',
    url: 'https://example.com/extra.m3u',
    created: '2026-11-01T10:00:00.000Z'
  });

  // 1. Dispositivo legado ya existente en BD (solo tiene created, sin activatedAt)
  await cols.devices.insertOne({
    _id: 'tv_legacy_login',
    userId: 'u_act_1',
    name: 'Samsung Smart TV',
    platform: 'Samsung Smart TV (Tizen)',
    playlists: ['pl_act_1'],
    created: '2026-11-20T14:30:00.000Z',
    lastSeen: '2026-12-15T11:52:49.181Z'
  });

  // 2. Dispositivo legado re-activado por código anteriormente (en cols.codes tiene activatedAt más reciente que created)
  await cols.devices.insertOne({
    _id: 'tv_legacy_code',
    userId: 'u_act_1',
    name: 'LG webOS TV',
    platform: 'LG webOS',
    playlists: ['pl_act_1'],
    created: '2026-10-05T12:00:00.000Z',
    lastSeen: '2026-12-15T18:00:00.000Z'
  });
  await cols.codes.insertOne({
    _id: 'code_hist_1',
    code: '111-222',
    codeRaw: '111222',
    deviceId: 'tv_legacy_code',
    userId: 'u_act_1',
    activated: true,
    activatedAt: '2026-12-03T16:15:00.000Z',
    expiresAt: Date.now() - 3600000
  });

  // 3. Nueva activación por código guarda activatedAt y no cambia cuando la TV abre el feed o el admin edita nota/vencimiento
  const gen = await request('POST', '/api/ott/code/generate', {}, {
    deviceId: 'tv_new_code',
    name: 'Sony Android TV',
    platform: 'Android TV'
  });
  assert.equal(gen.status, 200);

  const act = await request('POST', '/api/ott/admin/code/activate', {}, {
    code: gen.body.code,
    userId: 'u_act_1',
    note: 'Sala Juan',
    playlistIds: ['pl_act_1']
  }, true);
  assert.equal(act.status, 200);

  let ov = await request('GET', '/api/ott/admin/overview', {}, {}, true);
  assert.equal(ov.status, 200);

  const dLegacyLogin = ov.body.devices.find(d => d.id === 'tv_legacy_login');
  const dLegacyCode = ov.body.devices.find(d => d.id === 'tv_legacy_code');
  const dNewCode = ov.body.devices.find(d => d.id === 'tv_new_code');

  assert.equal(dLegacyLogin.activatedAt, '2026-11-20T14:30:00.000Z', 'Dispositivo existente debe usar created como fecha de activación');
  assert.equal(dLegacyCode.activatedAt, '2026-12-03T16:15:00.000Z', 'Dispositivo existente activado por código debe recuperar activatedAt de codes');
  assert.ok(dNewCode.activatedAt, 'Nuevo dispositivo activado por código debe tener activatedAt');
  const originalNewActivatedAt = dNewCode.activatedAt;

  // Editar nota, vencimiento manual y listas NO debe sobrescribir la fecha de activación
  await new Promise(r => setTimeout(r, 15));
  await request('PUT', '/api/ott/admin/device', {}, {
    id: 'tv_legacy_login',
    note: 'TV Dormitorio',
    paymentDueDate: '2027-01-20',
    userId: 'u_act_1'
  }, true);
  await request('POST', '/api/ott/admin/assign', {}, {
    deviceId: 'tv_legacy_login',
    playlistIds: ['pl_act_1', 'pl_act_2']
  }, true);
  await request('POST', '/api/ott/admin/assign', {}, {
    deviceId: 'tv_new_code',
    playlistIds: ['pl_act_1', 'pl_act_2']
  }, true);

  // Polling y feed actualizan lastSeen pero conservan intacto activatedAt
  const st = await request('GET', '/api/ott/code/status', { code: gen.body.code, deviceId: 'tv_new_code' });
  assert.equal(st.status, 200);
  await request('GET', '/api/ott/feed', { token: st.body.token, deviceId: 'tv_new_code' });

  ov = await request('GET', '/api/ott/admin/overview', {}, {}, true);
  const dLegacyLoginAfter = ov.body.devices.find(d => d.id === 'tv_legacy_login');
  const dNewCodeAfter = ov.body.devices.find(d => d.id === 'tv_new_code');
  assert.equal(dLegacyLoginAfter.activatedAt, '2026-11-20T14:30:00.000Z', 'Editar listas/vencimiento no debe alterar fecha de activación existente');
  assert.equal(dLegacyLoginAfter.paymentDueDate, '2027-01-20');
  assert.equal(dNewCodeAfter.activatedAt, originalNewActivatedAt, 'Abrir la app (lastSeen) o editar listas no debe alterar activatedAt');

  // 4. Verificar formato visual y reemplazo de "visto:" por "fecha activado:" en web/cabinet.html y admin/index.html
  const cabinetHtml = fs.readFileSync('web/cabinet.html', 'utf8');
  const adminHtml = fs.readFileSync('admin/index.html', 'utf8');

  assert.ok(!cabinetHtml.includes('visto:'), 'web/cabinet.html ya no debe mostrar "visto:"');
  assert.ok(cabinetHtml.includes('fecha activado: '), 'web/cabinet.html debe mostrar "fecha activado: "');
  assert.ok(!adminHtml.includes('visto:'), 'admin/index.html ya no debe mostrar "visto:"');
  assert.ok(adminHtml.includes('fecha activado: '), 'admin/index.html debe mostrar "fecha activado: "');

  const startIdx = cabinetHtml.indexOf('function isValidIsoDate(val)');
  const endIdx = cabinetHtml.indexOf('function getDeviceEffectiveDueDate');
  assert.ok(startIdx !== -1 && endIdx !== -1);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(cabinetHtml.slice(startIdx, endIdx), ctx);

  // 2026-12-16T01:30:00.000Z en UTC equivale a 15/12/2026 20:30 en Lima (UTC-5)
  assert.equal(ctx.formatDeviceActivatedDate({ activatedAt: '2026-12-16T01:30:00.000Z' }), '15/12/2026');
  assert.equal(ctx.formatDeviceActivatedDate({ created: '2026-11-20T14:30:00.000Z' }), '20/11/2026');
  assert.equal(ctx.formatDeviceActivatedDate({}), '-');
  assert.ok(ctx.buildDeviceActivatedTitle({
    activatedAt: '2026-12-16T01:30:00.000Z',
    lastSeen: '2026-12-16T03:45:00.000Z'
  }).includes('Activado: 15/12/2026 20:30'));

  console.log('✓ device-activated-date.test.js: Todos los casos de fecha activado verificados correctamente.');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
