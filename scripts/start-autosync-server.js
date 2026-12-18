'use strict';
const fs = require('fs');
const path = require('path');

if (!process.env.MONGODB_URI) {
  const envPath = path.resolve(__dirname, '..', '..', 'iptv-backend', '.env');
  if (fs.existsSync(envPath)) {
    const env = fs.readFileSync(envPath, 'utf8');
    const m = env.match(/MONGO_URI=(.+)/);
    if (m) process.env.MONGODB_URI = m[1].trim();
  }
}
process.env.PORT = process.env.PORT || '3999';
process.env.DROPBOX_AUTOSYNC_MS = process.env.DROPBOX_AUTOSYNC_MS || '60000';
process.env.OTT_PUBLIC_HOST = process.env.OTT_PUBLIC_HOST || 'ott.teamg.store';

require('../server');
