// Read-only smoke test: runs the real mix builders against your account from Node,
// with a fake "browser" around them. Never saves a playlist.
// Usage: node tests/smoke.js <path to a .env with SC_OAUTH_TOKEN> <client_id> [fresh|twins|new]
const fs = require('node:fs');

const [envPath, clientId, which = 'new'] = process.argv.slice(2);
const token = fs.readFileSync(envPath, 'utf8').match(/^SC_OAUTH_TOKEN=(.*)$/m)[1].trim();

const mem = {};
globalThis.GM_getValue = (k) => mem[k];
globalThis.GM_setValue = (k, v) => { mem[k] = v; };
globalThis.document = { cookie: 'oauth_token=' + encodeURIComponent(token) };
performance.getEntriesByType = () => [{ name: `https://api-v2.soundcloud.com/me?client_id=${clientId}` }];
globalThis.module = module;  // makes the userscript export instead of mounting UI

const M = require('../soundcloud-mixer.user.js');

(async () => {
  const log = (m) => console.log(m);
  const s = await M.loadSession(log);
  const res = await M.BUILDERS[which](s, log);
  console.log(`\n${which}: ${res.tracks.length} tracks, e.g.`);
  res.tracks.slice(0, 8).forEach((t) => console.log(`   ${t.user.username} - ${t.title}  [${t.genre}]`
    + (res.notes ? '  ' + res.notes.get(t.id) : '')));
  const bad = res.tracks.filter((t) => M.excludedBy(t, s.cfg));
  console.log(`excluded-genre tracks that slipped through: ${bad.length}`);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
