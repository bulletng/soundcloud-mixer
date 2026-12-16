// Unit tests for the Mixer's pure logic. Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../soundcloud-mixer.user.js');

const cfg = { ...M.DEFAULTS, excludeGenres: ['dubstep'], excludeTags: ['riddim'] };

test('splitTags handles quoted multi-word tags', () => {
  assert.deepEqual(M.splitTags('Electronic Techno "Melodic Techno"'), ['electronic', 'techno', 'melodic techno']);
  assert.deepEqual(M.splitTags(null), []);
});

test('genre exclusion checks the genre field, not tags', () => {
  assert.equal(M.excludedBy({ genre: 'Dubstep' }, cfg), 'dubstep');
  assert.equal(M.excludedBy({ genre: 'Melodic Dubstep' }, cfg), 'dubstep');
  // Future Garage tagged "dubstep" for reach must NOT be excluded.
  assert.equal(M.excludedBy({ genre: 'Future Garage', tag_list: 'dubstep "future garage"' }, cfg), null);
  // Tag exclusion needs a whole-tag match.
  assert.equal(M.excludedBy({ genre: 'Bass', tag_list: 'riddim heavy' }, cfg), 'tag: riddim');
  assert.equal(M.excludedBy({ genre: 'Bass', tag_list: 'riddimish' }, cfg), null);
});

test('detectSkips flags early moves to the next track only', () => {
  const tr = (id, sec) => ({ id, duration: sec * 1000, user_id: 9, user: { username: 'a' }, title: 't' + id });
  const items = [
    { played_at: 1_000_000, track: tr(1, 200) },            // next starts 30s later -> skip
    { played_at: 1_030_000, track: tr(2, 200) },            // next starts 190s later -> listened
    { played_at: 1_220_000, track: tr(3, 3600) },           // hour mix, 700s heard -> listened (>10 min)
    { played_at: 1_920_000, track: tr(4, 3600) },           // hour mix, 300s heard -> skip
    { played_at: 2_220_000, track: tr(5, 200) },            // last play: unknown, not a skip
  ];
  const skips = M.detectSkips(items.slice().reverse());     // API returns newest first
  assert.deepEqual(skips.map((s) => s.id), [1, 4]);
  assert.equal(skips[0].heard, 30);
});

test('mergeSkips de-duplicates by track and play time', () => {
  const a = [{ id: 1, at: 5 }];
  assert.equal(M.mergeSkips(a, [{ id: 1, at: 5 }, { id: 1, at: 6 }]).length, 2);
});

test('interleave drops seen ids, dedupes, and alternates sources', () => {
  const out = M.interleave({ a: [1, 2, 3], b: [3, 4, 5], c: [6] }, (id) => id === 2);
  assert.equal(new Set(out).size, out.length);
  assert.ok(!out.includes(2));
  assert.deepEqual([...out].sort(), [1, 3, 4, 5, 6]);
});

test('findSystemPlaylists and systemKind', () => {
  const found = M.findSystemPlaylists({ collection: [{ items: { collection: [
    { kind: 'system-playlist', urn: 'soundcloud:system-playlists:new-for-you:123', title: 'Daily Drops' },
    { kind: 'track', urn: 'soundcloud:tracks:1' },
  ] } }] });
  assert.deepEqual(Object.values(found), ['Daily Drops']);
  assert.equal(M.systemKind('soundcloud:system-playlists:new-for-you:123'), 'new-for-you');
  assert.equal(M.systemKind('soundcloud:system-playlists:trending-by-genre:pop'), 'trending-by-genre');
});

test('describe adds date and links to the other mixes only', () => {
  const urls = { 'Fresh Mix': 'https://x/fresh', 'Twin Mix': 'https://x/twin' };
  const d = M.describe({ ...cfg, public: true }, 'fresh', urls, new Date(2026, 10, 25));
  assert.match(d, /Last updated: Nov 25, 2026/);
  assert.match(d, /Twin Mix: https:\/\/x\/twin/);
  assert.doesNotMatch(d, /Fresh Mix: /);
  assert.doesNotMatch(M.describe({ ...cfg, public: false }, 'fresh', urls), /My other mixes/);
});

test('scoreArtists: reposts > likes, plays ignored, skips of loved tracks ignored', () => {
  const t = (id, aid) => ({ id, user_id: aid, user: { username: 'u' + aid } });
  const { score } = M.scoreArtists({
    likes: [t(1, 10), t(2, 20)],
    reposts: [t(3, 20)],
    skips: [{ id: 1, aid: 10 }, { id: 9, aid: 20 }],   // track 1 is liked -> ignored; 9 is not -> counts
    hidden: { tracks: {}, artists: {} },
    lovedTrackIds: new Set([1, 2, 3]),
    myId: 99,
  });
  assert.equal(score.get(10), 1);       // one like, its skip ignored as "heard too much"
  assert.equal(score.get(20), 1 + 3 - 1);
});
