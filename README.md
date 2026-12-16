# SoundCloud Mixer

A userscript that adds a **♫ Mixer** button to soundcloud.com. It builds playlists of
music you haven't heard yet, and adds a **👎 Not for me** button to the player.

| Mix | Where the tracks come from |
|---|---|
| **Fresh Mix** | Daily Drops, Weekly Wave, Your Mixes, stations, "Picks", tracks related to your likes, your stream |
| **Twin Mix** | recent likes of your *taste twins*: the listeners whose likes overlap most with yours |
| **New Releases** | the last 30 days of uploads by the artists you repost and like most, newest first |

Nothing you've played, liked, reposted, hidden, or already been served by a mix shows up again.

> Uses SoundCloud's internal web API (the one soundcloud.com itself uses). It's unofficial
> and can break when SoundCloud changes things; automated use is against SoundCloud's terms.
> Personal use, at your own risk.

## What's a userscript?

A small piece of JavaScript that a browser add-on (a "userscript manager", such as
Violentmonkey) runs on the websites you choose. It's like a custom mini-extension:

- It only runs on the sites listed in its header. This one only runs on `https://soundcloud.com/*`.
- It runs *inside* the page, logged in as you. So it can do what the page can do,
  including saving playlists, which SoundCloud blocks from outside scripts.
- You can read the whole thing: it's one file, `soundcloud-mixer.user.js`.
- The manager keeps its data (settings, what you've heard, skips, hidden tracks) on
  your computer, and can turn it off or remove it with one click.

## Install (Firefox)

1. Install **Violentmonkey** from addons.mozilla.org.
2. Open the [install link](https://raw.githubusercontent.com/bulletng/soundcloud-mixer/main/soundcloud-mixer.user.js).
   Violentmonkey shows an install page: click **Install**.
3. Open or refresh soundcloud.com. The orange **♫ Mixer** button appears bottom right.

Violentmonkey checks this link for new versions and updates the script automatically.
Your settings, heard list, skips and hidden tracks are kept across updates.

## Using it

- **Mixes tab:** **Build** a mix, check the list (✕ removes a track), then **Save to SoundCloud**.
  The first save creates the playlist; later saves replace its tracks.
- **👎 Not for me** (above the player, bottom center): hides the playing track, or
  everything by its artist, from every mix, then skips to the next track. Two hidden tracks
  by one artist and that artist is left out too.
- **Skips tab:** what you skip, and the genres/tags you skip more than you like, with an
  **Exclude** button.
- **Settings tab:** excluded genres, mix sizes, filters, public/private, playlist descriptions.

## How the taste signals work

- **Like = like, repost = love.** New Releases ranks artists with a repost worth 3, a like 1.
  Plays don't count, because a lot of listening is background.
- **Skips are inferred:** if the next track started before you heard half of this one (or 10
  minutes of a long mix), it's a skip. SoundCloud keeps only a few hundred plays, so skips are
  saved and build up over time.
- **Skipping a song you liked or reposted doesn't count against it.** That's usually "heard it
  too many times". Only skips of tracks you never liked count, and an artist is only left out
  after 3 of those if you've never liked or reposted anything by them.
- **Genre exclusion checks the genre field only.** Uploaders tag popular genres for reach:
  lots of Future Garage is tagged "dubstep". Excluded *tags* must match a whole tag.

## Developing

```powershell
node --test tests/                                    # unit tests for the core logic
node tests/smoke.js <path\to\.env> <client_id> new    # read-only run against your account
```

The smoke test reads `SC_OAUTH_TOKEN` from a `.env` file outside this repo. Never commit tokens.

**Releasing a change:** bump `@version` in the script header, commit and push. Violentmonkey
only installs an update when the version number goes up.

## License

MIT
