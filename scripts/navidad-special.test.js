const assert = require('node:assert/strict');
const ottApi = require('../ott-api');

// 1. Verify constants and detectors
assert.equal(ottApi.HALLOWEEN_ORANGE, '#ff6a00');
assert.equal(ottApi.NAVIDAD_RED, '#e11d48');
assert.equal(ottApi.isNavidad({ name: '🎄 Especial Navidad' }), true);
assert.equal(ottApi.isNavidad({ name: 'Especial Diciembre', badge: 'NAVIDAD' }), true);
assert.equal(ottApi.isNavidad({ name: 'Cine 2026', badge: '' }), false);

// 2. Verify auto-inclusion in all plans while active (and exclusion after expiry)
const pls = [
  { _id: 'gplay', name: 'TeamG Gplay' },
  { _id: 'vip', name: 'Cine 4K UHD', recentAdditions: [{ name: 'Pelicula 4K', title: 'Pelicula 4K', addedAt: new Date().toISOString() }] },
  { _id: 'nav26', name: '🎄 Especial Navidad', color: '#e11d48', badge: 'NAVIDAD', allPlans: true, expiresAt: '2099-01-07', recentAdditions: [{ name: 'Klaus (2019)', title: 'Klaus (2019)', addedAt: new Date().toISOString() }] },
  { _id: 'hw26', name: '🎃 Halloween', color: '#ff6a00', badge: 'HALLOWEEN', expiresAt: '2020-11-02' }
];

// Client on Basic Plan (only 'gplay' explicitly assigned) MUST still receive '🎄 Especial Navidad'
const basicAssigned = ottApi.buildAssignedPlaylists(pls, ['gplay']);
assert.deepEqual(basicAssigned.map(p => p.id), ['gplay', 'nav26']);
const navEntry = basicAssigned.find(p => p.id === 'nav26');
assert.equal(navEntry.color, '#e11d48');
assert.equal(navEntry.badge, 'NAVIDAD');

// Showcase (locked VIP upsells) must NOT lock Especial Navidad since all plans have it
const showcase = ottApi.buildCatalogShowcase(pls, ['gplay']);
assert.equal(showcase.some(item => item.playlistId === 'nav26'), false, 'Especial Navidad must not appear as locked VIP showcase');
assert.equal(showcase.some(item => item.playlistId === 'vip'), true, 'Unassigned VIP playlist still appears in showcase');

// Expired Navidad playlist must NOT be included
const expiredNav = { _id: 'nav_old', name: '🎄 Especial Navidad', allPlans: true, expiresAt: '2020-01-07' };
assert.equal(ottApi.isAutoAllPlansPlaylist(expiredNav), false);
assert.deepEqual(ottApi.buildAssignedPlaylists([pls[0], expiredNav], ['gplay']).map(p => p.id), ['gplay']);

console.log('Navidad special playlist and all-plans auto-inclusion unit tests pass successfully.');
