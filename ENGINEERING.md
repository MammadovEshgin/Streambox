# Streambox — Engineering Context & Guardrails (read first)

This file is the operating manual for anyone (human or AI) changing this repo. The task
prompt that pointed you here assumes you have read and will obey everything below. When in
doubt, **stop and ask** rather than guess.

---

## 1. What the app is

- React Native 0.81 + Expo SDK 54 Android app (iOS config exists but is not shipped).
  TypeScript strict, styled-components, React Navigation v6, Reanimated 4,
  react-native-svg, expo-video.
- Data: TMDB (through a Cloudflare Worker proxy), OMDb ratings (through a Supabase Edge
  Function), IMDb chart lists, Letterboxd import. (`api.imdbapi.dev` stopped resolving in
  Sept 2026; per-title IMDb ratings now come only from the chart-seeded cache.)
- Playback: streams are resolved **on device** by scraping providers in
  `src/services/WebPlayerService.ts` and played in the native expo-video player. All five
  providers are asked at once and the answer follows priority HDFilm → Dizipal → FilmizleTV →
  Dizibal → Kült Filmler (`firstNativeByPriority`: a lower tier's stream waits at most 2.5s for
  a higher tier still running). A provider's own web player is never shown — no native stream means
  "Not available" with a Retry that re-resolves; a found stream that won't start is re-resolved
  once silently, then shows the retryable stream error (never "Not available").
- Backend: Supabase (Auth, Postgres + RLS, RPCs, Storage, Realtime, Edge Functions) and
  three Cloudflare Workers.
- Watch Together: private two-person rooms with synced playback, WebRTC face-cam/voice and
  polaroid "memories" (§5).

### Key files
| Area | File |
|------|------|
| Provider search / stream resolution | `src/services/WebPlayerService.ts` (`scoreMatch`, `scoreHdFilmResult`, `scoreDizipalResult`, `probeDizipalDirectSlug`, `rankDizibalSuggestions`, `rankFilmizletvResults`, `noteProviderSilence`) |
| FilmizleTV embed decryption (bePlayer / OpenSSL AES) | `src/services/opensslAes.ts` |
| HDFilm decoder interpreter | `src/services/rapidrameScript.ts` (runbook: `decoder-recovery.md`) |
| Provider base URLs (Supabase + shipped floor) | `src/services/providerConfigService.ts` |
| Hidden WebView sessions for sites that refuse non-browser clients (Kült Filmler; every HDFilm page but search) | `src/services/webSession.ts`, `src/services/kultfilmlerSession.ts`, `src/services/hdfilmSession.ts`, `src/components/common/WebSessionBridge.tsx` |
| Player | `src/screens/PlayerScreen.tsx`; WebView policy `src/screens/player/playerWebViewPolicy.ts` |
| TMDB client + Bakcell host failover | `src/api/tmdb.ts` |
| Ratings client | `src/api/ratingsProxy.ts` |
| Watch history / episodes | `src/hooks/useWatchHistory.ts`, `src/hooks/useWatchedEpisodes.ts` |
| Supabase sync queue + library reconcile | `src/services/userDataSync.ts`, pure helpers `src/utils/syncQueue.ts`, `src/utils/libraryReconcile.ts` |
| Library storage (files, not AsyncStorage) | `src/services/libraryStorage.ts`, `src/utils/durableDocumentStore.ts`, locks `src/services/libraryLocks.ts` |
| Watch Together | `src/services/watchRoomService.ts`, `src/hooks/useWatchRoom*.ts`, `src/hooks/useWebRtcPeers.ts`, `src/components/watchTogether/` |
| OTA delivery on device | `src/services/appUpdateService.ts`, `src/components/common/LiveOpsHost.tsx` |
| DB schema | `supabase/migrations/` (see `docs/DATABASE.md`) |
| Edge Functions | `supabase/functions/` |
| Workers | `workers/tmdb-proxy`, `workers/provider-monitor`, `workers/turn-credentials` |

---

## 2. Runtime, branches and OTA

There is **one live runtime: `1.2.0`**, served on EAS Update channel/branch **`preview`**.
`runtimeVersion` in `app.config.js` is a fixed `"1.2.0"`; EAS routes an update only to
installs with the same runtime. The older 1.0.2 and 1.1.0 runtimes are retired and receive
nothing (their code survives only as the git tags `archive/release-1.0.2-legacy`,
`archive/release-1.1.0-navbar` and `archive/navbar-apk-base` — history, not work targets).

### Branches
- `v1.2.0` — the working branch. All work lands here.
- `main` — default branch, kept identical to `v1.2.0` by fast-forward only.
- Short-lived `feat/*` branches may be cut from `v1.2.0`; delete them once merged.
- Abandoned, do not resurrect: the 1.3.0 runtime / social platform (removed 2026-07-28)
  and Android TV (dropped 2026-09-17).

### OTA rules
1. **Native changes cannot go OTA.** Adding or upgrading a native module needs a new EAS
   build **and** a `runtimeVersion` bump. Prefer pure-JS solutions so a change stays
   OTA-deliverable (why the loader is SVG + Reanimated instead of Lottie).
2. Never change `runtimeVersion` to "reach more users".
3. On device, `appUpdateService` checks on every cold start and at most every 5 minutes on
   foreground, and downloads an update in the background. `LiveOpsHost` then shows a
   "Restart now / Later" card, never during playback (`isPlayerActive()`) or over an
   announcement; Later means the update loads on the next cold start. (The silent
   background → foreground reload of June 2026 was replaced by this card on 2026-06-18.)

---

## 3. Deploy

Deploys happen **only when the owner approves them**. Typical sequence:

1. On `v1.2.0`: `npm run typecheck`, `npm test`, `npm run lint` (0 errors).
2. Commit, push `v1.2.0`, fast-forward `main` and push it.
3. Publish:
   ```
   npx eas-cli@latest update --branch preview --platform android --message "…" --non-interactive
   ```
   The package is `eas-cli`; plain `npx eas …` fails. **Confirm the output says
   `Runtime version 1.2.0`** and record the update group ID below.
4. Backend, when touched:
   - Workers: `cd workers/<name> && npx wrangler deploy`. Nothing auto-deploys on push.
   - Edge Functions: `npx supabase functions deploy <slug> --project-ref zbeexmqmcwtlsbbuuqor --use-api`.
     Slugs match the directory names under `supabase/functions/`.
   - Database: `npx supabase db push` after `--dry-run` (see `docs/DATABASE.md`).

### Current deployed state (2027-01-02)

| Piece | Version |
|-------|---------|
| App OTA (runtime 1.2.0, `preview`) | `v1.2.0` @ `1cfb532` → group `d636072f-aaec-4e17-a04b-bc6462cda26b` |
| `streambox-tmdb-proxy` | `9bb542c0` (also on `tmdb.streamboxapp.stream`; 24h edge TTL for film records; `/t/p/…` image proxy, 30-day edge TTL) |
| `streambox-provider-monitor` | `338e4a0f` (hourly cron; classic Dizipal checks, hex `data-cfg` + `/_pb` beacon + player-config POST that must yield an embed URL, decrypting `enc`) |
| `provider_configs` | rows `hdfilm`, `dizipal`, `filmizletv` (added 2027-01-02, priority 2), `dizibal`, `kultfilmler` |
| `streambox-dizipal-resolver` | deleted 2026-09-25 (`dizipal.streamboxapp.stream` gone with it) |
| `streambox-turn-credentials` | `dcfe4675` |
| Latest migration | `20270102120000_add_filmizletv_provider` |
| Edge Functions | `external-ratings` v1, `user-feedback` v5, `provider-configs` v4, `refresh-hot-ratings` v3 |

### OTA history (runtime 1.2.0)
Full release notes are in `CHANGELOG.md`; commit IDs are post-rewrite (see §7).

| Date | Commit | Update group | Summary |
|------|--------|--------------|---------|
| 2027-01-02 (4) | `1cfb532` | `d636072f-aaec-4e17-a04b-bc6462cda26b` | FilmizleTV masters whose `BANDWIDTH` overflows ExoPlayer (Dune: Part Two, Inception) are repaired and played from a `data:` URI; the owner confirmed Dune: Part Two on a phone |
| 2027-01-02 (3) | `6e96bc2` | `4ce7814d-2168-45e3-959a-e173793f2464` | FilmizleTV plays: results are `source: "direct"` (the first release used a source `PlayerScreen` does not play, which also blocked lower tiers); search sweeps the bare names of the shared plan ("Deathly Hallows: Part 1" is listed with a dash) and stops on 429; `resolveNativeAlternativeToHdFilm` asks FilmizleTV too |
| 2027-01-02 (2) | `390f9cd` | `2bc82e11-31ad-4421-8382-861363a53b57` | FilmizleTV (filmizletv.to) added as tier 3, after HDFilm and Dizipal, before Dizibal. On-device chain: `/arama` search (English `orj` + Turkish `ad` + year per card, `rankFilmizletvResults`) → film/episode page (`csrf` meta + `bx([{i,s}])` parts) → `POST /px` (i, s, CSRF, XHR; session cookie on the native jar; 403/404 = site "no", not an outage) → embed url → the embed's inline `bePlayer()` CryptoJS blob → `video_location` m3u8 + `strSubtitles`. The blob is OpenSSL-salted AES-256-CBC keyed off a passphrase, decrypted in pure TS (`opensslAes.ts`: MD5 + EVP_BytesToKey over the shared `aesCbc.ts`). Undecodable embed host or trailer-only page falls through to Dizibal; per-embed-host breaker (`FilmizleTV embed <host>`). `provider_configs` row `filmizletv` at priority 2 (migration `20270102120000`). **Broken: its streams never played, see the next release** |
| 2027-01-02 | `5612f5e` | `e1b72bda-d371-498d-923f-50fdd63d69d9` | Subtitle overlay text stretches across the overlay instead of a box shrink-wrapped to its widest line (a cue's last line could fall outside a box measured one line short; not reproduced on a device); `subtitleTextAt` shows every running cue; parser keeps digits-only dialogue lines and a first cue directly under `WEBVTT`; Dizipal not playing since 12-28 (its player wants a proof-of-work ticket, `no_ticket`; not solved, the owner's decision): the first `no_ticket` opens the `DIZIPAL_PLAYER` breaker; Dizipal floor 2169 → 2171 |
| 2026-12-26 | `0e31e95` | `e5fa2a41-a9af-48bc-b3b6-5707e8c69cdb` | Dizibal moved `.org` → `dizibal.icu` on 12-24 with no redirect (522 on the old address, no Dizibal play for two days): fallback `.icu`, a row still naming `.org` is read as it (`STALE_PROVIDER_BASE_URLS`), search answer's new shape read (`alt`, numeric `year`, `anime` list); Kült Filmler session warmed 5s after the app shell mounts and its challenge gets 30s, was 20 (median 10.5s on phones against a 10s tier limit: first Watch missed, second played); a settled outage reopens on one unanswered request and does not start a second pass; `hdReads` `page:web:trailer`; Dizipal floor 2168 → 2169 |
| 2026-12-24 | `0057436` | `9a628e77-e604-4cd0-854d-83d6485636ec` | HDFilm moved `.nl` → `.is` (~12-18): a page off the session's origin is never ready (the blank page after the refused redirect was), `onSiteMoved` follows the move and records it, fallback `.is`; Dizipal's player-config gets 9s and is not re-rendered when unanswered (`dp:miss/12012` for titles it has), and its tier is not waited for while its last answer took longer than the 2.5s grace; `hdReads` names source-button steps with nothing to use; Dizipal floor 2165 → 2168 |
| 2026-12-14 | `34623a4` | `24caaaa9-92df-438e-847b-665985d3c0b4` | HDFilm served no play from 12-07 (`hd:no_stream` for every accepted viewer): its pages no longer name their player. Source buttons read (`readHdFilmSourceButtons`, decoy skipped), `/video/{id}/` asked with `X-Requested-With: fetch`, the `/__hdc/r/` redirect followed to `/rplayer/{id}/` in the session, whose fetch now reports its final URL; Dizipal floor 2164 → 2165 |
| 2026-12-06 | `05470cc` | `0bd9b322-bc6c-4923-9dba-0b2f2d5a42d9` | All four providers serving (Dizipal's player back since 11-29, now on 2164). Slow "Not available": a second pass runs only when the first ended within 10s (`RESOLVER_SECOND_PASS_WITHIN_MS`; 1 play from 92 second passes since 11-23); Kült Filmler's tier waits 10s, was 14, and no longer asks for a second pass; Dizipal floor 2162 → 2164 |
| 2026-11-29 | `9f1a47a` | `ea7ae358-f57f-4f7c-9d5e-9eaeb8e90ddd` | Dizipal on 2162 with its player refusing (`/_pb` and `/ajax-player-config` 403, in a browser too): a beacon refused on both renders opens `DIZIPAL_PLAYER` (`noteProviderDown`), so plays stop running its chain and waiting out the priority grace; Dizipal tier limited to 12s, Turkish-title wait to 4s, a failed title lookup no longer cached; `webSession` `maxFailureCooldownMs` (Kült Filmler 3 → 30 min after challenges failed in a row); Dizipal floor 2161 → 2162 |
| 2026-11-26 | `f2ee74f` | `2f9363e8-f994-4955-a41a-ea02d7881638` | HDFilm answers 451 ("Yasal Nedenlerle Erisime Kapali") to 17 of 23 viewers' networks, search included: recognised, HDFilm set aside 30 min (`hd:legal`), session `blocked` on that page, `hdfilm_legal_block` records its text; Dizipal floor 2150 → 2161, its `/ajax-player-config` 520 handled as an outage (`DIZIPAL_PLAYER`); a host silent through a second breaker opening is skipped without a second pass; series stages tell `no_player` from `no_episode` |
| 2026-11-23 | `95b54a7` | `da808ecc-f34b-4e17-befd-392d6ccf1769` | HDFilm plays on 1-2 phones since the gate (`ready` after one page load everywhere else): `webSession` acks each request, replaces a WebView that stops answering, times a sent read out at 9s, returns error pages; challenge told apart from its translated title; `hdFilmGet` goes straight to the session while the gate is up, one native try, app-block page retried with `X-Requested-With`; `/rplayer/` and `.mobi` asked together; search falls back to the session; `player_resolve` carries `tiers`/`passes`/`hdReads`, `ready` carries `loads`/`title`/`engine` |
| 2026-11-22 | `ff7d3dc` | `981706f2-b327-4019-8c48-2c2c85222cdc` | Dizipal origin down (502) since 11-21: `isOriginDownStatus` (502/504/520-530) is a breaker strike and its skips don't trigger the second resolve pass, so a miss is one pass, not 13-17s; player recovery classifies the error — refused link (401/403/404/410) → fresh link at once, 429 → reload held 4/8/12s |
| 2026-11-20 (2) | `68f47f1` | `08b44529-f268-4218-8073-23d3336c499c` | Freeze watchdog for native streams (20s without progress → reload at position; `streamHealth.ts`); reload budget refills after 2 min; spent budget or expired link → fresh resolve resumed at position; HDFilm links remembered 10 min and forgotten before any re-resolve; `recoverFromHdFilmFailure` no longer leaves the loader up; `player_stream_recovery` telemetry and `cause` on `player_silent_retry` (Past Lives) |
| 2026-11-20 | `4eab960` | `e0b66bce-6fab-48bc-a67f-e6a8bf556872` | HDFilm film pages are challenged too: every main-origin path but `/search/` is a session path, read session-first while it is open or opening, warmed from film and series pages; `/rplayer/` inline source (`file:(function(){… return NAME(ARG)})()`) decoded by running the call in the interpreter (Verity, The Dog Stars); `scoreMatch` prefixes need a word boundary (The Beast → "Canavarcıklar"); Dizipal floor 2149 → 2150 |
| 2026-11-19 | `79b65db` | `d5aeb4b9-f391-45d0-a796-213bb4ddcd8c` | Watch-history RPC flush path sanitises its range-checked scalars through the shared `buildWatchHistoryScalarFields` (it sent `runtime_minutes` etc. raw, so out-of-range runtimes failed the CHECK and dead-lettered — 170 writes 11-17..19); reconcile recovers the dropped entries |
| 2026-11-15 (2) | `8e3e066` | `c140ee56-5345-4e84-8521-1ff0a6349470` | HDFilm app-blocks its `/rplayer/` embed (403 "desteklenmiyor") while `.mobi` 404s, killing native playback; `/rplayer/` added to `isHdfilmSessionPath` and `hdFilmGet` reroutes the app-block page (`isHdfilmAppBlockResponse`) through the WebView session that holds browser clearance |
| 2026-11-15 | `0cf260c` | `fb3a25da-e164-4082-b1f6-6027e00b831e` | Native `VideoView` renders on a `SurfaceView` (not `TextureView`) so HDR/PQ streams tone-map to the SDR display instead of showing dark (The Mandalorian); a Watch Together room keeps `TextureView` for its face-cam overlay; Dizipal floor 2148 → 2149 |
| 2026-11-12 (2) | `bb8bd86` | `15da0de7-c2e2-4813-a14f-385670b1d8a4` | Library (watchlists, liked, watch history, episodes, sync queue) moved from AsyncStorage to crash-safe files; three-way cloud reconcile on launch/foreground; Journeys long-press and auto-mark log offline with a fallback entry; Watch Together video forced to VP8 |
| 2026-11-12 | `2981572` | `95a4846d-c936-4bc7-adc3-1ccae49ce1db` | HDFilm `/dizi/` pages still challenged after native retries are read through a hidden WebView session (`hdfilmSession`; shared `webSession`/`WebSessionBridge` with Kült Filmler), warmed from series pages after a recent challenge; Dizipal floor 2147 → 2148 |
| 2026-11-07 | `19099b6` | `979f0929-eff1-4be8-97c3-2bb91fe6fbf8` | Kült Filmler session gives up at once on Cloudflare's block page (`blocked`) or a WebView load error (`load_error`) instead of after the 20s challenge timer; Dizipal floor 2145 → 2147 |
| 2026-11-01 | `d92b285` | `ea4bdbb9-c657-42d5-bd0c-7d025f8f49ce` | `resolveNativeAlternativeToHdFilm` retries Dizipal under TMDB's Turkish title like the main resolve (HP7 Part 1); Dizipal floor 2143 → 2145 |
| 2026-10-28 (2) | `3099420` | `8f93c4a4-ed26-4ce1-a043-661951b858ca` | HDFilm `/rplayer/` fallback when `.mobi` 429s or decodes nothing (The Cycle); search plan ends with the distinctive word; listing entities decoded; Vol/Part/roman folding |
| 2026-10-28 | `1208b95` | `6146176d-7754-46cf-bf07-e0c80f3557de` | `splitDualTitle` tries runs of adjacent parts (John Wick 3); Dizipal URL guard trusts an exact search row; `&`→`and` spelling and pre-colon prefix before the empty cutoff (Songbirds & Snakes); `hdfilm_embed_rate_limited` telemetry |
| 2026-10-26 | `7f763bf` | `273b435b-eb03-4733-bdec-5c2f7a00c59a` | imagestoo packed FirePlayer embeds unpacked (HP7 Part 1); `Sec-Fetch-*` stream headers + Dizipal stream pre-check (The Invite); a pass that skipped a provider is retried, Retry clears breakers (The Fall); Dizipal numeric JSON-LD year, floor 2143; Kült warm deferred 1.5s, 3 min idle/cooldown; list key guard |
| 2026-10-23 (2) | `7ff117f` | `6f0f5049-49a2-4af5-b35d-1e079c60cd72` | Kült Filmler session WebView drawn (360×640, opacity 0.01, beneath the navigator; opacity 0 stalled the challenge on phones), warmed from detail screens, 20s challenge budget, timeout telemetry carries page state |
| 2026-10-23 | `7be516a` | `0cfe3425-18a4-4579-91b1-c9d150cfd4fa` | Kült Filmler as tier 4 (hidden WebView session past its Cloudflare challenge; ok.ru + FirePlayer players); HDFilm decoder keyed by the embed's hostname (interpreter page globals); Dizipal `/_pb` player beacon before player-config; Dizipal floor 2141 → 2142 |
| 2026-10-18 | `e4d54a7` | `fe986646-7367-428c-b85a-a3195001b143` | TMDB images load from `tmdb.streamboxapp.stream/t/p/…` (image.tmdb.org's Azerbaijani BunnyCDN edges refuse connections); a failed image retries on the other host at once; one disk-cache key for both hosts |
| 2026-10-16 (2) | `818e38f` | `d95b3381-efba-4204-8b71-b727e3d280cc` | Dizipal search sends ASCII-only queries (its search returns nothing for non-ASCII; Dune: Part Two is listed under its Turkish title); direct-slug probe reads through the gate-safe fetch |
| 2026-10-16 | `a67b739` | `2e7cddff-f3f8-4fc8-bfce-fd5c99a83643` | Dizipal watch pages fetched past the 429 Turnstile gate (`//bolum/…`, crawler-agent fallback); `CachedRemoteImage` retries failed loads (2s/5s/12s) and reports `image_load_failed`; Dizipal floor 2137 → 2140 |
| 2026-10-08 | `30bca9b` | `47ebebd2-a0af-423c-8823-d9ac978f2cdf` | Dizipal floor 2135 → 2137 |
| 2026-10-05 (2) | `83e0f44` | `27c0d390-1afb-4e61-b579-53828f1a4de1` | Home / Movies hub cache keys bumped so lists saved before the cinema filter are discarded; Settings footer shows the running update id and publish time |
| 2026-10-05 | `129aa20` | `5b285890-94f2-4874-9497-ce872cbc6ef7` | Discovery rails hide films still in cinemas (TMDB `release_dates`: shown once a digital/physical/TV release is past, or 90 days after cinema release); Trending rail tops up from page 2; Dizipal floor 2135 |
| 2026-09-27 | `3c5199e` | `ce7ffcde-8541-455f-a54a-3978f0cce3a8` | Dizipal's player-config now AES-encrypts the embed URL (`enc`, key k1 XOR k2); decrypted on device in pure TS, so Dizipal titles play again instead of falling to Dizibal's single-audio streams (*Succession* regains English audio) |
| 2026-09-25 | `a74377d` | `645e40af-2006-4d59-a993-8f4a1575692c` | Dizipal back on the numbered chain (2134, classic site, single-use session-bound `data-cfg` → `/ajax-player-config`; clone path and resolver Worker removed); providers resolved in parallel by priority; Dizibal series player 10s timeout; per-host breakers; detail screen no longer awaits dead imdbapi.dev, movie details persisted, TMDB custom domain first, provider config cache-first |
| 2026-09-24 (3) | `3de33f0` | `3a55ef0f-814a-4db6-9cb0-39f64f331a58` | Dizipal's resolver reads the watch page itself (the player host binds the token to whoever fetched it) and caches under the host's throttle |
| 2026-09-24 (2) | `23c63b5` | `deb84267-3e6c-4600-b805-317bd015f69a` | Dizipal follows its rebuilt site (POST `/bg/searchcontent`, `/film/{slug}-film-izle`, `div[data-rm-k]`) and resolves the stream through `streambox-dizipal-resolver`, because its player host 403s our users for every dynamic path while serving the media fine |
| 2026-09-24 | `25d0007` | `6725b6a2-bf14-484a-86b1-7831ba09e22f` | A provider that answers nothing is set aside after two dead calls (Dizipal's origin went 502 and starved Dizibal of the budget — *Star Wars* reported "Not available"); franchise catalogue audit: 55 titles re-punctuated, two entries given their missing tmdb_id, six series' episode counts, 17 titles added |
| 2026-09-22 | `d5a3bad` | `3d87c34d-8f3e-4aae-8d2d-febd113dcbb2` | Dizibal follows its rebuilt site (search → page → pilavyer HLS / direct MP4; movies, series, anime); FirePlayer root-relative subtitles (Criminal Minds CC); a found title that won't start re-resolves silently instead of "Not available", 15s stall watchdog, transient-miss retry |
| 2026-09-20 | `4dd1670` | `8c96926e-594b-4974-8f3b-c7eb12957da6` | Full cast (20) survives the cloud round-trip so Stats keeps ensemble leads; resolver awaits its in-flight pass and skips the pointless retry ("Not available" 3.3 s → 1.2 s); player error/Not-available copy localised |
| 2026-09-20 | `aeb3510` | `9b4e6424-b175-49a4-bede-e04f841762c2` | Dizipal encrypted `data-cfg` + HDFilm Sep-20 decoder (both tiers native again); provider player never shown, failed HDFilm tries others natively, real Retry; announcements older than the install hidden |
| 2026-09-18 | `d83c558` | `88228e31-f0bd-4fca-bb5f-a7c769eacc97` | Dizipal 2132 → 2133 floor |
| 2026-09-17 | `c6357aa` | `136302d1-fa59-4fc9-820c-5dcb3c9e13b8` | Sync queue surfaces rejected writes with backoff/dead-letter; WebView trust anchored to hostnames |
| 2026-09-15 | `fdcdb56` | `413b4741-25b4-413f-8ca1-8015e36830e3` | Dizibal wrong-film guard, Stats cast backfill, language/poster cache, playback buffer, Bakcell host failover, launch splash |
| 2026-09-14 | `6845830` | `377d7005-7033-4da1-851a-f90370ac2fe8` | Dizipal 2130 → 2131 floor |
| 2026-09-11 | `5987121` | `4b9f5051-51cd-42d6-b34b-c476dc8a941c` | Full-title search, apostrophe queries, watched leaves watchlist, actor stats depth, nav back stack, language switch |
| 2026-09-02 | `faf0e43` | `4fc77eff-1b8f-43ff-a389-14cc79675de5` | Dizipal `data-cfg` playback, stale-base floor, HDFilm first-request challenge retry |
| 2026-08-10 | `7d08cc1` | `de6dcbdb-b64d-4e4b-9d06-2d7b512f6852` | Non-Latin titles, ±1 year, audio track names, subtitles off by default, daily hero rotation |
| 2026-08-02 | `effb1d8` | `f192271c-b031-4a42-9619-c40c871b4f6c` | HDFilm decoder interpreter, Dizipal handshake, audio picker, season history sync |
| 2026-07-23 | `70ea35c` | `9ad008d5-55d7-496e-b6c8-7c8b03d40c4f` | YouTube player revert, chat delivery, launch smoothness |

---

## 4. Operational knowledge (hard-won — read before touching providers)

### Providers
- **HDFilm (tier 1) today (2026-11-26).** Three things stand between the app and an HDFilm
  stream; each has its dated note below.
  1. *Some networks are refused outright.* Every request, the search included, answers **451**
     ("Yasal Nedenlerle Erisime Kapali"). Most viewers are on such a network. The app cannot
     pass it; it sets HDFilm aside for 30 minutes (`hd:legal`).
  2. *Every page but `/search/` refuses non-browser clients* (Cloudflare's challenge on film,
     series and episode pages; an app-block page on `/rplayer/`). The app reads them through
     a hidden WebView session (`hdfilmSession`) that fetches same-origin.
  3. *The stream URL is obfuscated*, and the obfuscation rotates. `rapidrameScript.ts`
     interprets the live decoder; follow `decoder-recovery.md`.
  4. *The page does not name its player* (since 2026-12-07). Its source buttons are asked
     for it: `/video/{id}/`, then the `/__hdc/r/…` redirect to `/rplayer/{id}/` (dated note
     below).
  5. *Its address changes.* `.nl` redirects to `.is` since about 2026-12-18; the session
     follows such a move by itself (dated note below).

  Nothing outside a phone can check HDFilm. The Worker monitor and CI are datacenter IPs
  (403), and since 2026-11-19 `npm run check:hdfilm` cannot read a gated page even from the
  owner's PC (it exits 2). Health comes from telemetry: `player_resolve` (`tiers`,
  `hdReads`), `hdfilm_session` and `hdfilm_legal_block`, with queries in `docs/live-ops.md`.
  A change is verified by capturing pages in a real browser and replaying them through the
  resolver (`decoder-recovery.md`).
- **HDFilm's pages stopped naming their player (2026-12-07, fixed 12-14).** Every film and
  episode page now carries `<iframe data-v="…" data-src="about:blank">` and source buttons
  (`button.alternative-link[data-video]`: "Close", "Rapidrame", and a hidden decoy with
  `aria-hidden="true" inert` that no viewer can press). The page's script asks
  `GET /video/{id}/` (403 without `X-Requested-With: fetch`) for
  `{"data":{"html":"<iframe data-src=\"…/__hdc/r/{hex}/\">"}}`, and that address answers 302:
  `/__hdc/r/…` to `/rplayer/{rapidrame_id}/?sg=…` on the same origin, `/__hdc/c/…` ("Close")
  to the .mobi embed on another origin. The app found no embed in the page, so every play for
  the viewers HDFilm accepts answered `hd:no_stream` for a week (0 HDFilm plays 12-07 →
  12-14, against 8-12 a day before) with no failed read in `hdReads`. The decoder itself
  had not changed. Now `resolveHdFilmNativeFallback` falls back to the buttons
  (`readHdFilmSourceButtons`: decoys skipped, Rapidrame first, at most two asked), reads
  `/video/{id}/` and the `r` gate through the session, and decodes the page the redirect
  lands on. The session's fetch reports its final URL (`WebSessionFetchResult.url`), so the
  stream's referer and subtitle base are `/rplayer/{id}/` as before. A `c` gate is not
  followed: the session's fetch cannot cross origins, and .mobi turns the app away anyway.
  One request more per HDFilm play than before. `hdReads` names the new steps `video` and
  `gate`. Verified by replaying two captures (a film, an episode) through the resolver,
  both ending in a playlist that answered 200; not verified on a phone.
- **HDFilm moved to `hdfilmcehennemi.is` (about 2026-12-18, handled 12-24).** The `.nl`
  address answers 301 to `www.hdfilmcehennemi.is`; pages, `/video/{id}/`, the `/__hdc/` gate
  and the decoder are unchanged there. The `provider_configs` row still says `.nl`, and the
  monitor's bot has no command for HDFilm, so the owner changes that row by hand. Until
  12-24 a phone learned the new address only from a search that succeeded
  (`recordObservedBaseUrl`): the detail-page warm opened the session on `.nl`, the WebView
  was not allowed to follow the redirect off the session's origin, and it sat on a blank
  page, which has a body and no challenge and so reported `ready` with an empty title
  (33 of 41 sessions on 12-23). Viewers HDFilm accepts paid for a second session and
  challenge on their first play (`hd:hit` at 4-10s, against 1-3s; `hd:pending` losing to
  Dizibal); viewers it blocks never learned the address at all, their searches answering 451.
  Now: the page probe posts `location.href`, and a page that is not on the session's origin
  is never ready; a redirect of the session's page to another origin is offered to the
  session's owner (`onSiteMoved`), and HDFilm's accepts `hdfilmcehennemi.<tld>` over https,
  records it as the observed base URL and reopens the session there (`hdfilm_session`
  `moved`, at most two moves per opening). Shipped fallback and the session's initial
  origin are `.is`.
- **FilmizleTV (tier 3, 2027-01-02)** — filmizletv.to, a Laravel catalogue (Turkish titles
  with the English name alongside) that carries dual-audio HLS and is reachable without a
  challenge from Azerbaijani residential IPs (Cloudflare serves a 200, no Turnstile on the
  player path — the one Turnstile widget on a film page is the *report-abuse* form, not the
  player). It sits after HDFilm and Dizipal and before Dizibal. Everything resolves on device,
  no WebView. Chain: `GET /arama?q={title}` (plain GET, no CSRF) → an HTML grid of
  `<a class="tv-afis" href="/film|dizi/{slug}">` cards, each with the Turkish title
  (`span.ad`), the English name (`span.orj`) and the year (in the poster `alt`); scoring ranks
  both names, so English titles match directly and a Turkish-only listing is caught by the
  shared Turkish-title retry (`rankFilmizletvResults`). → the watch page: the film url itself,
  or `{dizi url}/sezon-{S}/bolum-{E}`. Its HTML carries a `csrf-token` meta and an Alpine
  component `bx(JSON.parse('[{"i":<partId>,"s":"<signed token>"}]'))` (one entry per source;
  the JSON's quotes are written `\u0022`); a page with no `bx(...)` is trailer-only
  (unreleased). → `POST /px` with `i` + `s` (form-encoded), `X-CSRF-TOKEN` (the meta token)
  and `X-Requested-With: XMLHttpRequest`; the session cookie the page GET set rides the native
  cookie jar (the same assumption as Dizipal's `PHPSESSID`). 403/404 there is the site's own
  "no" (an expired/bad token), not an outage. → `{ "u": "<embed url>", "pr": [ads] }`. → the
  embed (vidmixi.com and same-engine hosts) carries an inline
  `bePlayer('<passphrase>', '{"ct","iv","s"}')` call: a CryptoJS OpenSSL-salted AES-256-CBC
  blob whose key+IV come from the passphrase and salt via EVP_BytesToKey (MD5). Decrypted in
  pure TS (`src/services/opensslAes.ts`, MD5 + EVP + the shared `aesCbc.ts`, so OTA-safe) to
  the player `setparams`, whose `video_location` is the HLS master and `strSubtitles` the
  WebVTT tracks (paths relative to the embed origin). An embed host whose page has no
  `bePlayer(...)` is one this resolver does not decode, and the title falls through to Dizibal.
  Each embed host has its own breaker (`FilmizleTV embed <host>`), like Dizipal's.
  **The first release (`390f9cd`) never played and took plays from other tiers**: it returned
  `source: "filmizletv"`, which `PlayerScreen` does not know (native streams are `direct` or
  `dizipal_direct`), so a hit outranked Dizibal and Kült Filmler and then loaded nothing. A new
  provider returns `source: "direct"` and names itself in `provider`. That release also searched
  only the exact title; the site matches its listing literally ("Deathly Hallows - Part 1", not
  ": Part 1"), so the bare names of `generateSearchQueries` are swept now. `/arama` allows 30
  requests a minute and then answers 429, which ends the sweep. Verified by running
  `resolveFilmizletvStream` from Baku and reading master, video and audio playlists and a segment
  of each: the eight Harry Potter films (Turkish + English audio), Inception, Dune: Part Two,
  Spider-Man: No Way Home. (The first release's "Dune: Part Two" check had opened the Part Three
  page.) The owner played Harry Potter from it on a phone the same day. Dune: Part Two and
  Inception did not play: their masters declare `BANDWIDTH=2542739000` (1000x too large), over
  ExoPlayer's 32-bit int, and it throws the playlist out (`NumberFormatException` in
  `player_silent_retry.reason`). `playableFilmizletvStreamUrl` reads each master and, only when a
  bandwidth overflows, hands the player a repaired copy as a base64 `data:` URI. Custom headers
  are not sent for such a source; vidmixi and its segment hosts do not need them.
- **Dizipal's player wants a ticket (2027-01-02, open).** Dizipal's last plays were on
  2026-12-28 (49 on 12-27, 2 on 12-28, none since); search and pages still answer. On
  dizipal2171 the watch page now loads `altcha-gate.js`, `pcfg-init.js` and
  `bracket-init.js`: it solves a proof-of-work challenge (`GET /_al_challenge`, SHA-256
  over `salt + n` up to `maxnumber`, `POST /_al_verify` → `{ success, ticket }`, good for
  two hours), sends the `/_pb` beacon, trades the container's new `data-k="pk_…"` for the
  player token at `POST /_pi` (`{ success, s }`, on the `_pi_s` cookie the page render
  set), and sends `X-Altcha-Ticket` with both `/_pi` and `/ajax-player-config`. The
  doubled-slash page the app reads still carries a `data-cfg`, but the config POST answers
  403 `{"success":false,"error":"no_ticket"}` for every title. **The app does not solve the
  challenge**: that is passing the site's bot check, and it is the owner's decision, not a
  routine fix (recorded here, not decided). Until then `isDizipalTicketRefusal` opens the
  `DIZIPAL_PLAYER` breaker on the first `no_ticket` (one render, no second pass), so the
  tiers below stop waiting out the priority grace: `dp:miss` in a few milliseconds on every
  play but one per cooldown. Consequence seen by viewers: titles whose English audio came
  from Dizipal play Turkish-only or not at all. The Harry Potter films: Dizibal has only
  *Deathly Hallows 2*; HDFilm has all eight as "DUAL", but the dual audio is on its `.mobi`
  ("Close") player, which turns the app away; the `/rplayer/` stream the app plays is the
  single-audio one by `resolveHdFilmNativeFallback`'s own note (not re-measured today). Dizibal streams can carry both (`LANGUAGE="tr"` and `"en"` on
  *Inception*), so "Dizibal is single-audio" is per title, not a rule. Floor 2169 → 2171.
- **Subtitles losing a line (2027-01-02).** Reported on a tablet: "subtitles cut sometimes".
  The files were not at fault: five Dizibal files gave one cue per timing line, no
  overlapping cues, two lines at most, 43 characters at the longest. The overlay was: the
  `Text` sat in a box shrink-wrapped to its widest line (`alignItems: "center"`,
  `maxWidth: "92%"`). Where Android draws that line wider than Yoga measured it (pixel
  rounding on a fractional density, a bold or replaced system font), the last word wraps and
  the cue's last line falls outside a box measured one line short. The `Text` now stretches
  across the overlay and centres its lines, so the measured width is never the line's own.
  Not reproduced on a device; if it still happens, the next suspect is the fit button
  (`contentFit="cover"` crops the picture, and with it subtitles burned into an ok.ru
  stream). Also: `subtitleTextAt` shows every cue running at that moment, not the first; a
  digits-only line ends a cue only when a timing line follows it; a first cue directly under
  `WEBVTT` is kept; `decodeSubtitleText` strips tags and `{\an8}`-style overrides, not
  whatever lies between a stray `<` and `>`.
- **Dizibal moved to dizibal.icu (2026-12-26).** From 2026-12-24 about 16:00 UTC
  `dizibal.org` answered Cloudflare's 522 (origin down; it takes 19s, so the app saw its own
  5s timeout: `db:miss/50xx`), and no Dizibal play was recorded for two days, where it had
  been 22-36 a day. The site had moved to `dizibal.icu` with no redirect: same pages, same
  player (`pilavyerplay.top`, whose stream token names `dizibal.icu` as its origin). Found
  through a web search for the site's name, not from the old address. The shipped fallback is
  `.icu`, and a published or cached row still naming `dizibal.org` is read as it
  (`STALE_PROVIDER_BASE_URLS`), so the app did not wait for `/set_dizibal`. The search answer
  changed with it: items are `{ title, alt, url, year, badge }` (`alt` the English name,
  `year` a number) and anime has its own `anime` list; `rankDizibalSuggestions` reads both
  shapes, and `alt` settles a Turkish listing without opening its page. `direct` MP4s
  (`/video/bolum/{id}`, the anime films) answer 413 to HEAD, to a plain GET and to
  `Range: bytes=0-`, 206 only to a bounded range: the native player cannot play them, the
  HEAD probe fails, and they are "not found" on Dizibal for now.
- **A settled outage is probed once (2026-12-26).** With Dizibal dead, each time its
  breaker's cooldown ended the probe was two 5s timeouts in two resolver passes: "Not
  available" took a median 10.0s on 12-25 (4-6s the week before). A host in a settled outage
  (`isSettledOutage`) now reopens its breaker on one more unanswered request, and that
  request is not counted as a transient failure, so it does not start a second pass
  (`isProbeOfSettledOutage`). A first outage still takes two silent requests.
- **Kült Filmler's cold start (2026-12-26).** Reported as "Sentimental Value was on Kült
  Filmler and now says Not available". The site was fine (search, page, FirePlayer and
  playlist all answered). On phones the challenge takes a median 10.5s and over 15s for a
  quarter (239 cold sessions, three weeks), the session was warmed only 1.5s into a detail
  page, and the tier waits 10s: the first Watch answered "Not available" and the second
  played (`kf:miss/10010`, then `kf:hit/2344` three minutes later). Passes also kept arriving
  right up to the 20s challenge limit (24 in its last two seconds; 134 timeouts still on the
  challenge page in ten days), and a timeout rests the provider 3-30 min. Now the session is
  warmed 5s after the app shell mounts (`KULTFILMLER_LAUNCH_WARM_DELAY_MS`,
  `WebSessionBridge` `warmAfterMountMs`) as well as from detail pages, and the challenge gets
  30s. The tier's 10s limit is unchanged.
- **HDFilm `nobutton` was trailers (2026-12-26).** The `page:web:nobutton` reads of 12-24/25
  were episodes HDFilm lists before release: the page's only player is
  `<iframe class="youtube">`. Those now read `page:web:trailer`; `nobutton` is left for a
  page with neither, which would mean the page changed.
- **Dizipal's slow answer, handled (2026-12-24).** On dizipal2168 (since 12-18; floor 2165 →
  2168) `/ajax-player-config` takes 3-5s from a fast line and more on a phone. At the 6s
  timeout the app gave up, rendered the page again and gave up again, running out the
  tier's 12s: `dp:miss/12012` with `passes: 1` on most of the week's slow "Not available"
  answers, for titles Dizipal has. The POST now gets 9s (`DIZIPAL_PLAYER_CONFIG_TIMEOUT_MS`)
  and an unanswered one is not followed by a second render. And the priority grace no
  longer holds a lower tier's stream for a Dizipal that cannot make it: the last
  player-config time is remembered for 30 minutes, and while it is at least the grace
  (2.5s) `firstHitByPriority` does not wait for the Dizipal tier
  (`isDizipalTooSlowToWaitFor`, `isWorthWaitingFor`). HDFilm is still waited for, and so is
  Dizipal again as soon as one of its answers comes back quickly. The first play of an app
  session, before anything is measured, waits as before.
- **Dizipal's player answer is slow for the app (2026-12-14).** On dizipal2165 (since 12-07;
  floor 2164 → 2165) `/ajax-player-config` takes about 3.3s for the `cfg` the doubled-slash
  page hands out (432 characters), against 0.3s for the 56-character one a browser gets on
  the plain path. Asked plainly, the plain path now answers 200 with no `data-cfg` at all,
  so the doubled slash is the only door, and it is the slow one. Dizipal plays take 5-7s
  to start. The app is left as it is: the fast path is behind a browser check.
- **HDFilm's decoder keys off the embed page's own hostname (2026-10-22).** The key string
  gains `self.location.hostname` (also spelt `location['hostna'+'me']`, `window.location…`,
  `document.location…` or bare `location…`, varying per request), and the parts are split on a
  random character. The interpreter now has read-only `location` / `self` / `window` /
  `document` objects for the page the embed came from (`runRapidrameDecoder(…, pageUrl)`), so
  every caller passes the embed's URL. Until then every HDFilm title fell through — 41
  `not_found` resolves on 10-22 against a usual ~7.
- **How HDFilm's gate grew, and how the app reads past it (2026-11-11 → 11-23).**
  - *11-11.* `/dizi/` pages (the show and every episode) answer non-browser clients with
    Cloudflare's managed challenge (403 `cf-mitigated: challenge`); until then a native retry
    usually passed. Headers make no difference (tested: XHR, Accept-Language, full browser
    navigation headers). The fix (11-12) is the hidden WebView session, the same machinery as
    Kült Filmler's: it holds HDFilm's 8 KB 404 page at `/dizi/streambox/` and runs each read
    as a same-origin `fetch()`. 12s challenge budget; closed after 3 idle minutes.
  - *11-15.* `/rplayer/` answers non-browser clients a 403 "Uygulama desteklenmiyor" page
    (open-in-Chrome, `intent://…package=com.android.chrome`), matched by its body
    (`isHdfilmAppBlockBody`: it has no `cf-mitigated` header, and a 200 can carry it), while
    the `.mobi` embed host 404s. `/rplayer/` reads moved into the session; the decoder did
    not change.
  - *11-19.* Film pages are challenged too, so `isHdfilmSessionPath` is every path on the main
    origin except `/search/` (JSON, needs `X-Requested-With: fetch`). Film and series detail
    pages warm the session (`scheduleHdfilmWarm`) unless a native request passed in the last
    30 minutes or the network is 451-blocked. The same week the `/rplayer/` config dropped
    its parts variable for an inline call,
    `sources: [{file:(function(){ …guards on a hidden data-v element…; return NAME(ARG); })()}]`,
    where NAME is named afresh per request and written as a declaration or an expression, and
    ARG is `"a~b".split("~")` (any separator, `/` escapes) on one request and an array literal
    on the next. `decodeRapidrameInlineSource` runs the call as written in the
    `rapidrameScript` interpreter (nested functions go in as expressions; declarations are not
    supported there).
  - *11-23.* Session hardening, all still in place. `hdFilmGet` goes to the session first
    while it is open or opening, and for 30 minutes after a native request met the gate
    (`isHdfilmGateUp`). A native gate answer is tried once, not three times, and is not
    counted as a failed request when the session answers; an error page read in the session
    is final. The page acknowledges each request (`ack`); a WebView that does not within 2.5s,
    or whose renderer process died, is replaced once (`recycled`). A read that was sent times
    out after 9s, not challenge + request (20s). The probe tells Cloudflare's challenge by
    `_cf_chl_opt.cType`, not by its title, which is translated to the phone's language. A
    read answered with the app-block page is asked once more with `X-Requested-With:
    XMLHttpRequest` (`ok-xrw` in `hdReads` if that ever helps; not seen so far). Search falls
    back to the session when the native request fails.
  - *A `ready` session proves little by itself.* From 11-15 to 11-26 every phone logged
    `ready` while HDFilm served at most two viewers a day: first because the decoder's shape
    had changed (11-15 → 11-19), then because the "ready" page was the 451 page below. `loads`
    and `title` on the `ready` event, and `tiers`/`hdReads` on `player_resolve`, say which.
- **HDFilm answers 451 to most viewers' networks (found 2026-11-26).** The diagnostics shipped on
  11-23 showed why HDFilm had fallen from most plays for 4-7 viewers a day to 1-2 since 11-19
  (`not_found` from ~10% to ~40% of resolves): on 17 of 23 viewers the session's one-load "ready" page is titled
  **"451 - Yasal Nedenlerle Erisime Kapali"** and every search reads `search:native:451
  search:web:451`, natively and in the WebView, on WebView 92 through 158. It is HDFilm's own
  legal block for some networks (which ones is not known: no country is recorded; the six
  viewers it works for include the owner in Baku). None of the 11-23 candidates was the cause,
  and nothing in the app can get past it. So the app now only stops paying for it: a 451 sets
  HDFilm aside for 30 minutes (`isHdfilmLegallyBlocked`; lifted by Retry), the tier reads
  `hd:legal`, the session treats the page as blocked (`blockedExpression`), detail pages do
  not warm it, and once per app session `hdfilm_legal_block` records the page's text and
  links, in case it names another address. HDFilm also removes single titles: Dune (2021) and
  The Rings of Power have their pages but an empty `player-container` (`hd:no_player`).
- **A host this phone cannot reach is asked through two openings, then left alone
  (2026-11-26).** `resolveWebPlayerUrl` used to clear the whole breaker whenever a pass had
  skipped a host, so a host the viewer's network drops (Dizibal, for two viewers) was asked
  again by every resolve's second pass: 9-17s per "Not available". An opening is now counted
  once (requests in flight when it opened no longer inflate `outages`), the second pass
  reopens only first-time outages (`reopenUnsettledProviders`), and a host silent through a
  second opening (`isSettledOutage`) is skipped without a second pass until its cooldown
  (2, 4, … 15 min) lets one probe through. Retry on the player still clears everything.
- **Dizipal moved to dizipal2161 with its player down (2026-11-26).** 2150 redirects there
  (2151-2160 never existed; the page says 2162 is next). Search, pages and `/_pb` answer, but
  `/ajax-player-config` returns Cloudflare's **520** for every title, in a real browser too,
  so nothing plays on the site itself. The endpoint has its own breaker name
  (`DIZIPAL_PLAYER`): a 520 there is an outage, not a failed request — one render instead of
  two, no second pass, and after two the whole Dizipal tier stands down for the cooldown.
  Floor 2150 → 2161; the Supabase row still says 2149 (`/set_dizipal`).
- **Dizipal's player refuses instead (2026-11-29).** The site moved 2161 → 2162 on 11-27 (the
  owner set the Supabase row the same day; floor 2161 → 2162) and last served a play on 11-27
  07:19 UTC. Since then `/_pb` answers 403 `{"ok":false}` and `/ajax-player-config` 403
  `{"success":false}` for every title, for the site's own page in a real browser too; the
  handshake itself is unchanged. A 403 is an answer, so no breaker opened and every play ran
  the whole chain (8 requests) to hear it: a stream Dizibal already had waited out the 2.5s
  priority grace on most plays, and on slow links `dp` was still `pending` at the 20s
  ceiling (14 "Not available" answers in two days). Now: a beacon refused on both renders
  opens `DIZIPAL_PLAYER` (`noteProviderDown`: settled at once, 1 → 15 min cooldown, one probe
  per cooldown); a config rejected after an accepted beacon is still that title's answer. The
  Dizipal tier has its own 12s limit (`DIZIPAL_TIER_TIMEOUT_MS`), and the tiers wait at most
  4s from the start of the resolve for TMDB's Turkish title (`TURKISH_TITLE_WAIT_MS`; the
  TMDB client allows 12s per host). `getTurkishAlternativeTitle` no longer caches a failed
  lookup as "no Turkish title".
- **Kült Filmler sessions that never pass (2026-11-29).** Two viewers' sessions timed out 42
  times in two days without one success, 20s of a second WebView each, three minutes apart.
  `webSession` takes `maxFailureCooldownMs` (Kült Filmler: 30 min): each challenge in a row
  that times out or is blocked doubles the rest (3, 6, 12, 24, 30 min); a ready session
  clears the count, a page that would not load does not count, Retry still asks at once.
  HDFilm's session keeps its flat rest.
- **The second pass only follows a short first pass (2026-12-06).** Dizipal's player came
  back on 2026-11-29 and the site moved 2162 → 2163 → 2164 (row set by the owner 12-04;
  floor 2162 → 2164); all four providers served plays. What was left was slow "Not
  available": 27 took 12s or more in a week. Of 92 second passes since 11-23, one ended in a
  play (6.5s after a short first pass); the other 91 were misses averaging 12.5s. They
  followed first passes that had waited out a silent host (two 6s timeouts, or the 12s
  Dizipal limit) or Kült Filmler's challenge (the 14s tier limit, counted as transient), and
  then asked the same hosts again with the 6-8s left. Now a second pass runs only when the
  first ended within 10s (`RESOLVER_SECOND_PASS_WITHIN_MS`), and Kült Filmler's tier waits
  10s (`KULTFILMLER_TIER_TIMEOUT_MS`, was 14) and no longer asks for a second pass: every
  Kült Filmler play in two weeks had its stream within 9.4s, none came from a second pass.
  No play since 11-23 took longer than 15s to resolve and one took longer than 12s (of 424),
  so the 20s ceiling is now only a backstop.
- **Title prefixes are whole words (2026-11-19).** `scoreMatch` took any listing that began
  with the target's letters as a prefix match, so Dizipal's retry under TMDB's Turkish title
  "Canavar" (The Beast, 2026) accepted "Canavarcıklar" and played another film. Prefix and
  substring matches now need a word boundary ("Aliens" is not "Alien").
- **HDFilm has two sources for a video: the `.mobi` embed and `/rplayer/{rapidrame_id}/` on
  the main domain (2026-10-28).** The `.mobi` embed's `rapidrame_id` names the rplayer page,
  so no extra page read is needed. Since 2026-11-23 `resolveHdFilmNativeFallback` asks both at
  once and prefers `.mobi` (its streams carry the dual audio) when it answers within 600ms of
  the rplayer page; before, it asked `.mobi` first and waited out its failure. Since
  2026-11-15 `.mobi` 404s for the app, so in practice the rplayer page, read through the
  session, serves every play. The rplayer decoder is packed, so the unpacker unescapes the
  payload literal first (`unescapeJsStringLiteral`); its config keeps a commented-out
  `//sources: [{file:atob(file_link)}]` ahead of the live one; its captions are root-relative
  with `\u` labels. Streams come from `*.rapidrame.com` and play with `streamRequestHeaders`.
- HDFilm does not tokenize apostrophes: search `Rosemarys Baby`, not `Rosemary's Baby`.
- **HDFilm's search matches the listed title literally, punctuation included** (2026-10-28):
  "The Hunger Games: The Ballad of Songbirds & Snakes" finds nothing, nor does it with the colon
  stripped; "…: The Ballad of Songbirds and Snakes" finds the film. `generateSearchQueries` sends
  an `&`→`and` spelling that keeps the punctuation, and the franchise prefix before a colon
  ("The Hunger Games") counts as a bare name, so the two-empty-query cutoff waits for both.
  Before, the sweep gave up and the film played from Dizipal at lower quality.
- **Search wide, match here (2026-10-28).** Every spelling the plan sends must equal the listing
  letter for letter, and listings differ from TMDB in ways no rule foresees. The plan's bare
  names now end with the title's most distinctive word (`distinctiveTitleWord`: longest word of
  five letters or more in a title of three or more words, minus generic ones), which is a
  substring of the listing however the rest is spelled; scoring picks the film from the short
  list it returns. Listing titles are entity-decoded properly (`decodeHtmlEntities`: HDFilm
  writes "L&eacute;on", "Philosopher&#039;s", "Fast &amp; Furious"; the old decoder turned
  unknown entities into spaces), and both sides of a comparison fold "Vol."/"Volume", "Pt"/"Part"
  and roman numerals II–X (`canonicalTitleWords`). Measured with `findBestHdFilmMatch` /
  `searchDizipal` over 97 films: HDFilm 82 → 85 found (145 → 148 searches), Dizipal 68 → 69
  (373 → 429 searches; the extra ones are for titles it does not have), no title lost.
- **A title can carry " - " itself.** HDFilm lists "Turkish - English"; splitting
  "John Wick 3 Parabellum - John Wick: Chapter 3 - Parabellum" on every dash never offered the
  English title whole (score 43, "Not available"). `splitDualTitle` also tries every run of
  adjacent parts. Dizipal's slugs abbreviate (`/film/john-wick-3-parabellum`), so its URL guard
  accepts a page whose own search row names the title exactly.
- **HDFilm's embed host (`hdfilmcehennemi.mobi`) rate-limits per address**: ~60 resolves in a few
  minutes from one IP drew `429` on every embed (2026-10-28) and every HDFilm title fell to lower
  tiers. Sweep test titles slowly. Devices report it once per session as
  `hdfilm_embed_rate_limited` (carrier NAT shares addresses).
- **Dizipal (2026-09-25 onward) is the numbered chain again: `dizipal2134.com`**, on
  Cloudflare, reached by 2133's 301, with the classic site. The chain is `/ajax-search?q=`
  (JSON rows `{title, year, type: Film|Dizi, url}`; Turkish titles, but it matches English
  names too) → `/film/{slug}` or `/dizi/{slug}` → `/bolum/{slug}-{S}-sezon-{E}-bolum` →
  `#videoContainer[data-cfg]` → `POST /ajax-player-config` → `{v, t: "embed"}` → the embed
  page's jwplayer `sources[0].file` m3u8 (Referer: the embed URL). Everything runs on device;
  no Worker is involved.
- **Since 2026-09-27 `/ajax-player-config` encrypts the embed URL**: `config.v` is `""` and
  `enc: {c, iv, k1, k2}` (base64) carries it AES-256-CBC/PKCS#7 under the key `k1 XOR k2`
  (the site's `main.js` patches XHR and decrypts with CryptoJS). `decryptDizipalEnc` does the
  same on device with the pure-TS `src/services/aesCbc.ts` (no native crypto, so OTA-safe).
  Until it shipped, every Dizipal title fell through to Dizibal — whose pilavyer streams carry
  a single audio track — so series like *Succession* lost the English audio Dizipal's
  multi-audio HLS masters (`EXT-X-MEDIA TYPE=AUDIO`, Türkçe + English) offer. The monitor's
  `dizipal_playback` check now does the same POST on the page's session and requires an embed
  URL back (clear, or `enc` that decrypts), so a change here alerts "push OTA" instead of
  staying green.
- **`data-cfg` is a single-use token bound to the PHP session that rendered the page.** Posted
  from another session, or a second time, it answers `{"success":false,"message":"Invalid
  token"}`. The POST therefore rides the page read's session (the native cookie jar carries
  `PHPSESSID`; no `/ajax-token` mint is needed), and a rejected attempt re-reads the page and
  retries once with the session named explicitly (`fetchDizipalStreamUrl`). Never cache the
  page HTML for playback.
- **Watch pages sit behind a verification gate (2026-10-13 onward).** Every `/film/` and
  `/bolum/` page answers 429 with a Turnstile form posting to `/_ts_verify`; series pages,
  search and `/ajax-player-config` are not gated. The gate matches the path literally, so
  `fetchDizipalPlayerPage` asks for `//bolum/…` first, and falls back to a search-engine
  crawler user agent (allowlisted for SEO). Either render's cfg is accepted by the POST from
  the app's own user agent. A gated reply is treated as an answer, not an outage. If both
  doors close, Dizipal titles fall through to Dizibal again: `player_resolve` shows no
  `dizipal` rows. The direct-slug probe (`/film/{slug}`) reads through the same fetch.
- **The player-config POST needs the player beacon first (2026-10-23).** The watch page's
  script POSTs `/_pb` with `s=f:{slug}` (film) or `s=b:{slug}` (episode) before asking for the
  config; without it the config POST answers 403/429 `{"success":false}`. Its answer sets the
  `_ct` cookie the config is checked against (`postDizipalPlayerBeacon`). The gated page's
  browser check (`/_bcs` script → `POST /_bc_verify` with a fingerprint and proof of work →
  `_bc_ok` cookie) is **not** needed: the doubled-slash render skips it, and the config POST
  doesn't look for `_bc_ok`.
- **Dizipal's search answers an empty body to any non-ASCII query** (2026-10-16: "Çöl
  Gezegeni" → nothing). It matches by substring on the listed (often Turkish) title, so
  `toDizipalSearchQuery` sends the longest run of words the query already spells in ASCII
  ("Dune: Çöl Gezegeni - Bölüm İki" → "Gezegeni"); scoring ranks against the full title.
- **imagestoo packs its player call (2026-10-26).** `FirePlayer("{hash}", {…})` sits inside a
  Dean Edwards packer (`eval(function(p,a,c,k,e,d)…)`), so `resolveEmbedToM3u8` unpacks the embed
  (`tryUnpackInlinePackerJs`) before looking for the hash; the `getVideo` POST is unchanged. The
  config's `tracks` captions are WebVTT behind a `.jpg` name (`extractFirePlayerCaptionTracks`).
  Read packed, every imagestoo title (*Harry Potter and the Deathly Hallows: Part 1*) had no
  Dizipal stream. Dizipal pages also write JSON-LD `"datePublished":2024` as a bare number now,
  which the direct-slug year check has to read.
- **Stream hosts want a browser's `Sec-Fetch-*` headers (2026-10-26).** formationfeed's CDN
  (`*.superadjacentsoddenly.xyz`) answers 403 to a playlist request without `Sec-Fetch-Site`,
  `-Mode` and `-Dest`, whatever the Referer or agent: *The Invite* resolved, then spun through the
  player's recoveries and a silent re-resolve that returned the same refused stream. The player
  sends `streamRequestHeaders(referer)` (Referer, the app's agent, the Sec-Fetch trio) with every
  playlist and segment, and a Dizipal embed stream is pre-checked with the same headers
  (`isStreamRefused`): a 4xx drops it so the other tiers answer; no answer or a 5xx keeps it.
- Embeds come from several hosts. `formationfeed.net` serves the m3u8 inline;
  `imagestoo.com` (`/player/index.php?do=getVideo`) was **down for everyone** on 2026-09-25
  (522 from Cloudflare, TLS stalls from Azerbaijani ISPs), so the titles on it have no Dizipal
  stream. Each embed host has its own `providerGet` breaker (`Dizipal embed <host>`), so a dead
  one costs two timeouts, not one per title.
- 2026-09-23 → 24 the numbered origin was 502 at DDoS-Guard and the app briefly followed
  `dizipal2200`–`2222.com`, **a different operator's clone** (`/bg/searchcontent`,
  `div[data-rm-k]`, a player host that 403s Azerbaijani ISPs, reached through a
  `streambox-dizipal-resolver` Worker). That code and Worker were removed on 2026-09-25 when
  the real site came back. **Check the old domains' redirect target before trusting a higher
  `dizipalN.com`**: the 22xx band is the clone, and 2200, 2203-2205, 2207 and 2300 are SEO
  squatters serving "güncel adres" landing pages.
- **Dizipal** rotates its numbered domain (`dizipalN.com` → a higher `N`, currently 2168; it jumped
  from 2150 to 2161 on 2026-11-26, and 2141 went
  dark without a redirect, so a device pinned to it reached 2142 only through Supabase). Hops are
  not one per rotation; a stale base costs seconds and past ~21 hops breaks axios.
  `normaliseDizipalBaseUrl` treats the shipped base as a **floor** — bump it when Dizipal
  rotates, and update the Supabase row with the Telegram bot (`/set_dizipal <url>`). The floor
  compares suffixes numerically, so a row pointing into the 22xx clone band would win over
  it: never `/set_dizipal` there.
- `/set_dizipal` saves a failing candidate when the configured URL 301s to it (2026-09-18: the
  bot rejected the very command its own rotation alert suggested). Failure reasons carry the
  page title; the Worker logs only 10% of invocations, so the Telegram reply and KV state are
  the record.
- From 2133 (2026-09-18) to 2134 (2026-09-25, back on Cloudflare) Dizipal sat behind
  **DDoS-Guard**, which answers the monitor's
  Cloudflare IPs 403 ("Error 403") while residential users get 200. The monitor marks those
  checks `blocked` (never "down") and watches rotations through **DNS** instead: Dizipal
  bulk-registers future `dizipalN.com` domains on placeholder nameservers that SERVFAIL until
  the day they go live, so "a newer dizipalN resolves" is the rotation alert
  (`checkDizipalDomain`, hourly cron, 12-suffix lookahead). `/set_dizipal` accepts a walled
  candidate when it resolves in DNS and is not behind the configured domain; `… force`
  overrides. The app picks the new row up without an OTA (remote wins when ahead of the floor).
- Dizipal lists films under **Turkish** titles, and its search rows carry the year, which is
  what disambiguates remakes. A film found only under its Turkish name is reached by the
  retry with TMDB's Turkish title (`getTurkishAlternativeTitle`).
- Dizipal serves intermittent Cloudflare challenges, and so does HDFilm's search since
  2026-11-26: `providerGet` asks again up to twice (`PROVIDER_CHALLENGE_RETRIES`). HDFilm's
  gated pages are different: the challenge there is permanent, so `hdFilmGet` tries natively
  once and reads the page through the session.
- **A provider that is DOWN must not cost the others their budget.** On 2026-09-24 Dizipal's
  origin went 502 behind DDoS-Guard: the domain still resolves, but every path hangs ~6s and
  then answers "502 - Bad Gateway". Four dead calls ate 24s of the resolver's 20s ceiling, so
  Dizibal — which had the film — was never asked and *Star Wars* (1977) reported "Not
  available" although it was watchable. Every provider fetch now goes through `providerGet`
  (Dizibal included, via `dizibalGet`), which counts requests that got **no answer at all**:
  two in a row and that provider is skipped instantly for a minute, doubling per further
  outage up to 15 minutes. Any HTTP reply — 404, 403, 500 — proves the host is alive and
  clears the record, so a provider is never skipped for saying "no". A skip is not a request
  failure, but a pass that **skipped** a provider never asked it, so its miss is not final:
  `resolveWebPlayerUrl` reopens that host and runs its second pass (`providerSkips`; since
  2026-11-26 only for a host's first outage, see `isSettledOutage` above, and since 2026-12-06
  only when the first pass ended within 10s). Before
  that, two dropped HDFilm requests on one phone made every HDFilm-only title (*The Fall*,
  2026-10-24: ten episodes in a row) "Not available" in about a second until the cooldown ended
  or the app was killed — "clearing the cache" fixed it only by restarting the app. Retry on the
  player (`forgetProviderBackoff`) clears the breakers and Kült Filmler's cooldown too.
  A host a provider hands out has its **own** breaker (`Dizipal embed <host>`,
  `Dizibal player`), so a dead embed or player host never gets the provider's site skipped.
- **The tiers run in parallel (2026-09-25).** They used to run one after another — HDFilm,
  Dizipal, then both again with the Turkish title, then Dizibal — so a title only Dizibal had
  paid for every step before it (10-15s on "Watch"). `resolveWebPlayerUrlInner` now starts every
  tier at once (four since Kült Filmler joined), fetches the Turkish title once up front, and `firstNativeByPriority` answers
  with the highest tier's stream (a lower tier waits ≤2.5s for a higher one still running).
  Measured from Baku: 0.9-1.5s for titles on HDFilm/Dizipal.
- **Dizibal's series player host is slow**: `pilavyerplay.top/assets/js/s.php` takes 4-10s
  (the movie host `play2.` 0.2s). It gets `DIZIBAL_PLAYER_TIMEOUT_MS` (10s); at the shared 5s
  it timed out, tripped its breaker and every later title lost Dizibal. A series only Dizibal
  carries therefore still takes ~7s — that is the host, not the app.
- Dizipal's rotation is announced by the **old domains**, which 301 to the live one (on
  2026-11-26: 2149 → 2150 → 2161). "Some higher `dizipalN.com` answers" is not the signal
  (see the clone band above).
- **Dizibal** (dizibal.icu since 2026-12-24; .org before, .com until 2026-09) rebuilt its site
  in Sept 2026 (Laravel); the old `/api/*` JSON routes all 404.
  The resolver now follows the browser: `/ara/oneri?q=` (JSON search; Turkish titles with the
  English one in `alt`, and it matches either; no TMDB ids, so the `year` must fit) → the movie page or
  `{series|anime url}/season/S/episode/E` (anime films are anime entries, episode 1×1) → the
  player box. `embed`: `https://{player host}/assets/js/s.php?s={data-pv}` with the Dizibal
  origin as `Referer` (403 otherwise) → `window.__PLAYER__` → AES-128 HLS `stream` + WebVTT
  `subs`. `direct`: `/video/bolum/{id}` MP4, HEAD-probed first (some ids 502 upstream). A
  Turkish-named listing is confirmed by the page's JSON-LD `alternateName` (≤3 pages). The site
  IP-bans datacenter IPs (monitor: `blocked`); the player host does not.
- **Kült Filmler (tier 4, 2026-10-23)** — kultfilmler.net, a WordPress catalogue of classics and
  arthouse (~5,000 films, a few dozen series) that often has what the other three lack. **Every
  path answers a Cloudflare managed challenge** (`403 cf-mitigated: challenge`, "Just a
  moment…") that only a browser engine passes; it does so on its own in ~5s, with no click.
  The clearance cookie is bound to that browser's exact user agent, and a spoofed agent fails
  the challenge, so it can't be lifted into native requests. The site is therefore read
  through **a hidden WebView** (`WebSessionBridge`, mounted in the app shell, rendering
  nothing until asked): it loads the empty search URL, which is a tiny JSON document once
  cleared, and every request runs as a same-origin `fetch()` in that page, bodies coming back
  over `postMessage` (`kultfilmlerSession`). Nothing the site serves is rendered or executed;
  navigation off the site is refused. **The WebView must be drawn**: the first release made it
  2×2 px at opacity 0, Android never drew it, an undrawn WebView gets no animation frames, and
  every phone hit `challenge_timeout` (desktop Chromium, which renders regardless, passed). It
  is now a 360×640 viewport at opacity 0.01, mounted beneath the navigator. Detail screens
  warm the session once they have been open 1.5s (`scheduleKultfilmlerWarm`; started on mount,
  the challenge's script ran during every detail page's entrance, and for pages merely skimmed
  past), and since 2026-12-26 the app shell warms it 5s after mounting, because a phone needs
  a median 10.5s for the challenge and Watch comes sooner than that. The session closes 3 min after its last
  use; a reopened WebView keeps its clearance cookie and is ready in ~1s. A challenge not passed
  in 30s (20s until 2026-12-26) puts the provider aside for 3 min (no second resolver pass for it; Retry lifts it); one still running when the tier's
  10s budget ends (14s until 2026-12-06) is answered without Kült Filmler, and the session is left to finish for the next ask; a lapsed clearance
  mid-session reloads and retries once. Worker egress is challenged too (checked with
  `wrangler dev --remote`), so a server-side proxy is no way round it. Telemetry:
  `kultfilmler_session` (`outcome: ready|challenge_timeout|blocked|load_error|recycled`, `ms`, `loads`,
  and on a failure the page's last `title`, `visibility` and `challengeFrame`; `load_error` adds
  `error`). Since 2026-11-06 some networks get Cloudflare's block page rather than the
  challenge; the session gives up on it at once instead of waiting out the 20s.
  Chain: `/wp-admin/admin-ajax.php?action=kf_live_search&q=` (JSON `{title: "English –
  Turkish", url, year, type: Film|Dizi}`; matches original titles and Turkish letters) → film
  page, or series page → `div.eps[data-season]` → episode → the watch page's JSON player list
  `[{name, langLabel, html: "<iframe src>"}]` ("Altyazılı" = original audio + Turkish subs,
  preferred over "Türkçe Dublaj"). Players: **ok.ru** `/videoembed/{id}` (`data-options` →
  `flashvars.metadata.hlsManifestUrl`, signed for the requesting IP, plays with any agent,
  subtitles burned in) and **FirePlayer** on vidpapi.xyz (`/video/{hash}`, `getVideo` →
  `securedLink`; `.srt` subtitles from `playerjsSubtitle`; the embed names the IMDb id, which
  must match a film's). A 40-film sample was 22 ok.ru, 17 FirePlayer, 1 vidmoly (unreachable
  from Azerbaijan, skipped). Some episodes are "Bu bölüm çok yakında" placeholders. The first
  play of a session pays for the challenge; a title nobody has can then take ~5s to say "Not
  available" instead of ~2s.
- A stream the resolver found but that will not start is never "Not available": the player
  re-resolves once silently (`failPlayableTitle`), then shows the retryable stream error. The
  stall watchdog is 15s (`minBufferForPlayback: 4` + imagestoo's per-segment hostnames made cold
  starts outrun 8s). A resolve pass in which a request got no answer (timeout, 5xx, 403/429 —
  never 404) is retried; a clean miss still answers after one pass. Not counted: an origin
  that is down behind its edge (502/504/520-530), a 451 from HDFilm, and an HDFilm gate
  answer that the session then resolves.
- **A stream that stops mid-film is recovered, error or not (2026-11-20,
  `src/screens/player/streamHealth.ts`).** Provider CDNs freeze without reporting an error
  (connection open, no bytes): HDFilm's own web player carries a 5s "position has not moved"
  watchdog for it and re-issues links past their lifetime (`s` + `e` in the URL, 4h). The
  native player only recovered on ExoPlayer's `error`, so a freeze was a spinner for ever
  (Past Lives). Now the position is sampled every 2s; 20s without progress while the player is
  loading or says it is playing runs the same recovery as an error: reload the same link at the
  position (budget 3, refilled after 2 trouble-free minutes — it used to be 3 for the whole
  film), and when the budget is spent or the link has expired, resolve the title again and
  resume at the position (`refreshStreamAtPosition`, at most once a minute). A freeze never
  produces an error card by itself, and watch rooms are left alone. Decoded HDFilm links are
  remembered for 10 minutes, not the app session, and `forgetResolvedStream` drops one before
  any re-resolve — the silent retry used to get the failed link straight back in 0.1s.
  `recoverFromHdFilmFailure` returns false when it already ran for the source, so its callers
  fail the title instead of leaving the loader up. Telemetry: `player_stream_recovery`
  (`step: reload|refresh`, `reason`: the player's error or `freeze`, `host`,
  `positionMinutes`), and `player_silent_retry` carries the player's own error as `cause`.
- **Recovery reads the player's error (2026-11-22, `classifyStreamFailure`).** The first three
  days of `player_stream_recovery` showed two patterns reloading could not fix. Dizipal's CDN
  (`*.superadjacentsoddenly.xyz`) answers **410** about half an hour in — the link is dead, yet
  three reloads were spent on it before a fresh one was asked for; a refused link (401/403/404/
  410) now goes straight to `refresh`. HDFilm's CDN (`*.rapidrame.com`) answers **429**
  mid-film; an immediate reload only added to the count that tripped it, so a throttled reload
  is held back 4s, then 8s, then 12s (`reloadDelayMs`). Decoder errors, dropped connections and
  freezes reload at once as before.
- **A provider whose origin is down behind its CDN is an outage, not an answer (2026-11-22).**
  Dizipal's `dizipal2150.com` answered 502 on every path from 2026-11-21 ~12:00 UTC (edge up,
  origin down; no higher numbered domain exists, and `dizipal2152.com` redirects to
  `dizipal1.rest`, a differently built site that is not followed — see the clone note above).
  A 502 comes back in 0.1s, so the silence breaker never opened, and as a 5xx each one counted
  as a transient failure: every title the other providers lacked ran the whole resolve twice
  and took 13-17s to say "Not available". `isOriginDownStatus` (502, 504, 520-530) now counts
  as a breaker strike, and a provider skipped for that reason does not make the miss
  provisional (`providerSkips` is for a phone that could not reach a healthy site), so a miss
  is one pass again. The cooldown still grows 1 → 15 min and its probe finds the site when it
  returns; nothing needs shipping for that. (It returned on 2150 on 2026-11-23 and moved to
  2161 on 11-26, see above.)
- **Discovery rails hide films still in cinemas** (`src/api/releaseWindow.ts`). No provider
  carries a film until it is released online: TMDB `release_dates` type 4/5/6 (digital,
  physical, TV). A film shows once its earliest home release in any country is past, or 90
  days after its earliest cinema release if TMDB has no home date. Applied to Trending
  Movies, the hero, Top New Movies and Movie of the Day; search, detail pages and journeys are
  unfiltered. Verified 2026-10-05: every trending film with a past home date played, every
  cinema-only one was missing. Films older than last year skip the lookup; a failed lookup
  keeps the film.
- **A provider alert that names a symptom the site does not have is a monitor bug until
  proven otherwise.** Re-probe from Worker egress (`npx wrangler dev --remote`) first.
- **A scoring heuristic must never outrank the literal thing the user typed** unless it has
  independent evidence (search person-index noise, rating floors on cross-language matches).

### Infrastructure
- **Bakcell** mobile data cannot reach `*.workers.dev`. Since 2026-09-25 `tmdb.ts` asks
  `tmdb.streamboxapp.stream` (same Worker) **first** and fails over to workers.dev; the two
  hostnames keep separate edge caches, so one primary also doubles the hit rate. Keep both
  attached.
- TMDB proxy edge TTLs: film/collection/person records 24h, everything else 6h (series gain
  episodes), search 5 min. The Cache API is per-colo, so a short TTL misses often in the
  low-traffic Baku colo (miss ≈ 0.8s, hit ≈ 0.05s).
- Detail-screen speed: movie details persist across cold starts (`PersistedLruMap`, 80
  entries); provider config serves the local cache at launch and swaps in Supabase's answer
  when it lands, so a Watch tap never waits on it.
- The Supabase project signs user JWTs with **ES256**. The TURN Worker verifies them against
  the project JWKS; it only mints for `role: authenticated` tokens with a `sub`.
- Worker secrets are required; each Worker fails closed (401/503) without them. CORS allows
  no browser origins unless `ALLOWED_ORIGINS` is set.
- Logs: Cloudflare dashboard → Workers & Pages → worker → Observability, or
  `npx wrangler tail <worker>`. `streambox-turn-credentials` logs 100% of requests (events
  `issued`, `unauthorized`, `misconfigured`); the other Workers sample 10%.
- Cron `external-ratings-hot-refresh` was recreated on 2026-09-17 with the real anon key via
  `ensure_external_ratings_jobs(...)`; it is not in the baseline and must be recreated on any
  rebuilt project.
- Sync queue (`userDataSync.ts`): rejected writes back off (5s → 5min) and are dropped with
  `sync_operation_dead_lettered` telemetry after 8 server rejections; connectivity and
  expired-session failures back off but never count.
- **Every watch-history sync path must sanitise through `watchHistoryRows.ts`.** The table
  range-checks its scalar columns (`runtime_minutes` 1-5000, `episode_count` 1-50000,
  `vote_average` 0-10, `release_year` 1878-2100, `title` 1-500 chars, `genres` ≤25) just as it
  cardinality-checks the cast/director arrays. The direct upsert clamped them but the RPC flush
  path (`sync_streambox_watch_history_entry`) sent them raw, so a 0-minute runtime (or a summed
  series runtime over 5000) failed `user_watch_history_runtime_minutes_check` and dead-lettered —
  170 writes over 2026-11-17..19. Both paths now build scalars through
  `buildWatchHistoryScalarFields` and arrays through `buildWatchHistorySyncArrays`, so they can't
  diverge again. (The reconcile re-queues a dead-lettered entry that is still in the local file,
  so the fix also recovers the lost writes on the next launch.)
- **The library lives in files, not AsyncStorage (2026-11-12).** Android AsyncStorage is one
  SQLite table capped at 6 MB for the whole app, and a single value over the 2 MB CursorWindow
  can't be read back ("Row too big to fit into CursorWindow"). With 20 billed cast per entry a
  watch history crosses 2 MB at ~900 titles (three accounts had 596–924); from then on the
  profile's Watched shelf read empty and every new log threw before it was saved or queued.
  `DURABLE_LIBRARY_STORAGE_KEYS` (watchlists, liked lists, watch history, watched episodes, the
  sync queue, the reconcile base) go through `libraryStorage` → `utils/durableDocumentStore`:
  one file per document under `documentDirectory/user-library/`, written tmp → read back →
  main→bak → tmp→main, read main → tmp → bak. The first read migrates the AsyncStorage row and
  then deletes it. Telemetry: `library_storage` (`legacy_migrated`, `legacy_unreadable`,
  `recovered_from_copy`, `write_failed`). Never read or write those keys with AsyncStorage
  directly (`tests/libraryDurabilityArchitecture.test.ts`).
- **Every launch and foreground (≤ every 10 min) reconciles the library with Supabase**
  (`reconcileUserLibraryWithCloud`). Before, a device that had bootstrapped once never read the
  cloud again, so anything lost locally stayed lost on that phone. The merge is three-way
  (`utils/libraryReconcile`): pending queue ops win; cloud-only items are restored; local-only
  items are uploaded unless the previous reconcile's cloud keys (the base) had them, in which
  case they were deleted elsewhere — but a pass that would remove more than half a collection
  (≥10 items) removes nothing. It runs under `withSyncExclusive` (no flush between download and
  merge), each collection inside its `libraryLocks` lock, and every writer queues its sync op
  inside that same lock. The first-sign-in bootstrap uses the same merge instead of writing
  whole lists computed before its download. Telemetry: `library_reconcile`.
- Logging paths that need TMDB details (Cinematic Journeys long-press, player auto-mark) wait at
  most 6s, then save `buildFallbackWatchEntry` (metadataVersion 1, enriched later by the
  backfill). Journeys saves watch history before its network progress row.

---

## 5. Watch Together

A private **2-person room**: join by 6-character code or deep link
`streambox://room/<code>`, watch a movie in sync, face-cam + voice, text reactions/chat, and
polaroid memories saved to a **Shared Sessions** shelf on both profiles. Entry point is the
movie detail screen (movies only; the episode picker is excluded in rooms). Architecture and
wire protocol: `docs/watch-together.md`.

- **The host does not need to wait for a guest.** Playback is never blocked; the "Waiting for
  your partner" card is non-interactive. When the guest joins, they sync to the host's
  position. Capturing a polaroid requires both people present.
- Native stack (why this is its own runtime): `react-native-webrtc@124`, `expo-camera@17`,
  `@config-plugins/react-native-webrtc@13`. WebRTC is loaded optionally via
  `src/services/webrtcCompat.ts`, so JS still runs where the native module is missing.
- **Media never traverses Supabase.** WebRTC is peer-to-peer with Cloudflare Realtime TURN as
  relay (credentials from `workers/turn-credentials`); Supabase Realtime carries only
  signalling, sync heartbeats, chat and presence.
- The room channel is `private: true` and authorized by two `realtime.messages` RLS policies
  (migration `20260916211341`). Without them joins are rejected.
- Sync is by **content timecode** with the host as clock; each phone resolves its own stream.
  The guest measures clock offset with `sync-ping/pong` (median of 5); hard seeks need >2s
  drift, have a 5s cooldown, and skip while buffering.
- A `webrtc-ready` handshake gates the offer so it cannot race the guest's peer connection.
  Offers use `iceRestart`; failed connections rebuild up to 3 times, then show "Tap to retry".
- **Video is VP8, always (2026-11-12).** react-native-webrtc's default Android factories put
  hardware-only H.264 first, and a misbehaving MediaCodec H.264 path on some chipsets showed a
  black partner tile while audio worked. `preferCodecInSdp` (`src/utils/webrtcMedia.ts`) puts VP8
  first in every SDP created and applied. The partner `RTCView` mounts only once its stream has a
  video track, keyed by it. Telemetry: `watch_room_media_probe` (codec, encoder/decoder, frames)
  and `watch_room_video_stalled` (no frame decoded for 15s; rebuilds once). Details in
  `docs/watch-together.md`.

### Photo capture (non-obvious)
- **Do not view-shot the `RTCView`** — it renders to a SurfaceView that screenshots capture
  black. Stills are taken with `expo-camera` by briefly handing the camera off from WebRTC.
- `PolaroidCard.tsx` is code/SVG, captured at 1080×1451. Valid TMDB image sizes are
  `w185/w300/w342/w500/w780/original`.
- Uploads use a Storage signed upload URL and a native binary upload task (no base64 on the
  JS thread); the responder's 12s deadline is end-to-end.

### Memories
- Local-first: the PNG + an AsyncStorage entry (`streambox/watch-memories-local`) are written
  immediately, then uploaded in the background. The memory id is a client UUID from birth;
  `watchMemorySync.syncPendingMemories()` retries idempotently (23505 = success).
  Participants come from `watch_room_members`, never presence.
- Delete is per-user (`remove_watch_memory`); the row and file are purged only when no
  participant is left.

### Realtime health
- Broadcasts use server acknowledgements; sends and a 20s liveness probe require an open
  socket. Lifecycle generations stop stale work from resurrecting a room after exit.
- Auth refreshes at the 60s boundary, retries a failed refresh after 10s, and reconnects if
  the token is unusable.
- Only the never-connected lobby shows the code; a channel failure shows "Reconnecting…", a
  real departure shows partner-left copy.
- `scripts/watchPartnerBot.ts` no longer exists; private channels need real 2-device testing.

---

## 6. Player autonomy

- `src/utils/playerProgress.ts`: `shouldAutoMarkWatched` (≥95% and ≥60s of real engaged time),
  `shouldShowNextEpisode` (≤45s left or ≥97%), `nextEpisodeCountdownReducer`.
- `src/hooks/useAutoMarkWatched.ts` fires once per session using the manual mark-watched
  builders.
- `src/hooks/useNextEpisode.ts` + `NextEpisodePill.tsx`: "Up next" with an auto-advance
  countdown and a persisted `@streambox/auto-play-next` toggle.
- `EpisodePickerSheet.tsx`: switching episodes does `navigation.replace("Player", …)` so the
  resolver remounts cleanly.

---

## 7. Hard guardrails (do NOT violate)

- **Work lands on `v1.2.0`; `main` only fast-forwards to it.** Never force-push either without
  the owner's explicit approval.
- **Commits and PRs are authored by Eshgin Mammadov only.** No `Co-Authored-By:` or other AI
  attribution trailers. Git history was rewritten on 2026-09-14 to enforce this; commit IDs on
  the EAS dashboard from before that date are pre-rewrite.
- **Production-mutating commands need the owner's explicit approval in the current task**:
  `supabase db push`, `supabase functions deploy`, `wrangler deploy`, `eas update`, and any SQL
  that writes to production. Schema changes are always a new migration file first.
- **Never echo, log, or commit secrets** (Supabase keys, tokens, `.env`).
- Temporary scripts live in `scripts/` and are deleted when done.
- Keep the player **native**: never show a provider's own web player. The resolver returns a
  native stream or `not_found`; a failed HDFilm stream asks Dizipal/Dizibal for a native one
  (`resolveNativeAlternativeToHdFilm`). The only WebViews a viewer sees are trailer pages and the
  app-owned hls.js surface (`dizipal_html5`); the hidden provider sessions (`WebSessionBridge`)
  render nothing and only fetch.
- Match the surrounding code style; don't reformat unrelated code.

---

## 8. Environment notes (Windows)

- PowerShell 5.1 is the primary shell (no `&&`/`||`); Git Bash is also available.
- Multi-line commit messages: write to a temp file and `git commit -F <file>`.
- No Docker, `psql` or Deno on this machine; use `supabase db query --linked` for reads and
  `npx --yes deno@2 check` for Edge Functions.

---

## 9. Verification checklist before calling anything done

- [ ] `npm run typecheck` clean.
- [ ] `npm test` passes (extend the relevant suite; don't weaken tests).
- [ ] `npm run lint` has 0 errors.
- [ ] New behaviour has a test or a manual repro the owner can run.
- [ ] No secrets committed; no production command run without approval; temp scripts removed.
- [ ] Final report lists files changed, test results, and any update group ID / deploy version.
