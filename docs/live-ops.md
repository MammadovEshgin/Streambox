# StreamBox Live Ops

Three post-release levers, none of which need a new APK:

1. **EAS Update** for JavaScript, UI, translation and bundled-asset changes.
2. **Supabase announcements** for one-time feature popups.
3. **Telemetry** in `public.app_telemetry_events` to see what happened on devices.

## OTA updates

The app runs a single runtime, `1.2.0`, and listens on EAS branch `preview`. The publish
command, deploy order and deployed-state record are in `ENGINEERING.md` §3.

Use OTA for JavaScript, UI/UX, translations, non-native logic and bundled assets. Use a new
EAS build (and a `runtimeVersion` bump) for native libraries, Android permissions, icons,
splash or any other native config.

On device, `src/services/appUpdateService.ts` checks on every cold start and then at most every
5 minutes on foreground. A downloaded update shows a "Restart now / Later" card from
`src/components/common/LiveOpsHost.tsx` (never during playback or over an announcement); if the
user picks Later, the update loads on the next cold start.

To see what a device runs, Settings shows `StreamBox <runtime> · update <first 8 of the update
id> · <published>` at the bottom ("built-in version" for the APK's own bundle). The same id is
`metadata->>'updateId'` on that device's `app_session_started` telemetry events.

A list a screen saved under an older update is shown on the next cold start until its
background refresh lands. When a change alters what a list may contain, bump that screen's
cache key (`home-discovery-v*`, `movies-hub-v*`, `series-hub-v*`) so old lists are discarded.

## Announcements

Announcements are checked after the app is already visible, so they do not slow startup.

Behavior:

- only active announcements are eligible
- higher `priority` wins
- `display_version` lets you intentionally show an updated announcement again
- shown once per signed-in user across devices
- shown once per device for guests
- app version and platform targeting are supported
- an install never sees an announcement that started before it first checked for announcements,
  unless it is a still-running time-boxed campaign (`ends_at` in the future); see
  `src/utils/announcementEligibility.ts`

**Operating rule:** publish every announcement with an `ends_at`. An open-ended one stays
eligible forever for every existing install that has not dismissed it. To retire one:

```sql
update public.app_announcements
   set is_active = false, updated_at = timezone('utc', now())
 where slug = '<slug>';
```

The two open-ended June 2026 announcements (Letterboxd import, June polish) were retired by
migration `20260920120100_retire_june_2026_announcements`.

### Tables

- `public.app_announcements`
- `public.user_announcement_views`

`image_url` can be either a full URL or a Cloudflare-relative path. Relative paths are resolved with `EXPO_PUBLIC_STREAMBOX_ASSET_BASE_URL`, for example `announcements/search-refresh.webp` becomes `https://assets.streamboxapp.stream/announcements/search-refresh.webp`.

### Example insert

```sql
insert into public.app_announcements (
  slug,
  priority,
  is_active,
  display_version,
  title_en,
  title_tr,
  body_en,
  body_tr,
  eyebrow_en,
  eyebrow_tr,
  cta_label_en,
  cta_label_tr,
  cta_url,
  image_url,
  accent_hex,
  starts_at,
  ends_at,
  min_app_version,
  max_app_version,
  platforms,
  requires_auth
) values (
  'search-refresh-week-1',
  100,
  true,
  1,
  'Search just got smarter',
  'Arama artık daha akıllı',
  'We improved filtering and result ranking. Open Search to try the new flow.',
  'Filtreleme ve sonuç sıralamasını geliştirdik. Yeni akışı denemek için Arama bölümünü aç.',
  'New this week',
  'Bu hafta yeni',
  'See what changed',
  'Neler değişti',
  'https://streamboxapp.stream/updates/search',
  null,
  '#22C55E',
  timezone('utc', now()),
  null,
  '1.0.0',
  null,
  array['android'],
  false
);
```

### Re-showing an announcement

If you want users to see a revised version of an older popup, keep the same slug and increment `display_version`.

## Telemetry queries

Run with `npx supabase db query --linked "<sql>"` or in the dashboard SQL editor (read-only).

Recent crashes:

```sql
select occurred_at, event_name, severity, metadata
from public.app_telemetry_events
where event_category = 'crash'
order by occurred_at desc
limit 50;
```

Which provider served each play. `provider` is `hdfilm`, `dizipal`, `dizibal` or
`kultfilmler`, and empty when nothing was found (`source = 'not_found'`). A provider whose
count drops to zero, or a jump in the empty row, is the outage signal; the per-viewer queries
further down say why:

```sql
select occurred_at::date as day, coalesce(metadata->>'provider', 'not found') as provider,
       count(*), count(distinct user_id) as viewers
from public.app_telemetry_events
where event_name = 'player_resolve' and occurred_at > now() - interval '14 days'
group by 1, 2
order by 1 desc, 3 desc;
```

Streams that stopped mid-film and were recovered (since 2026-11-20). `step` is `reload` (same
link, same position) or `refresh` (a fresh link resolved, resumed at the position); `reason`
is the player's error, or `freeze` when it stalled without one. Many rows for one `host` mean
that CDN is misbehaving; `refresh` rows mean reloading was not enough (or, since 2026-11-22,
that the CDN refused the link outright — a `Response code: 410/403` reason — and reloading was
skipped). At most 8 per player:

```sql
select occurred_at::date as day, metadata->>'host' as host, metadata->>'step' as step,
       left(metadata->>'reason', 80) as reason, count(*),
       round(avg((metadata->>'positionMinutes')::numeric)) as avg_minute
from public.app_telemetry_events
where event_name = 'player_stream_recovery' and occurred_at > now() - interval '7 days'
group by 1, 2, 3, 4
order by 1 desc, 5 desc;
```

Found streams that would not start and were re-resolved silently (`reason`: `native_stall`,
`dizipal_fallback_empty`, `hdfilm_no_alternative`, or the player error; `cause`, when present,
is the player's own error behind that reason; `source` is what the retry got — `not_found`
means the viewer saw the stream error):

```sql
select date_trunc('day', occurred_at) as day, metadata->>'reason' as reason,
       metadata->>'source' as retry_source, count(*)
from public.app_telemetry_events
where event_name = 'player_silent_retry'
group by 1, 2, 3
order by 1 desc, 4 desc;
```

TMDB / proxy failures:

```sql
select date_trunc('hour', occurred_at) as hour, event_name, metadata->>'status' as status, count(*)
from public.app_telemetry_events
where event_category = 'tmdb'
group by 1, 2, 3
order by 1 desc;
```

Sync writes the server kept rejecting and dropped after 8 attempts:

```sql
select occurred_at, metadata
from public.app_telemetry_events
where event_name = 'sync_operation_dead_lettered'
order by occurred_at desc
limit 50;
```

Remote images (posters, backdrops) that failed to load, with the host and the platform's
error. `CachedRemoteImage` retries a failed load three times, alternating between the
`tmdb.streamboxapp.stream` image proxy and `image.tmdb.org` (the first switch is immediate,
then 5s and 12s); `final` marks the last attempt. At most 12 reports per app session:

```sql
select occurred_at::date as day, metadata->>'host' as host, metadata->>'final' as final,
       metadata->>'error' as error, count(*)
from public.app_telemetry_events
where event_name = 'image_load_failed' and occurred_at > now() - interval '7 days'
group by 1, 2, 3, 4
order by 1 desc, 5 desc;
```

Kült Filmler sessions: whether devices' hidden WebView gets past the site's Cloudflare
challenge (`ready`, with how long it took) or not: `challenge_timeout` after 30s (20s until 2026-12-26), `blocked` at once
when Cloudflare's block page ("Attention Required!") comes up instead of a challenge, or
`load_error` at once when the WebView can't load the page (with the WebView's `error`). Each
sets the provider aside for 3 minutes, or until the viewer presses Retry; since 2026-11-29 each
`challenge_timeout` or `blocked` in a row doubles that, up to 30 minutes, until a session opens. A timeout carries what the page last reported: `loads: 0`
means the WebView never loaded anything, `visibility: hidden` that it isn't being drawn, and a
`challengeFrame` that stayed means the challenge wants interaction. Since 2026-11-23 a `ready`
row also carries the page's `title` and the WebView's `engine` version, and `recycled` means
the WebView stopped answering and was replaced (`cause`: `no_ack`, `process_gone`). Plays it
served show as `provider = 'kultfilmler'` in `player_resolve`:

```sql
select occurred_at::date as day, metadata->>'outcome' as outcome, count(*),
       round(avg((metadata->>'ms')::numeric)) as avg_ms,
       max(metadata->>'loads') as loads, max(metadata->>'title') as last_title,
       max(metadata->>'visibility') as visibility, bool_or((metadata->>'challengeFrame')::boolean) as frame
from public.app_telemetry_events
where event_name = 'kultfilmler_session' and occurred_at > now() - interval '7 days'
group by 1, 2
order by 1 desc, 2;
```

HDFilm. Every HDFilm page except the search refuses non-browser clients, so the app reads
them through the same kind of hidden WebView (`hdfilm_session`, 12s challenge budget, warmed
from film and series detail pages). The events, and how to read them:

- `hdfilm_session` `ready` carries `loads`, `title` and `engine`. Two loads is Cloudflare's
  challenge followed by HDFilm's own 404 page ("404 Hata … Hdfilmcehennemi"): a working
  session. One load in under half a second is a session reopened with its clearance still
  valid.
- `hdfilm_session` `moved` (since 2026-12-24) means the session's page was redirected to a
  new address of the site and the session reopened there (`to`). Before that, a `ready` row
  with an empty `title` and one load was the WebView sitting on a blank page after such a
  redirect, not a working session.
- `hdfilm_session` `blocked` with the title "451 - Yasal Nedenlerle Erisime Kapali" is
  HDFilm's legal block: it refuses that viewer's network on every request, the search
  included. Before 2026-11-26 the same page was logged as a one-load `ready`. Nothing in the
  app can pass it. `hdfilm_legal_block` is sent once per app session with the page's `text`,
  `more` and `links`.
- `player_resolve` carries `tiers`: each provider's outcome and milliseconds in the last
  pass, for example `hd:no_stream/2100 dp:miss/4 db:hit/900 kf:pending`. `hit`, `miss` and
  `pending` (still running when the answer was given) apply to every tier. HDFilm also names
  the step it stopped at: `legal` (the 451 block; not asked further for 30 minutes),
  `no_match` (search), `no_episode`, `no_page` (the page could not be read), `no_player`
  (the page has no video: HDFilm removed it or has not added one) and `no_stream` (the player
  page or the decoder). `passes` is 2 when the resolve ran a second time (a request got no answer, or the breaker
  skipped a host, in a first pass that ended within 10s).
- `player_resolve` `hdReads` lists the HDFilm reads that did not simply succeed, as
  `step:via:outcome`. `step` is `search`, `page`, `video` (a source button's `/video/{id}/`, since 2026-12-14),
  `gate` (the `/__hdc/` redirect to the player), `rplayer` or `embed`; `via` is `native` or
  `web` (the session); the outcome is an HTTP status, `cf` (Cloudflare's challenge), `app` or
  `403app` (HDFilm's app-block page), `timeout`, `unavailable` (the session is resting after
  a failed challenge), `skipped` (the breaker), `ok-xrw`, or, since 2026-12-24, a step that
  answered with nothing to use: `page:web:trailer` (only a trailer: not released on HDFilm
  yet), `page:web:nobutton` (no source button and no trailer), `video:web:noplayer`,
  `video:web:offsite` (the source leads off the site) and `gate:web:nostream` (the player
  page decoded to nothing). `page:native:cf` and
  `embed:native:404` appear on healthy plays: the first native try is always challenged, and
  the `.mobi` embed always refuses the app.

Reading them together: many `hd:hit` rows mean HDFilm is healthy for the viewers it accepts.
`hd:no_stream` across viewers who used to get `hd:hit` means the decoder or the player page
changed (`decoder-recovery.md`). `hd:legal` is the block and not a fault of the app.

```sql
-- Each play, per viewer.
select left(user_id::text, 8) as viewer, metadata->>'source' as source,
       metadata->>'tiers' as tiers, metadata->>'hdReads' as hd_reads,
       (metadata->>'durationMs')::int as ms, occurred_at
from public.app_telemetry_events
where event_name = 'player_resolve' and occurred_at > now() - interval '2 days'
order by occurred_at desc;

-- What each viewer's HDFilm session came to.
select left(user_id::text, 8) as viewer, metadata->>'outcome' as outcome,
       metadata->>'loads' as loads, metadata->>'title' as title,
       metadata->>'engine' as engine, count(*)
from public.app_telemetry_events
where event_name = 'hdfilm_session' and occurred_at > now() - interval '2 days'
group by 1, 2, 3, 4, 5
order by 1, 6 desc;

-- Viewers HDFilm refuses, and what its block page says.
select left(user_id::text, 8) as viewer, max(occurred_at) as last_seen, count(*),
       max(metadata->>'text') as text, max(metadata->>'links') as links
from public.app_telemetry_events
where event_name = 'hdfilm_legal_block'
group by 1
order by 2 desc;
```

Telemetry and audit logs are pruned after 90 days by the `streambox-event-log-cleanup` cron.
