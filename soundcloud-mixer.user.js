// ==UserScript==
// @name         SoundCloud Mixer
// @namespace    soundcloud-mixer
// @version      0.1.0
// @description  Build no-repeat SoundCloud playlists (Fresh Mix, Twin Mix, New Releases) and hide tracks you're done with.
// @homepageURL  https://github.com/bulletng/soundcloud-mixer
// @supportURL   https://github.com/bulletng/soundcloud-mixer/issues
// @updateURL    https://raw.githubusercontent.com/bulletng/soundcloud-mixer/main/soundcloud-mixer.user.js
// @downloadURL  https://raw.githubusercontent.com/bulletng/soundcloud-mixer/main/soundcloud-mixer.user.js
// @license      MIT
// @match        https://soundcloud.com/*
// @inject-into  page
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * How this works, in short:
 * - It runs inside soundcloud.com, as you, using your normal login. It talks to the
 *   same internal API (api-v2.soundcloud.com) the website itself uses.
 * - Everything it remembers (what you've heard, skips, hidden tracks, settings)
 *   is kept in Violentmonkey's storage on this computer only.
 * - The internal API is unofficial and can change without notice.
 */

(function () {
  'use strict';

  // ------------------------------------------------------------------ settings

  const MIX_KEYS = ['fresh', 'twins', 'new'];

  const DEFAULTS = {
    public: true,
    excludeGenres: ['dubstep'],   // matched against the track's genre field only
    excludeTags: [],              // matched against whole tags (uploaders over-tag, so use sparingly)
    skipArtistAfter: 3,           // leave out artists after this many skips (never-liked tracks only)
    hideArtistAfter: 2,           // ...or after this many "Not for me" tracks
    maxMinutes: 0,                // 0 = no limit, long mixes allowed
    maxPerArtist: 2,
    sizes: { fresh: 50, twins: 50, new: 40 },
    titles: { fresh: 'Fresh Mix', twins: 'Twin Mix', new: 'New Releases' },
    newDays: 30,
    newArtists: 40,
    twinsPerMix: 8,
    descriptions: {
      fresh: "Hey! I wrote some scripts that build this mix out of music I've never listened to before, pulled from SoundCloud's recommendations, tracks related to the stuff I like, and my feed. It's updated regularly as I listen through it, so nothing repeats. If you like it, please let me know, and I'd love for you to check out my other mixes!",
      twins: "Hey! I wrote some scripts that find the listeners whose likes overlap the most with mine (my \"taste twins\"), then build this mix from what they've been liking lately. Only tracks I haven't heard yet. It's updated regularly as I listen through it. If you like it, please let me know, and I'd love for you to check out my other mixes!",
      new: "Hey! I wrote some scripts that check the artists I like and repost the most for anything they've uploaded in the last month, newest first, skipping anything I've already heard. It's updated regularly as new music drops. If you like it, please let me know, and I'd love for you to check out my other mixes!",
    },
  };

  const API = 'https://api-v2.soundcloud.com';
  const MIN_SECONDS = 60;          // skip snippets and intros
  const REQUEST_GAP_MS = 500;      // at most ~2 requests per second
  const SKIP_FRACTION = 0.5;       // moved on before half the track = skipped
  const SKIP_MAX_SECONDS = 600;    // ...but 10 minutes into a long mix counts as listened
  const TWIN_CACHE_DAYS = 7;
  const WEIGHT = { repost: 3, like: 1, skip: -1, hidden: -3 };
  const SYSTEM_KINDS = {           // personalized system playlists; genre charts left out on purpose
    'new-for-you': 'Daily Drops', 'weekly': 'Weekly Wave', 'your-moods': 'Your Mixes',
    'personalized-tracks': 'Related sets', 'artist-stations': 'Stations', 'liked-by': 'Picks',
  };

  // ------------------------------------------------------------------ storage

  const store = {
    get(key, fallback) {
      try { const v = GM_getValue(key); return v === undefined ? fallback : v; } catch (e) { return fallback; }
    },
    set(key, value) { GM_setValue(key, value); },
  };

  function loadConfig() {
    const saved = store.get('config', {});
    const cfg = { ...DEFAULTS, ...saved };
    for (const k of ['sizes', 'titles', 'descriptions']) cfg[k] = { ...DEFAULTS[k], ...(saved[k] || {}) };
    return cfg;
  }

  // ------------------------------------------------------------------ pure helpers (unit-tested)

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  function splitTags(tagList) {
    // "Electronic Techno \"Melodic Techno\"" -> ['electronic', 'techno', 'melodic techno']
    const out = [];
    const re = /"([^"]+)"|(\S+)/g;
    let m;
    while ((m = re.exec(tagList || ''))) out.push((m[1] || m[2]).toLowerCase());
    return out;
  }

  /** What excludes this track, or null. Genres check the genre field only. */
  function excludedBy(track, cfg) {
    const genre = norm(track.genre);
    for (const g of cfg.excludeGenres) if (norm(g) && genre.includes(norm(g))) return g;
    const tags = new Set(splitTags(track.tag_list).map(norm));
    for (const t of cfg.excludeTags) if (norm(t) && tags.has(norm(t))) return 'tag: ' + t;
    return null;
  }

  const durationSec = (t) => (t.full_duration || t.duration || 0) / 1000;

  /** Infer skips from play history: the next play started before you got far into this one. */
  function detectSkips(items) {
    const plays = items.filter((i) => i && i.track && i.played_at).sort((a, b) => a.played_at - b.played_at);
    const skips = [];
    for (let i = 0; i < plays.length - 1; i++) {
      const t = plays[i].track;
      const heard = (plays[i + 1].played_at - plays[i].played_at) / 1000;
      const dur = durationSec(t);
      if (dur && heard < Math.min(dur * SKIP_FRACTION, SKIP_MAX_SECONDS)) {
        skips.push({
          id: t.id, at: plays[i].played_at, heard: Math.round(heard), dur: Math.round(dur),
          aid: t.user_id, artist: (t.user || {}).username || '', title: t.title || '',
          genre: t.genre || '', tags: t.tag_list || '',
        });
      }
    }
    return skips;
  }

  function mergeSkips(saved, fresh) {
    const key = (s) => s.id + ':' + s.at;
    const have = new Set(saved.map(key));
    return saved.concat(fresh.filter((s) => !have.has(key(s)))).slice(-5000);
  }

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function sample(arr, n) { return shuffle(arr.slice()).slice(0, Math.max(0, n)); }

  /** Drop seen ids, shuffle each source, then take one from each source in turn. */
  function interleave(sources, isSeen) {
    const pools = Object.values(sources).map((ids) => shuffle([...new Set(ids)].filter((id) => !isSeen(id))));
    const out = [];
    const taken = new Set();
    while (pools.some((p) => p.length)) {
      for (const p of pools) {
        while (p.length) {
          const id = p.pop();
          if (!taken.has(id)) { taken.add(id); out.push(id); break; }
        }
      }
    }
    return out;
  }

  function findSystemPlaylists(node, found = {}) {
    if (Array.isArray(node)) node.forEach((n) => findSystemPlaylists(n, found));
    else if (node && typeof node === 'object') {
      const urn = node.urn || '';
      if ((node.kind === 'system-playlist' || urn.includes('system-playlists')) && urn) {
        found[urn] = node.title || node.short_title || urn;
      }
      Object.values(node).forEach((v) => findSystemPlaylists(v, found));
    }
    return found;
  }

  const systemKind = (urn) => urn.split('system-playlists:')[1]?.split(':')[0];

  function describe(cfg, key, playlistUrls, today = new Date()) {
    const title = cfg.titles[key];
    const parts = [(cfg.descriptions[key] || '').trim()];
    const month = today.toLocaleString('en-US', { month: 'short' });
    parts.push(`Last updated: ${month} ${today.getDate()}, ${today.getFullYear()}`);
    const others = Object.entries(playlistUrls).filter(([t, u]) => t !== title && u).map(([t, u]) => `${t}: ${u}`);
    if (others.length && cfg.public) parts.push('My other mixes:\n' + others.join('\n'));
    return parts.filter(Boolean).join('\n\n');
  }

  /** Artist scores from what you chose to do; plays don't count (they're often background). */
  function scoreArtists({ likes, reposts, skips, hidden, lovedTrackIds, myId }) {
    const score = new Map();
    const names = new Map();
    const add = (aid, w, name) => {
      if (!aid || aid === myId) return;
      score.set(aid, (score.get(aid) || 0) + w);
      if (name) names.set(aid, name);
    };
    reposts.forEach((t) => add(t.user_id, WEIGHT.repost, (t.user || {}).username));
    likes.forEach((t) => add(t.user_id, WEIGHT.like, (t.user || {}).username));
    // A skip of a track you liked or reposted is probably "heard it too much", not "dislike".
    skips.filter((s) => !lovedTrackIds.has(s.id)).forEach((s) => score.has(s.aid) && add(s.aid, WEIGHT.skip));
    Object.values(hidden.tracks).forEach((h) => score.has(h.aid) && add(h.aid, WEIGHT.hidden));
    return { score, names };
  }

  // ------------------------------------------------------------------ API client

  // The page's own fetch, so requests go out exactly like soundcloud.com's own.
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow
    : typeof window !== 'undefined' ? window : globalThis;
  let clientId = null;
  let lastRequest = 0;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function oauthToken() {
    const m = document.cookie.match(/(?:^|; )oauth_token=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function findClientId(force = false) {
    if (clientId && !force) return clientId;
    // The page's own API calls carry the client_id; read it from the browser's resource list.
    for (const e of performance.getEntriesByType('resource').reverse()) {
      const m = e.name.match(/api-v2\.soundcloud\.com\/.*[?&]client_id=([A-Za-z0-9]+)/);
      if (m) { clientId = m[1]; store.set('clientId', clientId); return clientId; }
    }
    const cached = store.get('clientId', null);
    if (cached && !force) { clientId = cached; return clientId; }
    throw new Error("Couldn't find SoundCloud's client id yet. Play any track for a second, then try again.");
  }

  async function api(method, path, { params = {}, body } = {}, retried = false) {
    const token = oauthToken();
    if (!token) throw new Error('You are not logged in to SoundCloud in this browser.');
    const cid = await findClientId();
    const url = new URL(path.startsWith('http') ? path : API + path);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    url.searchParams.set('client_id', cid);

    let res;
    for (let attempt = 0; attempt < 5; attempt++) {
      const wait = lastRequest + REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequest = Date.now();
      res = await pageWin.fetch(url.toString(), {
        method, credentials: 'include',
        headers: { Authorization: 'OAuth ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429 || res.status >= 500) { await sleep(1000 * 2 ** attempt); continue; }
      break;
    }
    if (res.status === 401 && !retried) {
      await findClientId(true);
      return api(method, path, { params, body }, true);
    }
    if (res.status === 403) throw new Error('SoundCloud blocked that request (403). Refresh the page, play a track for a second, then try again.');
    if (!res.ok) throw new Error(`${method} ${url.pathname} failed: HTTP ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  const get = (path, params) => api('GET', path, { params });

  async function paged(path, max, params = {}) {
    const out = [];
    let next = path;
    let p = { limit: 50, ...params };
    while (next && out.length < max) {
      const data = await api('GET', next, { params: p });
      for (const item of data.collection || []) { out.push(item); if (out.length >= max) break; }
      if (!data.next_href) break;
      const u = new URL(data.next_href);
      next = u.origin + u.pathname;
      p = Object.fromEntries(u.searchParams.entries());
      delete p.client_id;
    }
    return out;
  }

  async function tracksByIds(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      out.push(...((await get('/tracks', { ids: ids.slice(i, i + 50).join(',') })) || []));
    }
    return out;
  }

  // ------------------------------------------------------------------ session: what you've heard

  async function loadSession(log) {
    const cfg = loadConfig();
    const me = await get('/me');
    log(`Logged in as ${me.username}. Syncing what you've heard...`);
    const historyItems = await paged('/me/play-history/tracks', 1000, { limit: 200 });
    const likes = (await paged(`/users/${me.id}/likes`, 1000, { limit: 200 })).map((i) => i.track).filter(Boolean);
    const reposts = (await paged(`/stream/users/${me.id}/reposts`, 1000, { limit: 200 })).map((i) => i.track).filter(Boolean);

    const seen = store.get('seen', {});
    const mark = (ids, why) => ids.forEach((id) => { if (!seen[id]) seen[id] = why; });
    mark(historyItems.map((i) => i.track && i.track.id).filter(Boolean), 'played');
    mark(likes.map((t) => t.id), 'liked');
    mark(reposts.map((t) => t.id), 'reposted');

    // Your mix playlists: whatever is in them now counts as served.
    const playlists = {};
    const playlistUrls = {};
    const titles = Object.values(cfg.titles);
    for (const pl of await paged(`/users/${me.id}/playlists_without_albums`, 200, { limit: 200 })) {
      if (!titles.includes(pl.title)) continue;
      playlists[pl.title] = pl.id;
      playlistUrls[pl.title] = pl.permalink_url;
      const full = await get(`/playlists/${pl.id}`);
      mark((full.tracks || []).map((t) => t.id), 'served');
    }

    const skips = mergeSkips(store.get('skips', []), detectSkips(historyItems));
    store.set('skips', skips);
    store.set('seen', seen);

    const hidden = store.get('hidden', { tracks: {}, artists: {} });
    const lovedTrackIds = new Set([...likes, ...reposts].map((t) => t.id));
    const lovedArtists = new Set([...likes, ...reposts].map((t) => t.user_id));

    // Artists left out of every mix: ones you hid, ones you "Not for me"-d repeatedly,
    // and ones you keep skipping (on tracks you never liked) and never liked anything from.
    const blocked = new Set(Object.keys(hidden.artists).map(Number));
    const count = (list) => list.reduce((m, aid) => m.set(aid, (m.get(aid) || 0) + 1), new Map());
    for (const [aid, n] of count(Object.values(hidden.tracks).map((h) => h.aid))) {
      if (n >= cfg.hideArtistAfter) blocked.add(aid);
    }
    for (const [aid, n] of count(skips.filter((s) => !lovedTrackIds.has(s.id)).map((s) => s.aid))) {
      if (n >= cfg.skipArtistAfter && !lovedArtists.has(aid)) blocked.add(aid);
    }

    log(`${historyItems.length} plays, ${likes.length} likes, ${reposts.length} reposts. ` +
        `${skips.length} skips saved, ${blocked.size} artists left out.`);

    return {
      cfg, me, likes, reposts, skips, hidden, playlists, playlistUrls, lovedTrackIds, blocked,
      isSeen: (id) => Boolean(seen[id]) || Boolean(hidden.tracks[id]),
      unwanted(t) {
        const secs = durationSec(t);
        return t.user_id === me.id || blocked.has(t.user_id) || hidden.tracks[t.id]
          || excludedBy(t, cfg) !== null || secs < MIN_SECONDS
          || (cfg.maxMinutes && secs > cfg.maxMinutes * 60)
          || t.policy === 'BLOCK' || t.streamable === false;
      },
    };
  }

  async function pick(s, order, size, perArtistMax, log) {
    log(`Filtering ${order.length} unheard candidates...`);
    const perArtist = new Map();
    const picked = [];
    for (let i = 0; i < order.length && picked.length < size; i += 50) {
      const meta = new Map((await tracksByIds(order.slice(i, i + 50))).map((t) => [t.id, t]));
      for (const id of order.slice(i, i + 50)) {
        const t = meta.get(id);
        if (!t || s.unwanted(t)) continue;
        const n = perArtist.get(t.user_id) || 0;
        if (n >= perArtistMax) continue;
        perArtist.set(t.user_id, n + 1);
        picked.push(t);
        if (picked.length >= size) break;
      }
    }
    return picked;
  }

  // ------------------------------------------------------------------ the mixes

  async function buildFresh(s, log) {
    const sources = {};
    const found = findSystemPlaylists(await get('/mixed-selections', { limit: 20 }));
    const byKind = {};
    for (const urn of Object.keys(found)) {
      const kind = systemKind(urn);
      if (SYSTEM_KINDS[kind]) (byKind[SYSTEM_KINDS[kind]] = byKind[SYSTEM_KINDS[kind]] || []).push(urn);
    }
    for (const [label, urns] of Object.entries(byKind)) {
      const ids = [];
      for (const urn of sample(urns, 5)) {
        try { ids.push(...((await get(`/system-playlists/${urn}`)).tracks || []).map((t) => t.id)); }
        catch (e) { log(`  ! ${found[urn]}: ${e.message}`); }
      }
      sources[label] = ids;
      log(`  ${label}: ${ids.length} tracks`);
    }
    const seeds = sample(s.likes.slice(0, 200), 10);
    sources.related = [];
    for (const t of seeds) {
      sources.related.push(...(await paged(`/tracks/${t.id}/related`, 20)).map((r) => r.id));
    }
    log(`  related to ${seeds.length} random likes: ${sources.related.length} tracks`);
    sources.stream = (await paged('/stream', 200)).map((i) => i.track && i.track.id).filter(Boolean);
    log(`  your stream: ${sources.stream.length} tracks`);
    const picked = await pick(s, interleave(sources, s.isSeen), s.cfg.sizes.fresh, s.cfg.maxPerArtist, log);
    return { tracks: shuffle(picked) };
  }

  async function findTwins(s, log) {
    const cache = store.get('twins', null);
    if (cache && Date.now() - cache.at < TWIN_CACHE_DAYS * 864e5) return cache.users;
    log('Looking for your taste twins (weekly, about a minute)...');
    const myIds = new Set(s.likes.map((t) => t.id));
    // Sharing a niche track says more about taste than sharing a hit.
    const niche = s.likes.filter((t) => (t.likes_count || 0) >= 5).sort((a, b) => a.likes_count - b.likes_count);
    const hits = new Map();
    const users = new Map();
    for (const t of sample(niche.slice(0, 60), 15)) {
      for (const u of await paged(`/tracks/${t.id}/likers`, 200, { limit: 200 })) {
        const n = u.likes_count || 0;
        if (u.id === s.me.id || n < 20 || n > 20000) continue;   // skip empty and bot-like accounts
        hits.set(u.id, (hits.get(u.id) || 0) + 1);
        users.set(u.id, u);
      }
    }
    let candidates = [...hits].sort((a, b) => b[1] - a[1]).filter(([, n]) => n >= 2).slice(0, 25).map(([id]) => id);
    if (!candidates.length) candidates = [...hits].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([id]) => id);
    log(`  ${hits.size} people liked your sampled tracks; scoring ${candidates.length}`);
    const twins = [];
    for (const uid of candidates) {
      const theirs = new Set((await paged(`/users/${uid}/likes`, 400, { limit: 200 })).map((i) => i.track && i.track.id).filter(Boolean));
      const overlap = [...theirs].filter((id) => myIds.has(id)).length;
      if (overlap < 3) continue;
      const u = users.get(uid);
      twins.push({ id: uid, username: u.username, url: u.permalink_url, overlap, checked: theirs.size,
                   score: overlap / Math.sqrt(theirs.size * myIds.size) });
    }
    twins.sort((a, b) => b.score - a.score);
    const top = twins.slice(0, 12);
    store.set('twins', { at: Date.now(), users: top });
    return top;
  }

  async function buildTwins(s, log) {
    const twins = await findTwins(s, log);
    if (!twins.length) throw new Error('No taste twins found yet.');
    const sources = {};
    for (const t of twins.slice(0, s.cfg.twinsPerMix)) {
      sources[t.username] = ((await get(`/users/${t.id}/likes`, { limit: 100 })).collection || [])
        .map((i) => i.track && i.track.id).filter(Boolean);
      log(`  ${t.username}: ${sources[t.username].length} recent likes`);
    }
    const picked = await pick(s, interleave(sources, s.isSeen), s.cfg.sizes.twins, s.cfg.maxPerArtist, log);
    return { tracks: shuffle(picked), extra: { twins } };
  }

  async function buildNew(s, log) {
    const { score, names } = scoreArtists({
      likes: s.likes, reposts: s.reposts, skips: s.skips, hidden: s.hidden,
      lovedTrackIds: s.lovedTrackIds, myId: s.me.id,
    });
    const artists = [...score].filter(([aid, n]) => n > 0 && !s.blocked.has(aid))
      .sort((a, b) => b[1] - a[1]).slice(0, s.cfg.newArtists).map(([aid]) => aid);
    const following = new Set((await paged(`/users/${s.me.id}/followings`, 5000, { limit: 200 })).map((u) => u.id));
    const cutoff = Date.now() - s.cfg.newDays * 864e5;
    log(`Checking your top ${artists.length} artists for uploads in the last ${s.cfg.newDays} days...`);
    const found = [];
    for (const aid of artists) {
      let n = 0;
      let data;
      try { data = await get(`/users/${aid}/tracks`, { limit: 20 }); } catch (e) { continue; }
      for (const t of data.collection || []) {
        if (n >= 3 || Date.parse(t.created_at) < cutoff || s.isSeen(t.id) || s.unwanted(t)) continue;
        n++;
        found.push(t);
      }
    }
    found.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const notes = new Map(found.map((t) => {
      const days = Math.floor((Date.now() - Date.parse(t.created_at)) / 864e5);
      return [t.id, `${days}d ago${following.has(t.user_id) ? '' : ' · not followed'}`];
    }));
    const unfollowed = artists.slice(0, 20).filter((a) => !following.has(a)).map((a) => names.get(a));
    return { tracks: found.slice(0, s.cfg.sizes.new), notes, extra: { unfollowed } };
  }

  const BUILDERS = { fresh: buildFresh, twins: buildTwins, new: buildNew };

  async function savePlaylist(s, key, tracks) {
    const cfg = s.cfg;
    const title = cfg.titles[key];
    const playlist = {
      title,
      sharing: cfg.public ? 'public' : 'private',
      description: describe(cfg, key, s.playlistUrls),
      tracks: tracks.map((t) => t.id),
    };
    const id = s.playlists[title];
    if (id) {
      try { return await api('PUT', `/playlists/${id}`, { body: { playlist } }); }
      catch (e) { if (!String(e.message).includes('HTTP 404')) throw e; }
    }
    return api('POST', '/playlists', { body: { playlist } });
  }

  // ------------------------------------------------------------------ "Not for me"

  async function currentTrack() {
    const link = document.querySelector('.playbackSoundBadge__titleLink');
    if (!link) throw new Error('Nothing is playing.');
    const href = link.getAttribute('href').split('?')[0];
    return get('/resolve', { url: 'https://soundcloud.com' + href });
  }

  async function hideCurrent(what) {
    const t = await currentTrack();
    const hidden = store.get('hidden', { tracks: {}, artists: {} });
    const artist = (t.user || {}).username || '';
    if (what === 'artist') hidden.artists[t.user_id] = { name: artist, at: Date.now() };
    hidden.tracks[t.id] = { title: t.title, artist, aid: t.user_id, genre: t.genre || '', at: Date.now() };
    store.set('hidden', hidden);
    const next = document.querySelector('.skipControl__next');
    if (next) next.click();
    return what === 'artist' ? `Hidden: everything by ${artist}` : `Hidden: ${artist} - ${t.title}`;
  }

  // ------------------------------------------------------------------ UI

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, sans-serif; }
    .fab { position: fixed; right: 16px; bottom: 64px; z-index: 2147483000; background: #f50; color: #fff;
      border: 0; border-radius: 22px; padding: 10px 16px; font-weight: 700; font-size: 14px; cursor: pointer;
      box-shadow: 0 2px 10px rgba(0,0,0,.25); }
    .panel { position: fixed; right: 16px; bottom: 112px; z-index: 2147483000; width: min(440px, calc(100vw - 32px));
      max-height: calc(100vh - 140px); display: flex; flex-direction: column; background: #fff; color: #222;
      border-radius: 10px; box-shadow: 0 6px 30px rgba(0,0,0,.3); font-size: 13px; overflow: hidden; }
    .hidden { display: none !important; }
    header { display: flex; gap: 4px; padding: 8px; border-bottom: 1px solid #eee; background: #fafafa; }
    header button { flex: 1; border: 0; background: none; padding: 8px 4px; border-radius: 6px; cursor: pointer; font-size: 13px; color: #555; }
    header button.on { background: #fff; color: #f50; font-weight: 700; box-shadow: 0 1px 3px rgba(0,0,0,.12); }
    main { overflow: auto; padding: 12px; flex: 1; }
    .card { border: 1px solid #eee; border-radius: 8px; padding: 10px; margin-bottom: 10px; }
    .card h3 { margin: 0 0 4px; font-size: 14px; }
    .card p { margin: 0 0 8px; color: #666; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    button.go { background: #f50; color: #fff; border: 0; border-radius: 6px; padding: 7px 12px; font-weight: 600; cursor: pointer; }
    button.go:disabled { opacity: .5; cursor: default; }
    button.plain { background: #eee; border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; }
    label { display: block; margin: 10px 0 4px; font-weight: 600; }
    input[type=number] { width: 70px; padding: 5px; border: 1px solid #ccc; border-radius: 5px; }
    input[type=text], textarea { width: 100%; padding: 6px; border: 1px solid #ccc; border-radius: 5px; font-size: 13px; }
    textarea { min-height: 80px; resize: vertical; }
    .hint { color: #888; font-weight: 400; font-size: 12px; }
    .log { background: #111; color: #9f9; font: 11px/1.4 ui-monospace, Consolas, monospace; padding: 8px;
      border-radius: 6px; max-height: 120px; overflow: auto; white-space: pre-wrap; margin-top: 8px; }
    ol.tracks { margin: 8px 0; padding-left: 22px; max-height: 260px; overflow: auto; }
    ol.tracks li { margin: 2px 0; }
    ol.tracks .x { border: 0; background: none; color: #c00; cursor: pointer; padding: 0 4px; }
    ol.tracks .note { color: #999; font-size: 11px; }
    table { width: 100%; border-collapse: collapse; }
    td, th { text-align: left; padding: 3px 4px; border-bottom: 1px solid #f2f2f2; }
    th { color: #888; font-weight: 600; }
    a { color: #f50; }
  `;

  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'on') Object.entries(v).forEach(([ev, fn]) => e.addEventListener(ev, fn));
      else if (k === 'class') e.className = v;
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  }

  function mountUI() {
    const host = el('div', { id: 'sc-mixer-host' });
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, CSS));

    const panel = el('div', { class: 'panel hidden' });
    const fab = el('button', { class: 'fab', on: { click: () => { panel.classList.toggle('hidden'); if (!panel.classList.contains('hidden')) show(current); } } }, '♫ Mixer');
    const main = el('main');
    const tabs = { mixes: 'Mixes', hidden: 'Not for me', skips: 'Skips', settings: 'Settings' };
    const tabButtons = {};
    const header = el('header', {}, Object.entries(tabs).map(([k, label]) => (tabButtons[k] = el('button', { on: { click: () => show(k) } }, label))));
    panel.append(header, main);
    root.append(fab, panel);

    let current = 'mixes';
    let busy = false;
    let session = null;
    const logBox = el('div', { class: 'log hidden' });
    const log = (msg) => { logBox.classList.remove('hidden'); logBox.textContent += msg + '\n'; logBox.scrollTop = 1e9; };

    async function withSession() {
      if (!session || Date.now() - session.at > 10 * 60e3) session = { ...(await loadSession(log)), at: Date.now() };
      return session;
    }

    function show(tab) {
      current = tab;
      Object.entries(tabButtons).forEach(([k, b]) => b.classList.toggle('on', k === tab));
      main.replaceChildren(({ mixes: viewMixes, hidden: viewHidden, skips: viewSkips, settings: viewSettings })[tab]());
    }

    // --- Mixes tab
    const results = {};
    function viewMixes() {
      const cfg = loadConfig();
      const blurb = {
        fresh: "SoundCloud's picks for you, tracks related to your likes, and your stream.",
        twins: 'Recent likes from the people whose taste overlaps most with yours.',
        new: `Uploads from the last ${cfg.newDays} days by the artists you repost and like most.`,
      };
      const wrap = el('div');
      for (const key of MIX_KEYS) {
        const res = results[key];
        const card = el('div', { class: 'card' },
          el('h3', {}, cfg.titles[key]),
          el('p', {}, blurb[key]),
          el('div', { class: 'row' },
            el('button', { class: 'go', ...(busy ? { disabled: '' } : {}), on: { click: () => run(key) } }, res ? 'Rebuild' : 'Build'),
            res && res.tracks.length ? el('button', { class: 'go', ...(busy ? { disabled: '' } : {}), on: { click: () => save(key) } },
              `Save ${res.tracks.length} to SoundCloud`) : null,
            res && res.savedUrl ? el('a', { href: res.savedUrl }, 'Open playlist') : null));
        if (res) {
          const list = el('ol', { class: 'tracks' }, res.tracks.map((t, i) => el('li', {},
            `${(t.user || {}).username} - ${t.title} `,
            res.notes && res.notes.get(t.id) ? el('span', { class: 'note' }, res.notes.get(t.id)) : null,
            el('button', { class: 'x', title: 'Remove from this mix', on: { click: () => { res.tracks.splice(i, 1); show('mixes'); } } }, '✕'))));
          card.append(list);
          if (res.extra && res.extra.unfollowed && res.extra.unfollowed.length) {
            card.append(el('p', {}, 'You like and repost these artists a lot but don\'t follow them: ' + res.extra.unfollowed.join(', ')));
          }
        }
        wrap.append(card);
      }
      wrap.append(logBox);
      return wrap;
    }

    async function run(key) {
      if (busy) return;
      busy = true; show('mixes');
      try {
        const s = await withSession();
        log(`Building ${s.cfg.titles[key]}...`);
        results[key] = await BUILDERS[key](s, log);
        log(`Picked ${results[key].tracks.length} tracks. Review them, then Save.`);
      } catch (e) { log('Error: ' + e.message); }
      busy = false; show('mixes');
    }

    async function save(key) {
      if (busy) return;
      busy = true; show('mixes');
      try {
        const s = await withSession();
        const pl = await savePlaylist(s, key, results[key].tracks);
        const seen = store.get('seen', {});
        results[key].tracks.forEach((t) => { seen[t.id] = 'served'; });
        store.set('seen', seen);
        s.playlists[pl.title] = pl.id;
        s.playlistUrls[pl.title] = pl.permalink_url;
        results[key].savedUrl = pl.permalink_url;
        log(`Saved ${pl.title} (${pl.sharing}): ${pl.track_count ?? results[key].tracks.length} tracks.`);
      } catch (e) { log('Error: ' + e.message); }
      busy = false; show('mixes');
    }

    // --- Not for me tab
    function viewHidden() {
      const hidden = store.get('hidden', { tracks: {}, artists: {} });
      const unhide = (kind, id) => { delete hidden[kind][id]; store.set('hidden', hidden); session = null; show('hidden'); };
      const tracks = Object.entries(hidden.tracks).sort((a, b) => b[1].at - a[1].at);
      const artists = Object.entries(hidden.artists);
      return el('div', {},
        el('p', {}, 'Click "Not for me" next to the player to hide the playing track (or its artist) from every mix and skip to the next track. After ',
          String(loadConfig().hideArtistAfter), ' hidden tracks by one artist, the artist is left out too.'),
        el('label', {}, `Hidden artists (${artists.length})`),
        artists.length ? el('table', {}, artists.map(([id, a]) => el('tr', {}, el('td', {}, a.name),
          el('td', {}, el('button', { class: 'plain', on: { click: () => unhide('artists', id) } }, 'Unhide'))))) : el('p', { class: 'hint' }, 'None yet.'),
        el('label', {}, `Hidden tracks (${tracks.length})`),
        tracks.length ? el('table', {}, tracks.map(([id, h]) => el('tr', {}, el('td', {}, `${h.artist} - ${h.title}`),
          el('td', {}, el('button', { class: 'plain', on: { click: () => unhide('tracks', id) } }, 'Unhide'))))) : el('p', { class: 'hint' }, 'None yet.'));
    }

    // --- Skips tab
    function viewSkips() {
      const skips = store.get('skips', []).slice().reverse();
      const cfg = loadConfig();
      if (!skips.length) return el('p', {}, 'No skips saved yet. They are picked up from your play history whenever you build a mix.');
      // Genres/tags in skips (of tracks never liked) vs. the session's likes and reposts.
      const loved = session ? session.lovedTrackIds : new Set();
      const real = skips.filter((s) => !loved.has(s.id));
      const count = (rows) => {
        const c = new Map();
        rows.forEach(({ genre, tags }) => new Set([String(genre || '').toLowerCase().trim(), ...splitTags(tags)].filter(Boolean))
          .forEach((l) => c.set(l, (c.get(l) || 0) + 1)));
        return c;
      };
      const skipped = count(real);
      const kept = session ? count([...session.likes, ...session.reposts].map((t) => ({ genre: t.genre, tags: t.tag_list }))) : new Map();
      const ranked = [...skipped].filter(([, n]) => n >= 2).sort((a, b) => b[1] / (1 + (kept.get(b[0]) || 0)) - a[1] / (1 + (kept.get(a[0]) || 0))).slice(0, 20);
      return el('div', {},
        el('p', {}, 'A skip = the next track started before you heard half of this one (or 10 minutes of a long mix). Skips of tracks you liked or reposted are treated as "heard it too much" and ignored.'),
        el('label', {}, 'Genres/tags you skip more than you like'),
        session ? null : el('p', { class: 'hint' }, 'Build any mix first to compare against your likes.'),
        el('table', {}, el('tr', {}, el('th', {}, 'skips'), el('th', {}, 'likes'), el('th', {}, 'label'), el('th', {}, '')),
          ranked.map(([label, n]) => el('tr', {}, el('td', {}, n), el('td', {}, kept.get(label) || 0), el('td', {}, label),
            el('td', {}, excludedBy({ genre: label }, cfg) ? 'excluded' : el('button', { class: 'plain', on: { click: () => {
              const c = store.get('config', {});
              c.excludeGenres = [...(c.excludeGenres || DEFAULTS.excludeGenres), label];
              store.set('config', c); session = null; show('skips');
            } } }, 'Exclude'))))),
        el('label', {}, `Recent skips (${skips.length} saved)`),
        el('table', {}, skips.slice(0, 30).map((s) => el('tr', {},
          el('td', {}, `${s.heard}s/${s.dur}s`), el('td', {}, `${s.artist} - ${s.title}`), el('td', { class: 'hint' }, s.genre || '')))));
    }

    // --- Settings tab
    function viewSettings() {
      const cfg = loadConfig();
      const f = {};
      const num = (k, v) => (f[k] = el('input', { type: 'number', value: v, min: 0 }));
      const wrap = el('div', {},
        el('label', {}, 'Excluded genres ', el('span', { class: 'hint' }, '(comma separated; checks the genre field only)')),
        (f.excludeGenres = el('input', { type: 'text', value: cfg.excludeGenres.join(', ') })),
        el('label', {}, 'Excluded tags ', el('span', { class: 'hint' }, '(whole tags; uploaders over-tag, so use sparingly)')),
        (f.excludeTags = el('input', { type: 'text', value: cfg.excludeTags.join(', ') })),
        el('label', {}, 'Mix sizes'),
        el('div', { class: 'row' }, MIX_KEYS.map((k) => [cfg.titles[k], num('size_' + k, cfg.sizes[k])])),
        el('label', {}, 'Filters'),
        el('div', { class: 'row' }, 'Max per artist', num('maxPerArtist', cfg.maxPerArtist),
          'Max minutes (0 = no limit)', num('maxMinutes', cfg.maxMinutes)),
        el('div', { class: 'row' }, 'Leave out an artist after', num('skipArtistAfter', cfg.skipArtistAfter), 'skips or',
          num('hideArtistAfter', cfg.hideArtistAfter), '"Not for me"s'),
        el('div', { class: 'row' }, 'New Releases: last', num('newDays', cfg.newDays), 'days, top', num('newArtists', cfg.newArtists), 'artists'),
        el('label', {}, (f.public = el('input', { type: 'checkbox', ...(cfg.public ? { checked: '' } : {}) })), ' Public playlists'),
        MIX_KEYS.map((k) => [el('label', {}, `${cfg.titles[k]} description `, el('span', { class: 'hint' }, '(date and links to your other mixes are added)')),
          (f['desc_' + k] = el('textarea', {}, cfg.descriptions[k]))]),
        el('div', { class: 'row', style: 'margin-top:12px' },
          el('button', { class: 'go', on: { click: () => {
            const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
            const n = (k) => Math.max(0, Number(f[k].value) || 0);
            store.set('config', {
              ...store.get('config', {}),
              excludeGenres: list(f.excludeGenres.value), excludeTags: list(f.excludeTags.value),
              sizes: Object.fromEntries(MIX_KEYS.map((k) => [k, n('size_' + k) || DEFAULTS.sizes[k]])),
              maxPerArtist: n('maxPerArtist') || 1, maxMinutes: n('maxMinutes'),
              skipArtistAfter: n('skipArtistAfter'), hideArtistAfter: n('hideArtistAfter'),
              newDays: n('newDays') || 30, newArtists: n('newArtists') || 40,
              public: f.public.checked,
              descriptions: Object.fromEntries(MIX_KEYS.map((k) => [k, f['desc_' + k].value])),
            });
            session = null;
            show('settings');
            savedNote.textContent = 'Saved.';
          } } }, 'Save settings'),
          el('button', { class: 'plain', on: { click: () => { if (confirm('Forget every track the Mixer has marked as heard? (Your SoundCloud account is not touched.)')) { store.set('seen', {}); session = null; } } } }, 'Reset heard list')));
      const savedNote = el('span', { class: 'hint' });
      wrap.append(savedNote);
      return wrap;
    }

    // --- "Not for me" button next to the player
    function addPlayerButton() {
      if (root.querySelector('.nfm') || !document.querySelector('.playControls__soundBadge')) return;
      const menu = el('div', { class: 'panel hidden', style: 'width:220px;bottom:64px;right:auto;left:50%;padding:8px' });
      const choose = async (what) => {
        menu.classList.add('hidden');
        try { toast(await hideCurrent(what)); session = null; } catch (e) { toast(e.message); }
      };
      menu.append(
        el('button', { class: 'plain', style: 'width:100%;margin-bottom:6px', on: { click: () => choose('track') } }, 'Hide this track'),
        el('button', { class: 'plain', style: 'width:100%;margin-bottom:6px', on: { click: () => choose('artist') } }, 'Hide this artist'),
        el('button', { class: 'plain', style: 'width:100%', on: { click: () => menu.classList.add('hidden') } }, 'Cancel'));
      const btn = el('button', { class: 'fab nfm', style: 'right:auto;left:calc(50% - 60px);bottom:64px;background:#333;padding:8px 14px',
        title: 'Hide the playing track from every mix and skip it', on: { click: () => menu.classList.toggle('hidden') } }, '👎 Not for me');
      root.append(btn, menu);
    }

    const toastBox = el('div', { class: 'fab hidden', style: 'bottom:110px;right:auto;left:50%;transform:translateX(-50%);background:#222;cursor:default' });
    root.append(toastBox);
    let toastTimer;
    function toast(msg) {
      toastBox.textContent = msg; toastBox.classList.remove('hidden');
      clearTimeout(toastTimer); toastTimer = setTimeout(() => toastBox.classList.add('hidden'), 3500);
    }

    setInterval(addPlayerButton, 2000);
    show('mixes');
  }

  // ------------------------------------------------------------------ start

  if (typeof module !== 'undefined' && module.exports) {
    // Running under Node for tests: export the pure helpers, don't touch any page.
    module.exports = { splitTags, excludedBy, detectSkips, mergeSkips, interleave, findSystemPlaylists,
                       systemKind, describe, scoreArtists, loadConfig, DEFAULTS,
                       loadSession, BUILDERS };   // the last two need a browser-like shim (tests/smoke.js)
  } else if (!document.getElementById('sc-mixer-host')) {
    mountUI();
  }
})();
