# Changelog

Notable user-facing changes to StreamBox, newest first. The app updates over the air on
runtime **1.2.0**; update IDs and technical detail for each release are in
[`ENGINEERING.md`](ENGINEERING.md).

## 2027-01-02

- New source added: FilmizleTV. It is tried third, after HDFilm and Dizipal and before
  Dizibal, and often carries films and series with both English and Turkish audio. Streams
  play in the app's own native player as usual — the site's own player is never shown.
- Fixed the first version of FilmizleTV, released earlier the same day: its videos never
  started, and it kept other sources from playing titles they had. Titles it lists with
  different punctuation ("Deathly Hallows - Part 1") are now found. All eight Harry Potter
  films are available from it with English and Turkish audio.
- Fixed FilmizleTV films that opened but never started, such as Dune: Part Two and Inception:
  their playlists carry an impossible bitrate that Android's player rejects.
- Subtitles that lost part of a line: the likely cause is fixed. The subtitle text sat in a
  box sized to its own widest line; on some screens Android draws that line a little wider
  than it measured it, the last word wraps, and the bottom line falls outside the box. The
  text now has the full width of the screen to sit in. The subtitle files themselves were
  checked and read whole. Not yet confirmed on a tablet.
- Two lines spoken at the same moment (or a sign over a line of dialogue) now both show; only
  the first used to. A line made only of digits ("1984") no longer ends its subtitle early, and
  leftover codes such as `{\an8}` are no longer shown.
- Dizipal is not playing, and this update does not bring it back. Since 2026-12-28 its player
  asks for a ticket that its own web page earns by solving a puzzle first, and it refuses the
  app without one. This is why titles that had English audio through Dizipal (the Harry Potter
  films among them) now play from a source with Turkish audio only, or not at all.
- While Dizipal refuses the app, the app stops asking it after the first refusal, so a video
  another source has ready is no longer held back waiting for Dizipal's "no".
- Dizipal moved to dizipal2171, which the app now starts from.

## 2026-12-26

- Dizibal plays again. On 2026-12-24 Dizibal moved to a new address (dizibal.icu) and its old
  one stopped answering, so nothing played from Dizibal for two days. The app now uses the new
  address, and reads the site's changed search results.
- Films only Kült Filmler has (for example "Sentimental Value") no longer say "Not available"
  on the first try. The site's security check takes a phone 10 seconds or more, and the app
  started it only when a title was opened. It now starts when the app opens, and gets 30
  seconds instead of 20 before the app gives up on it.
- Shorter waits for "Not available" while a source is down. The app re-checks a source that is
  down with one quick request instead of running the whole search twice.
- Dizipal moved to dizipal2169, which the app now starts from.

## 2026-12-24

- HDFilm moved to a new address (hdfilmcehennemi.is) around 2026-12-18. The app kept starting
  from the old one, which made HDFilm slow to start and sometimes miss. It now follows the
  move by itself and starts from the new address.
- Titles only Dizipal has play again. Dizipal now answers the app slowly (5 seconds or more);
  the app used to give up after 6 seconds, ask again, and end in "Not available" after 12. It
  now waits once, up to 9 seconds.
- Faster starts from Dizibal. A ready Dizibal video is no longer held back 2.5 seconds for
  Dizipal while Dizipal is answering too slowly to make use of that wait.
- Dizipal moved to dizipal2168, which the app now starts from.

## 2026-12-14

- HDFilm plays again. On 2026-12-07 HDFilm changed how its pages hand out the video player,
  and the app found no player on any film or episode, so nothing played from HDFilm for a
  week, even on networks HDFilm accepts. The app now follows the new steps. (Networks HDFilm
  blocks for legal reasons are still blocked; that is HDFilm's own block.)
- Dizipal moved to dizipal2165, which the app now starts from.

## 2026-12-06

- Dizipal is playing again (its player came back on 2026-11-29) and has moved to dizipal2164,
  which the app now starts from.
- Shorter waits for "Not available". When a source did not answer, the app used to run the
  whole search a second time, which took up to 20 seconds and almost never found anything. It
  now does that only when the first search was quick, and waits 10 seconds for Kült Filmler
  instead of 14. The slowest answers drop from 18-20 seconds to 10-12.

## 2026-11-29

- Faster starts while Dizipal's player is broken. Dizipal moved again (dizipal2162) and its
  player now refuses every request, on Dizipal's own site too. The app was still asking it on
  every play, which added about 2.5 seconds to videos that another source already had. It now
  notices the refusal, skips Dizipal, and checks back by itself every few minutes.
- "Not available" no longer takes 20 seconds when one source is slow. Dizipal's lookup and the
  Turkish-title lookup it waits for now have their own time limits.
- A phone that cannot open Kült Filmler stops retrying it every three minutes: each failure
  in a row doubles the pause, up to half an hour.

## 2026-11-26

- Found why HDFilm stopped playing for most people: HDFilm itself refuses some networks with a
  "closed for legal reasons" page (error 451). The app cannot get past that, so on those
  networks it now skips HDFilm straight away instead of spending up to 20 seconds asking, and
  plays from the other sources when they have the title.
- Dizipal is back at a new address (dizipal2161), which the app now uses. Its video player is
  currently broken on Dizipal's own site, so its titles will not play until they repair it; the
  app notices, skips it, and checks back by itself.
- Shorter waits for "Not available" when a source cannot be reached from your network.

## 2026-11-23

- More reliable HDFilm. Since HDFilm closed its pages to apps (2026-11-19) it was playing for
  only two or three viewers a day; everyone else saw "Not available" for films only HDFilm has.
  The hidden browser that reads HDFilm now recovers when it stops answering, no longer mistakes
  Cloudflare's check page for the site when the phone is not set to English, and retries a page
  HDFilm refuses to apps. This is a first step: the app now also records which step fails on
  each phone, so the remaining cases can be fixed from real data.
- Faster starts and shorter waits. HDFilm's two video sources are asked at the same time, pages
  go straight to the hidden browser instead of being refused first, and a page that hangs is
  given up on after 9 seconds instead of 20.

## 2026-11-22

- Faster "Not available" while Dizipal is down. Dizipal's site has been unreachable since
  2026-11-21, and the app kept asking it twice for every title, taking around 15 seconds to
  answer. It now recognises the outage, skips Dizipal, and checks back by itself for its return.
- Improved: when a video stops mid-film because its link has expired, the player now gets a
  fresh link straight away instead of retrying the dead one three times first. When the video
  server asks the app to slow down, the player waits a few seconds before reloading.

## 2026-11-20 (2)

- Fixed: a film could stop on the loading spinner partway through and stay there (*Past Lives*).
  The video source had gone quiet without reporting an error, and the player only reacted to
  errors. It now notices when playback has stopped moving, reloads at the same position, and if
  that doesn't help gets a fresh link and carries on from where you were.
- Fixed: after a stream failed, the automatic retry and the Retry button could be handed the same
  failed link again. They now always ask for a new one.

## 2026-11-20

- Fixed: films that only HDFilm has (*Verity*, *The Dog Stars*) showed "Not available", and
  HDFilm had stopped serving films and episodes altogether. HDFilm now checks every page for a
  real browser and changed how its player hides the video address; the app handles both, so
  HDFilm plays again, with its better quality and audio choices.
- Fixed: *The Beast* (2026) played a different film. Its Turkish title, "Canavar", was matched to
  another title that merely starts with the same letters; titles now have to match whole words.

## 2026-11-19

- Fixed: some watched titles failed to save to your account and could reappear as unwatched on
  another device. Their stored running time was out of the range the server accepts, so the
  save was rejected; the app now keeps every entry's values in range before it syncs.

## 2026-11-15

- Fixed: some episodes (e.g. *The Mandalorian*) played with a dark, dimmed picture. They are
  filmed in HDR, and the player wasn't adapting HDR video to the phone screen; it now does.
- Fixed: films and episodes stopped playing from HDFilm (the best source) after HDFilm began
  blocking the app from its video player. The app now reaches the player the way a browser does,
  so HDFilm works again; until the update reaches you, those titles keep playing from other
  sources.

## 2026-11-12 (2)

- Fixed: watched films, the watchlist and liked titles could vanish from the profile and had to
  be logged again — worst for long histories, where a watched film often didn't save at all.
  Your library is now stored in a way that has no size limit, and every launch checks it against
  your account, so anything missing on the phone comes back by itself.
- Fixed: long-pressing a film in a Cinematic Journey, or finishing it in the player, now always
  logs it as watched, even when the connection drops at that moment.
- Fixed: in Watch Together, some phones showed the partner's camera as a black square while
  your own camera worked. Video now uses a format every phone can play.

## 2026-11-12

- Fixed: TV episodes from HDFilm (*The Institute*, among others) played from a lower-quality source
  or showed "Not available" since 2026-11-11, while films played normally. HDFilm put a security
  check on its series pages that only a browser passes; the app now passes it the way a browser
  does when it comes up.

## 2026-11-07

- Faster "Not available": on networks that Kült Filmler turns away, the app no longer waits
  20 seconds on it before giving up.

## 2026-11-01

- Fixed: when an HDFilm stream wouldn't start on a phone, the app looked for the same title on
  the other sources but missed the ones Dizipal lists only under their Turkish name (*Harry
  Potter and the Deathly Hallows: Part 1*), and showed "Not available". It now plays those
  from Dizipal.
- Faster: Dizipal answers without two redirects when the app can't fetch the current address.

## 2026-10-28 (2)

- Fixed: HDFilm titles (e.g. *The Cycle*) could show "Not available" when HDFilm's video server
  turned a network away for asking too often, which mobile networks can trigger as many people
  share one address. The app now plays HDFilm's second source in that case.
- Improved: more films are found on HDFilm when its listing spells the title differently from
  ours (*Léon: The Professional*, *Harry Potter and the Philosopher's Stone*, *Guardians of the
  Galaxy Vol. 3*), so they play from the best source instead of a lower-quality one.

## 2026-10-28

- Fixed: *John Wick: Chapter 3 - Parabellum* showed "Not available". Titles with a dash of their
  own were cut in half when matched against the providers' listings. It plays again, from HDFilm.
- Fixed: titles with "&" in them (*The Hunger Games: The Ballad of Songbirds & Snakes*) weren't
  found on HDFilm and played from a lower-quality source. They now play from HDFilm.

## 2026-10-26

- Fixed: *Harry Potter and the Deathly Hallows: Part 1* (and other titles on one of Dizipal's
  players) showed "Not available". They play again, with English and Turkish subtitles.
- Fixed: *The Invite* (2026) and other new Dizipal titles spun on the loader and never started.
- Fixed: after a couple of dropped requests on a weak connection, titles only one source has
  (e.g. *The Fall*) showed "Not available" until the app was restarted or its cache cleared.
  The app now asks that source again, and "Try again" always asks every source afresh.
- Faster: detail pages no longer start Kült Filmler's security check the moment they open,
  which competed with the page itself.
- Fixed: a rare crash while a list of films was refreshing.

## 2026-10-23 (2)

- Fixed: Kült Filmler titles (e.g. *Vivre Sa Vie*) showed "Not available" on phones. The app
  never got past the site's security check. It does now, and starts the check as soon as you
  open a film or series, so it is usually done by the time you tap Watch.

## 2026-10-23

- Added: a fourth source, Kült Filmler, a library of classic and arthouse films the other
  providers often lack (*The Exterminating Angel*, *The Goodbye Girl*, *Deep Crimson* and
  thousands more). It is asked last, so titles the others carry still play from them. The first
  title played from it after opening the app takes a few extra seconds.
- Fixed: HDFilm, the main source, stopped playing anything on 22 October after it changed how
  it hides its streams. Titles fell back to other providers, often Turkish-only, or showed "Not
  available". HDFilm plays again.
- Fixed: Dizipal stopped playing on 23 October after it added a new check to its player, and it
  moved to a new address (dizipal2142.com). It plays again.

## 2026-10-18

- Fixed: posters in search (and across the app) took up to ten seconds to appear. The image
  servers your network was being sent to stopped accepting connections, so each poster
  waited for a timeout before loading. Posters now come through StreamBox's own server
  and appear right away; TMDB's servers are kept as a fallback.

## 2026-10-16 (2)

- Fixed: films Dizipal lists only under their Turkish title (e.g. *Dune: Part Two*, listed as
  "Dune: Çöl Gezegeni Bölüm İki") were not found, because Dizipal's search fails on Turkish
  letters. They play again.

## 2026-10-16

- Fixed: nothing played from Dizipal since 13 October, after it put a verification page in
  front of every film and episode. Titles only Dizipal carries (e.g. *Attack on Titan*) showed
  "Not available", and *Succession* fell back to Turkish-only audio. Dizipal plays again, from
  its new address (dizipal2140.com).
- Fixed: a poster that failed to load on a weak connection stayed blank until the screen was
  reopened or the network changed. It is now retried automatically a few seconds later.

## 2026-10-08

- Fixed: Dizipal moved twice in three days (now dizipal2137.com). Its new address is built in,
  so titles start without detouring through the old ones.

## 2026-09-27

- Fixed: Dizipal stopped playing anything, so titles it carries fell back to Dizibal — and
  *Succession*, among many series, played only in Turkish. Dizipal now encrypts the address
  of its player; StreamBox decrypts it on the phone, and Dizipal's streams (Turkish **and**
  original English audio, switchable in the audio picker) play again.

## 2026-10-05 (2)

- Fixed: after the previous update, the home screen and the Movies tab could still show films
  that are only in cinemas, from lists saved before the update. Those saved lists are now
  discarded.
- Added: the bottom of Settings shows which app update you are running and when it was
  published.

## 2026-10-05

- Changed: Trending Movies, the hero slider, Top New Movies and Movie of the Day no longer
  show films that are still only in cinemas, since they can't be played yet. A film appears
  once it is released online (on a streaming service, or for digital purchase), or three
  months after its cinema release. Films that premiere on Netflix, Apple TV and similar
  services appear right away.
- Fixed: Dizipal's new address (dizipal2135.com) is now built in, so a fresh install reaches
  it directly.

## 2026-09-25

- Fixed: Dizipal showed nothing. It moved back to its own site (dizipal2134.com), and
  StreamBox follows it there again. Its series and films play natively, with no StreamBox
  server in between.
- Faster "Watch": all three providers are now asked at the same time instead of one after
  another. Most titles start resolving in about a second; before, a title only the last
  provider had could take 10–15 seconds.
- Fixed: series that only Dizibal carries could show "Not available" because its series
  player answers slowly. StreamBox now waits for it, and one slow answer no longer rules
  Dizibal out for the titles after it.
- Faster detail pages: they no longer wait for an IMDb service that has shut down. Films you
  have opened before load instantly after a restart. TMDB requests go to the host that every
  carrier can reach first.

## 2026-09-24 (2)

- Fixed: Dizipal, the provider with the best Turkish dubs and subtitles, played nothing at
  all. It rebuilt its site and moved playback behind a player host that refuses requests from
  Azerbaijani networks; StreamBox now follows the new site and asks for the stream through a
  StreamBox server that the host does answer. Video still comes straight from the source, so
  nothing gets slower.

## 2026-09-24

- Fixed: while one provider was down, titles the other providers *do* carry reported "Not
  available" — the first Star Wars film among them. A provider that stops answering is now
  set aside after two dead requests instead of spending the whole search on it.
- Added to Cinematic Journeys: the Harry Potter series, The Mandalorian and Grogu, The
  Fantastic 4: First Steps, Marvel Zombies, Wonder Man, Eyes of Wakanda, Your Friendly
  Neighborhood Spider-Man, The Hunger Games: The Ballad of Songbirds & Snakes and Sunrise on
  the Reaping, The War of the Rohirrim and The Hunt for Gollum, Transformers One, Supergirl,
  Clayface, The Batman: Part II, Insidious: Out of the Further and Fast Forever.
- Fixed: 55 journey titles were missing their punctuation ("Mission Impossible - Fallout",
  "Fast  Furious 6"), Jurassic World Dominion and Spider-Man: Brand New Day had no poster and
  could not be opened at all, and Ahsoka, What If…?, Daredevil: Born Again, Legion, The Gifted
  and The Rings of Power were stuck on their first season's episode count.

## 2026-09-22

- Fixed: nothing played from Dizibal after the site was rebuilt. Its movies, series and anime
  (including anime films) play again, with their Turkish and English subtitles.
- Fixed: Criminal Minds' CC menu showed a garbled ",name=" entry that did nothing; the Turkish
  subtitle now appears and works.
- Fixed: a title could load, then show "Not available", and play on the second try. A stream
  that is slow to start now gets more time and is retried automatically; "Not available" is
  kept for titles no provider has.

## 2026-09-20 (2)

- Fixed: Stats "most watched actors" lost ensemble leads again (e.g. Cate Blanchett and the
  Lord of the Rings films) on any device that restored its history from the cloud — only five
  cast members per title survived the sync, instead of the 20 the app keeps.
- Improved: "Not available" now appears in about a second instead of three, because the app no
  longer re-checks every provider when they have all already answered.
- Fixed: player error and "Not available" messages appear in Turkish when the app is Turkish.

## 2026-09-20

- Fixed: most titles failed to play natively after both main providers changed their sites;
  episodes like "Mezarlık" showed "Not available" on the first tap and played on the second.
- Fixed: some titles (e.g. "Neagley") opened a provider's own web player. Playback now always
  uses the app's player; if a stream won't start, another provider is tried.
- Fixed: "Retry" on a playback error did nothing, and the error could stay hidden behind the
  loading screen. "Not available" now has a Try again.
- Fixed: new installs were greeted by old announcements (the June Letterboxd import notice).
- Fixed: new accounts started on the orange theme instead of green.

## 2026-09-18

- Fixed: slow Dizipal playback after the provider moved to a new domain.

## 2026-09-17

- Fixed: likes, watchlist and watch-history changes could silently fail to sync to your
  account; failed syncs now retry instead of being lost, even after time offline.
- Fixed: Watch Together calls on mobile data couldn't use the relay server, so some calls
  never connected video.
- Fixed: IMDb, Rotten Tomatoes and Metacritic ratings weren't loading on detail pages.
- Security: the fallback web player only trusts known provider sites, and feedback sending
  is rate-limited.

## 2026-09-15

- Fixed: Resident Evil (2026) played the 2002 film.
- Fixed: Stats still missed some actors' films (e.g. Cate Blanchett in The Lord of the Rings);
  the app also no longer slows down while that data refreshes.
- Fixed: Turkish posters and titles appearing in Watchlist and Liked under an English UI.
- Fixed: playback pausing for a couple of seconds on slow streams.
- Fixed: nothing loading on Bakcell mobile data.
- Improved: the launch logo no longer appears to freeze.

## 2026-09-14

- Fixed: slow Dizipal playback after the provider moved to a new domain.

## 2026-09-11

- Fixed: searching a film's full name (e.g. "harry potter") returned an actor's filmography.
- Fixed: search hid results that only matched a translated title.
- Fixed: titles with apostrophes (Rosemary's Baby, Ocean's Eleven) showed Not Available.
- Fixed: English films under a Turkish UI could fail to play.
- Changed: marking a title watched removes it from your watchlist.
- Fixed: Back from a See All grid jumped to Discover.
- Fixed: Stats' top actors missed films where the actor was billed lower down.
- Fixed: profile counts climbing in batches, and "Recently added" sorting oldest first.
- Fixed: content staying in the previous language right after switching language.
- Fixed: the Watch Together room-code field hidden behind the keyboard.

## 2026-09-10

- Fixed: Dizipal titles failing intermittently when the provider served security challenges,
  and slow requests after another domain change.

## 2026-09-08

- Fixed: HDFilm stopped playing entirely after a provider change; titles load in about a
  second again, usually with dual audio.
- Fixed: seeking or opening subtitles early could show "Not Available" or a black screen with
  audio.
- Fixed: correctly typed titles (including Turkish characters like "Mezarlık") missing from
  search.
- Fixed: Watch Together sometimes showed only one person's camera.

## 2026-09-02

- Fixed: Dizipal titles appeared in search but wouldn't play.
- Fixed: every play was slowed by an outdated Dizipal address.
- Fixed: HDFilm series fell back to Turkish-dub-only streams.

## 2026-08-10

- Fixed: films with non-Latin original titles (Harakiri, Oldboy, Parasite) showed Not Available.
- Fixed: a one-year date difference between sources rejected the right film.
- Fixed: audio tracks all labelled "Unknown", and the original soundtrack not being preferred.
- Changed: subtitles start off until you choose one.
- Fixed: Movie / Series of the Day stopped changing daily.

## 2026-08-02

- Added: audio track picker that defaults to the original soundtrack and remembers your choice.
- Fixed: HDFilm titles falling back to slower, dub-only providers.
- Fixed: Dizipal streams failing to start.
- Changed: playback always uses the app's own player instead of provider web players.
- Fixed: watched seasons not syncing and missing from your profile.

## July 2026

- Added: **Watch Together** — private two-person rooms with synced playback, face-cam and
  voice, chat, reactions and shared polaroid memories on both profiles (runtime 1.2.0).
- Added: auto-mark as watched, next-episode countdown and an in-player episode picker.
- Added: Azerbaijani Classics collection.
- Fixed: Dizibal streams stopped resolving; anime series now play.
- Improved: Watch Together reconnection, chat delivery and photo capture reliability.
- Improved: smoother launch splash with no black flash.

## Earlier

- 1.0.x: multi-provider stream resolution, native player, account sync with Supabase, taste
  profiles, franchise timelines, Movie / Series of the Day, silent over-the-air updates.
