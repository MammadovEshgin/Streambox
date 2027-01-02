/**
 * WebPlayerService
 *
 * Multi-provider resolver for StreamBox playback.
 *
 * Strategy:
 *  1. Try HDFilmCehennemi first because the app already has a tuned player flow.
 *  2. If HDFilm is missing or the page has no real playable video, fall back to Dizipal.
 *  3. For Dizipal, use their structured search API and validate the real player config
 *     before returning a URL so we avoid dead shells whenever possible.
 */

import axios from "axios";
import {
  getAllProviderConfigs,
  getProviderConfig,
  isProviderConfigReady,
  recordObservedBaseUrl,
  refreshProviderConfigs,
  type ProviderConfigMap,
} from "./providerConfigService";
import { aesCbcDecrypt } from "./aesCbc";
import { decryptOpenSslAes } from "./opensslAes";
import { trackEvent } from "./telemetryService";
import {
  hdfilmSession,
  isHdfilmAppBlockBody,
  isHdfilmAppBlockResponse,
  isHdfilmGateUp,
  isHdfilmLegallyBlocked,
  isHdfilmSessionPath,
  liftHdfilmLegalBlock,
  noteHdfilmLegalBlock,
  noteHdfilmChallenge,
  noteHdfilmNativePass,
} from "./hdfilmSession";
import {
  fetchKultfilmlerText,
  liftKultfilmlerCooldown,
  setKultfilmlerOrigin,
  type KultfilmlerFetchResult,
} from "./kultfilmlerSession";
import { caesarShift, decodeBase64Binary, reverseString, runRapidrameDecoder } from "./rapidrameScript";
import { decodeHtmlEntities } from "../utils/htmlEntities";
import { foldNonDecomposingLetters } from "../utils/textFolding";

// Pulls the post-redirect origin out of an axios response so the caller can
// teach providerConfigService where the provider actually lives now. Axios
// in React Native exposes the final XHR URL on `response.request.responseURL`
// (the W3C XMLHttpRequest field). On the rare RN runtime where that is
// undefined we fall through silently — the request still worked, the
// observation just doesn't update config.
function getResponseFinalOrigin(response: any): string | null {
  const finalUrl: string | undefined =
    response?.request?.responseURL ??
    response?.request?._response?.url ??
    response?.request?.url ??
    response?.config?.url;
  if (!finalUrl) return null;
  try {
    return new URL(finalUrl).origin;
  } catch {
    return null;
  }
}
import { getTurkishAlternativeTitle } from "../api/tmdb";

// Maximum time we'll spend resolving before giving up and showing "Not Available".
// 15s — the happy paths (HDFilm native, Dizipal native, Dizibal scraper) all
// return in 1-3s. The 15s ceiling exists for pathological cases where multiple
// providers stall in series; the user sees "Not Available" instead of spinning.
const RESOLVER_TOTAL_TIMEOUT_MS = 15_000;

// Dizibal third-tier scraper budget. The chain is up to 4 sequential HTTP calls
// (search → [title page] → watch page → player config, or a HEAD for a direct
// MP4); on a healthy network each is ~150-400ms, so 12s covers the worst case
// while keeping "Not Available" from ever exceeding the user's patience.
const DIRECT_FALLBACK_TIMEOUT_MS = 12_000;

// Best-effort wait before resolution: if provider config hasn't loaded yet,
// give it a brief window (Supabase fetch is ~500ms typical) so we don't run
// the resolver against stale cached URLs.
const PROVIDER_CONFIG_WAIT_TIMEOUT_MS = 3_000;

async function ensureProviderConfigReady(): Promise<void> {
  if (isProviderConfigReady()) return;
  try {
    await Promise.race([
      refreshProviderConfigs(),
      new Promise<void>((resolve) => setTimeout(resolve, PROVIDER_CONFIG_WAIT_TIMEOUT_MS)),
    ]);
  } catch {
    /* fall through with whatever config is in memory */
  }
}

export type WebPlayerRequest = {
  mediaType: "movie" | "tv";
  title: string;
  originalTitle?: string;
  tmdbId?: string;
  imdbId?: string | null;
  year?: string | null;
  seasonNumber?: number;
  episodeNumber?: number;
  castNames?: string[];
  videoId?: string | null;
};

export type WebPlayerResult = {
  url: string;
  source: "hdfilm" | "dizipal" | "dizipal_embed" | "dizipal_direct" | "dizipal_html5" | "youtube_embed" | "direct" | "not_found";
  streamUrl?: string;
  streamType?: string;
  poster?: string;
  referer?: string;
  embedUrl?: string;
  subtitles?: Array<{ url: string; label: string; lang: string }>;
  qualityOptions?: Array<{ label: string; height: number; url: string }>;
  /** How the resolve went, tier by tier (see `buildResolveTrace`). Telemetry only. */
  trace?: Record<string, string | number>;
  /** If set, the stream is low quality (e.g. "CAM", "TS") — UI should warn the user before playback */
  qualityWarning?: string;
  /**
   * Set only on HDFilm-derived `direct` results: the original HDFilm page URL.
   * If the native stream fails (broken segment, geo block, expired token, etc.)
   * PlayerScreen asks Dizipal/Dizibal for a native stream of the same title.
   * The page itself is never shown — the provider's own player is off-limits.
   */
  webViewFallbackUrl?: string;
  /**
   * Which provider answered, where `source` can't tell (`direct` is shared).
   * Set by FilmizleTV and Kült Filmler; telemetry reads it before falling back to `source`.
   */
  provider?: keyof ProviderConfigMap;
};

const UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

function debugLog(...args: unknown[]) {
  if (__DEV__) {
    console.log(...args);
  }
}

/**
 * The headers the native player sends with a stream: its playlists and its
 * segments alike. The `Sec-Fetch-*` trio is what every browser adds to a
 * player's fetches. Dizipal's formationfeed CDN (superadjacentsoddenly.xyz,
 * 2026-10) answers 403 to any request without it, so *The Invite* resolved,
 * then spun on the loader while every retry hit the same wall.
 */
export function streamRequestHeaders(referer?: string | null): Record<string, string> {
  return {
    ...(referer ? { Referer: referer } : {}),
    "User-Agent": UA,
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
  };
}

function getHdfilmBaseUrl(): string {
  return getProviderConfig("hdfilm").baseUrl;
}

function getDizipalBaseUrl(): string {
  return getProviderConfig("dizipal").baseUrl;
}

function getHdfilmReferer(): string {
  return getProviderConfig("hdfilm").referer;
}

function getDizipalReferer(): string {
  return getProviderConfig("dizipal").referer;
}

type SearchResult = {
  href: string;
  text: string;
  /** Parsed title from <h4 class="title"> — may be "Turkish Title - English Title" */
  title: string;
  /** Parsed year from <span class="year"> */
  resultYear: string;
};

type MatchResult = {
  url: string;
  qualityWarning?: string;
  title?: string;
  resultYear?: string;
  score?: number;
};

const LOW_QUALITY_MARKERS = ["cam", "hdcam", "ts", "telesync", "screener"];

/** Check search result text/href for low-quality markers (CAM, TS, etc.) */
function detectQualityWarning(result: SearchResult): string | undefined {
  const haystack = `${result.text} ${result.href}`.toLowerCase();
  for (const marker of LOW_QUALITY_MARKERS) {
    // Match as whole word to avoid false positives (e.g. "camera" containing "cam")
    if (new RegExp(`\\b${marker}\\b`).test(haystack)) {
      return marker.toUpperCase();
    }
  }
  return undefined;
}

type DizipalSearchResponse = {
  success?: boolean;
  results?: Array<{
    id?: number;
    title?: string;
    year?: number;
    type?: string;
    poster?: string;
    url?: string;
    rating?: string;
  }>;
};

/**
 * How many extra attempts a provider page fetch gets after a Cloudflare
 * challenge. Measured against HDFilm (2026-09-02): a `/dizi/` URL answers 403
 * `cf-mitigated: challenge` on the FIRST request over a fresh connection and
 * 200 on every request after it — 9/10 with connection reuse, 0/10 when each
 * request opened a new connection. No cookie is involved; the clearance rides
 * on the connection, so simply asking again is the whole fix.
 *
 * This mattered a lot: `findSeriesEpisodeUrl` and `checkVideoAvailability`
 * treated that first 403 as "HDFilm doesn't have it", so every series fell
 * through to Dizipal — which is Turkish-dub-only and several hundred ms
 * slower. Two retries take the observed failure rate to ~0.
 *
 * Dizipal joined the club on 2026-09-09: it started answering 403 challenge
 * pages to a fraction of requests, which took tier 2 down for 36 hours in the
 * monitor while the site itself was fine. Dizipal's calls used a bare
 * `axios.get`, so a challenged request dropped the whole tier for that play
 * instead of asking again. Both providers now share this helper.
 */
const PROVIDER_CHALLENGE_RETRIES = 2;

function isCloudflareChallengeStatus(status: number | undefined): boolean {
  return status === 403 || status === 503;
}

/**
 * Provider requests that failed for a reason asking again can fix: no answer
 * at all (timeout, dropped connection, DNS), a 5xx, or a challenge / WAF / rate
 * limit that outlasted its retries. A 404 is an answer and never counts.
 *
 * Every fetcher below swallows its errors into "no results", so without this a
 * pass in which one request of the 7-20 in the chain dropped looked exactly
 * like a title no provider has — "Not available", then the viewer's second tap
 * played it. `resolveWebPlayerUrl` compares this across a pass to tell the two
 * apart.
 */
let transientProviderFailures = 0;

function noteProviderFailure(error: unknown): void {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === undefined || status >= 500 || status === 403 || status === 408 || status === 429) {
    transientProviderFailures += 1;
  }
}

/**
 * A provider whose origin is down answers nothing at all, so every call to it
 * costs the full request timeout before the chain can move on. On 2026-09-24
 * Dizipal's origin went 502 behind its WAF and its four calls ate 24s of the
 * resolver's 20s budget: Dizibal, which had the film, was never reached, and
 * "Star Wars" reported "Not available" while being perfectly watchable.
 *
 * Two dead calls in a row are enough to conclude the host is unreachable. The
 * rest of that pass — and every resolve for the next minute — skips it
 * instantly and spends the budget on the providers that are answering.
 *
 * Only a request the SITE did not answer counts. Any reply of its own,
 * including 404, 403 and 500, proves the host is alive and clears the record: a
 * provider is never skipped for saying "no". The edge answering for a site that
 * is down (`isOriginDownStatus`) is not a reply of its own.
 */
const PROVIDER_UNREACHABLE_STRIKES = 2;
const PROVIDER_UNREACHABLE_COOLDOWN_MS = 60_000;
/**
 * A provider that is still silent when its cooldown ends is in an outage, not
 * a blip, so each further opening waits longer — 1, 2, 4, … minutes up to a
 * quarter of an hour. A one-off glitch still costs a single minute.
 */
const PROVIDER_UNREACHABLE_MAX_COOLDOWN_MS = 900_000;
/** Strikes older than this are a different incident and start the count over. */
const PROVIDER_STRIKE_WINDOW_MS = 120_000;
/** Nothing heard from a provider for this long: forget the outage entirely. */
const PROVIDER_SILENCE_FORGET_MS = 1_800_000;

type ProviderSilence = {
  strikes: number;
  lastStrikeAt: number;
  skipUntil: number;
  outages: number;
  /** The strikes were the edge saying the origin is down, not silence. */
  originDown: boolean;
};
const providerSilence = new Map<string, ProviderSilence>();

/**
 * The CDN in front of a provider answering in its place: 502/504 and
 * Cloudflare's 520-530 mean the edge reached no origin. They come back in a
 * tenth of a second, so they never cost a timeout, but they are no more an
 * answer from the site than silence is. Dizipal's origin was down from
 * 2026-11-21 (502 on every path): each 502 counted as "ask again", so every
 * title the other providers lacked ran the whole resolve twice and took 13-17s
 * to say "Not available".
 */
function isOriginDownStatus(status: number | undefined): boolean {
  return status === 502 || status === 504 || (status !== undefined && status >= 520 && status <= 530);
}

/**
 * Requests the breaker skipped. A pass that skipped a provider has not asked
 * it, so its miss is not a "no": `resolveWebPlayerUrl` gives the skipped hosts
 * one more try before saying "Not available". Without that, a phone whose
 * connection dropped two HDFilm requests got an instant "Not available" for
 * every HDFilm-only title (*The Fall*, 2026-10-24: ten episodes in a row) until
 * the cooldown ran out or the app was restarted — "clearing the cache" fixed
 * it by killing the app.
 *
 * That is about a phone that could not reach a healthy site. A site whose own
 * edge reported its origin down is skipped without counting here: it was heard
 * from, the answer was "down", and asking again inside the cooldown is the
 * second resolve pass that helps nobody.
 */
let providerSkips = 0;

/**
 * An outage the resolver should stop asking about inside one resolve: the
 * host's edge said its origin is down, or the host stayed silent through a
 * second opening of the breaker. The first opening may be the phone's own bad
 * moment, so the resolver's second pass asks that host again; a host this
 * phone still cannot reach after that (blocked by the network it is on, say)
 * was costing every later resolve its timeouts twice over. 2026-11-26: two
 * viewers whose network drops Dizibal waited 9-17s for each "Not available".
 */
const PROVIDER_SETTLED_OUTAGES = 2;

function isSettledOutage(state: ProviderSilence | undefined): boolean {
  return Boolean(state && (state.originDown || state.outages >= PROVIDER_SETTLED_OUTAGES));
}

/**
 * The request that just failed was the probe of a settled outage, and it found
 * the host as it was: silent, or down behind its edge. That is no news. It
 * reopens the breaker by itself and is not a reason to run the resolve again.
 *
 * Each probe used to need two failures and counted as "ask again", so with
 * Dizibal's origin dead (2026-12-24 to 12-26) every probe was two timeouts in
 * two passes: "Not available" took a median 10.0s on 12-25, against 4-6s the
 * week before, for as long as the outage lasted.
 */
function isProbeOfSettledOutage(provider: string, error: unknown): boolean {
  const response = (error as { response?: { status?: number } } | null)?.response;
  if (response !== undefined && !isOriginDownStatus(response.status)) return false;
  return isSettledOutage(providerSilence.get(provider));
}

/** Let the hosts set aside for a first, unsettled outage be asked again now. */
function reopenUnsettledProviders(): void {
  for (const [provider, state] of providerSilence) {
    if (isSettledOutage(state) || state.skipUntil === 0) continue;
    providerSilence.set(provider, { ...state, strikes: 0, skipUntil: 0 });
  }
}

/** Thrown instead of making a request the breaker says will not be answered. */
class ProviderSkippedError extends Error {
  constructor(provider: string) {
    super(`${provider} answered nothing recently — skipped`);
    this.name = "ProviderSkippedError";
  }
}

function isProviderSkipped(provider: string): boolean {
  const state = providerSilence.get(provider);
  if (!state) return false;
  const now = Date.now();
  if (state.skipUntil > now) return true;
  // The cooldown is over: let the next call through as a probe. The outage
  // count survives it, so a provider that is still dead waits longer next
  // time — unless nothing has been heard from it in so long that this is a
  // new story.
  if (now - state.lastStrikeAt > PROVIDER_SILENCE_FORGET_MS) providerSilence.delete(provider);
  else if (state.skipUntil > 0) providerSilence.set(provider, { ...state, strikes: 0, skipUntil: 0 });
  return false;
}

/**
 * The viewer pressed Retry: whatever is held back for not answering lately
 * (a host's breaker, Kült Filmler's stalled challenge) is asked again now.
 */
export function forgetProviderBackoff(): void {
  providerSilence.clear();
  liftKultfilmlerCooldown();
  hdfilmSession.liftCooldown();
  liftHdfilmLegalBlock();
}

/** The host replied, so it is up — forget everything held against it. */
function noteProviderAnswered(provider: string): void {
  providerSilence.delete(provider);
}

function noteProviderSilence(provider: string, error: unknown): void {
  const response = (error as { response?: { status?: number } } | null)?.response;
  const originDown = isOriginDownStatus(response?.status);
  if (response !== undefined && !originDown) {
    noteProviderAnswered(provider);
    return;
  }

  const now = Date.now();
  const previous = providerSilence.get(provider);
  const fresh = previous && now - previous.lastStrikeAt < PROVIDER_STRIKE_WINDOW_MS;
  const strikes = (fresh ? previous.strikes : 0) + 1;
  // A settled outage is confirmed by one more failure, not two (see isProbeOfSettledOutage).
  const opening = strikes >= (isSettledOutage(previous) ? 1 : PROVIDER_UNREACHABLE_STRIKES);
  // One outage per opening: requests already in flight when the breaker opened
  // fail after it, and each used to count as a further outage.
  const alreadyOpen = Boolean(previous && previous.skipUntil > now);
  const outages = (previous?.outages ?? 0) + (opening && !alreadyOpen ? 1 : 0);
  const cooldown = Math.min(
    PROVIDER_UNREACHABLE_COOLDOWN_MS * 2 ** Math.max(0, outages - 1),
    PROVIDER_UNREACHABLE_MAX_COOLDOWN_MS
  );
  providerSilence.set(provider, {
    strikes,
    lastStrikeAt: now,
    skipUntil: opening ? now + cooldown : 0,
    outages,
    originDown,
  });
  if (opening) {
    debugLog(
      `[WebPlayer] ${provider} ${originDown ? "is down behind its edge" : "answered nothing"} ${strikes}x — skipping it for ${cooldown / 1000}s`
    );
  }
}

/**
 * Open a breaker for an outage the caller recognised by what the host said,
 * not by its silence. It is settled at once (the resolver's second pass does
 * not ask again), and each further opening waits longer, like any outage.
 */
function noteProviderDown(provider: string): void {
  const now = Date.now();
  const previous = providerSilence.get(provider);
  const alreadyOpen = Boolean(previous && previous.skipUntil > now);
  const outages = (previous?.outages ?? 0) + (alreadyOpen ? 0 : 1);
  const cooldown = Math.min(
    PROVIDER_UNREACHABLE_COOLDOWN_MS * 2 ** Math.max(0, outages - 1),
    PROVIDER_UNREACHABLE_MAX_COOLDOWN_MS
  );
  providerSilence.set(provider, {
    strikes: PROVIDER_UNREACHABLE_STRIKES,
    lastStrikeAt: now,
    skipUntil: now + cooldown,
    outages,
    originDown: true,
  });
  debugLog(`[WebPlayer] ${provider} is refusing everything — skipping it for ${cooldown / 1000}s`);
}

/**
 * GET a provider URL, retrying past the Cloudflare interstitial. Rejects on a
 * non-challenge error exactly like a bare `axios.get`, so callers keep their
 * existing try/catch shape.
 */
async function providerGet<T = string>(
  provider: string,
  url: string,
  config: Parameters<typeof axios.get>[1],
  /**
   * `challengeIsFinal`: a challenge will not go away on asking again (HDFilm's
   * gate), and the caller has another way to read the page. No retries, and the
   * challenge is not counted as a failed request; the caller counts it if its
   * other way fails too.
   */
  options: { challengeIsFinal?: boolean } = {}
): Promise<import("axios").AxiosResponse<T>> {
  if (isProviderSkipped(provider)) {
    // Not a request failure, but not an answer either: the resolver gives
    // skipped hosts one more try before a miss is final (see providerSkips) —
    // unless the host's own edge said its origin is down.
    if (!isSettledOutage(providerSilence.get(provider))) providerSkips += 1;
    throw new ProviderSkippedError(provider);
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= PROVIDER_CHALLENGE_RETRIES; attempt++) {
    try {
      const response = await axios.get<T>(url, config);
      noteProviderAnswered(provider);
      return response;
    } catch (error: any) {
      lastError = error;
      if (!isCloudflareChallengeStatus(error?.response?.status)) {
        if (!isProbeOfSettledOutage(provider, error)) noteProviderFailure(error);
        noteProviderSilence(provider, error);
        throw error;
      }
      if (options.challengeIsFinal) {
        noteProviderSilence(provider, error);
        throw error;
      }
      if (attempt === PROVIDER_CHALLENGE_RETRIES) break;
      debugLog(`[WebPlayer] ${provider} challenge on ${url} — retry ${attempt + 1}`);
    }
  }
  noteProviderFailure(lastError);
  noteProviderSilence(provider, lastError);
  throw lastError;
}

/**
 * HDFilm-flavoured `providerGet`. A gated page on HDFilm's main origin — a film
 * or series page answering Cloudflare's challenge, or a `/rplayer/` embed
 * answering the app-block page — is read through the HDFilm WebView session
 * (see hdfilmSession), which holds the site's browser clearance. While that
 * session is open or opening, or the gate was met lately, those pages go to it
 * first: the native try would only be a 403 on the way there. Search and
 * `.mobi` stay native.
 */
async function hdFilmGet<T = string>(
  url: string,
  config: Parameters<typeof axios.get>[1],
  /** Headers the session's own fetch must carry too (the site's AJAX endpoints check them). */
  sessionHeaders?: Record<string, string>
): Promise<import("axios").AxiosResponse<T>> {
  hdfilmSession.setOrigin(getHdfilmBaseUrl());
  const onHdfilmOrigin = isHdfilmOriginUrl(url);
  if (onHdfilmOrigin && isHdfilmLegallyBlocked()) throw new HdfilmLegalBlockError();
  if (!isHdfilmSessionPath(url)) {
    try {
      return await providerGet<T>("HDFilm", url, config);
    } catch (error) {
      noteHdfilmRead(url, "native", describeRequestError(error));
      if (onHdfilmOrigin) reportIfHdfilmLegalBlock(error);
      throw error;
    }
  }

  const sessionFirst = hdfilmSession.isReady() || hdfilmSession.isOpening() || isHdfilmGateUp();
  let sessionMiss: "timeout" | "unavailable" | null = null;
  if (sessionFirst) {
    const viaSession = await readHdFilmPageInSession<T>(url, sessionHeaders);
    if (viaSession.response) return viaSession.response;
    // The site answered a real browser with an error page: a native request
    // gets no further, and three more 403s only spend the viewer's time.
    if (viaSession.error) throw viaSession.error;
    sessionMiss = viaSession.miss ?? null;
  }

  let gateError: unknown;
  try {
    const response = await providerGet<T>("HDFilm", url, config, { challengeIsFinal: true });
    // A 200 can still carry the app-block page (open-in-Chrome) in place of
    // the player; it is the gate like a 403 block is.
    if (!isHdfilmAppBlockBody(response.data)) {
      noteHdfilmNativePass();
      return response;
    }
    gateError = Object.assign(new Error("HDFilm answered its app-block page"), { response });
  } catch (error) {
    if (!isHdfilmGateResponse(error)) {
      noteHdfilmRead(url, "native", describeRequestError(error));
      reportIfHdfilmLegalBlock(error);
      // A 403/503 that is neither gate was left uncounted by `challengeIsFinal`.
      if (isCloudflareChallengeStatus((error as { response?: { status?: number } } | null)?.response?.status)) {
        noteProviderFailure(error);
      }
      throw error;
    }
    gateError = error;
  }

  noteHdfilmChallenge();
  noteHdfilmRead(url, "native", isCloudflareChallengeResponse(gateError) ? "cf" : "app");
  if (!sessionFirst) {
    const viaSession = await readHdFilmPageInSession<T>(url, sessionHeaders);
    if (viaSession.response) return viaSession.response;
    if (viaSession.error) throw viaSession.error;
    sessionMiss = viaSession.miss ?? null;
  }
  // Gated, and the session did not answer in time: nobody said "no", so the
  // resolver may ask once more. A session resting after a failed challenge
  // ("unavailable") would only say the same again.
  if (sessionMiss === "timeout") noteProviderFailure({});
  throw gateError;
}

/** Thrown instead of asking HDFilm while it is known to be closed to this network. */
class HdfilmLegalBlockError extends Error {
  constructor() {
    super("HDFilm is closed to this network (451)");
    this.name = "HdfilmLegalBlockError";
  }
}

function isHdfilmOriginUrl(url: string): boolean {
  try {
    return new URL(url).origin === hdfilmSession.getOrigin();
  } catch {
    return false;
  }
}

/**
 * A 451 from HDFilm: remember it (see `isHdfilmLegallyBlocked`) and, once per
 * app session, send what the page says. Its text and links are the only way to
 * learn from here what the block is and whether the page names another address.
 */
let hdfilmLegalBlockReported = false;

function reportIfHdfilmLegalBlock(error: unknown): void {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (response?.status !== 451) return;
  noteHdfilmLegalBlock();
  if (hdfilmLegalBlockReported) return;
  hdfilmLegalBlockReported = true;
  const html = typeof response.data === "string" ? response.data : "";
  const text = stripHtmlToText(html);
  const links = [...html.matchAll(/href=["'](https?:[^"']+)["']/gi)].map((match) => match[1]);
  trackEvent(
    "hdfilm_legal_block",
    "network",
    { text: text.slice(0, 260), more: text.slice(260, 520), links: [...new Set(links)].slice(0, 6).join(" ").slice(0, 260) },
    "warning"
  );
}

/** A page's visible words: scripts, styles and tags dropped, whitespace collapsed. */
function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * HDFilm reads that did not simply succeed, kept for a few minutes so a
 * resolve's telemetry can say which step failed and how (`hdReads`). HDFilm
 * served two or three viewers a day for a week after it gated its pages
 * (2026-11-19 on) while every phone reported its session "ready", and nothing
 * recorded said whether the search, the page, the player or the decoder was
 * the step that failed on the others.
 */
const HDFILM_READ_NOTE_LIMIT = 24;
let hdfilmReadNotes: Array<{ at: number; note: string }> = [];

function hdfilmReadKind(url: string): string {
  if (url.includes("/search/")) return "search";
  if (url.includes("/rplayer/")) return "rplayer";
  if (url.includes("/__hdc/")) return "gate";
  if (/\/video\/\d+\/?$/.test(url)) return "video";
  if (!isHdfilmSessionPath(url)) return "embed";
  return "page";
}

/** `via`: "native" is the app's own request, "web" the WebView session. */
function noteHdfilmRead(url: string, via: "native" | "web", outcome: string): void {
  hdfilmReadNotes.push({ at: Date.now(), note: `${hdfilmReadKind(url)}:${via}:${outcome}` });
  if (hdfilmReadNotes.length > HDFILM_READ_NOTE_LIMIT) hdfilmReadNotes = hdfilmReadNotes.slice(-HDFILM_READ_NOTE_LIMIT);
}

function hdfilmReadNotesSince(since: number): string {
  return hdfilmReadNotes
    .filter((entry) => entry.at >= since)
    .map((entry) => entry.note)
    .slice(-8)
    .join(" ");
}

/** A failed request in a word: its status, "skipped" by the breaker, or the error code. */
function describeRequestError(error: unknown): string {
  if (error instanceof ProviderSkippedError) return "skipped";
  const failure = error as { response?: { status?: number }; code?: string } | null;
  if (failure?.response?.status) return String(failure.response.status);
  return failure?.code === "ECONNABORTED" ? "timeout" : String(failure?.code ?? "error").slice(0, 24);
}

/** Either HDFilm gate: the Cloudflare challenge, or HDFilm's own app-block. */
function isHdfilmGateResponse(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  return isCloudflareChallengeResponse(error) || isHdfilmAppBlockResponse(response?.status, response?.data);
}

/** Cloudflare's managed challenge, as opposed to the site's own 403. */
function isCloudflareChallengeResponse(error: unknown): boolean {
  const response = (error as { response?: { status?: number; headers?: Record<string, unknown>; data?: unknown } } | null)
    ?.response;
  if (response?.status !== 403) return false;
  const mitigated = response.headers?.["cf-mitigated"];
  return mitigated === "challenge" || /<title>\s*Just a moment/i.test(String(response.data ?? ""));
}

/**
 * One read through the HDFilm session: the page, the site's own error answer
 * (`error`, shaped like an axios error), or no answer at all (`miss`).
 */
type HdfilmSessionRead<T> =
  | { response: import("axios").AxiosResponse<T>; error?: undefined; miss?: undefined }
  | { response?: undefined; error: unknown; miss?: undefined }
  | { response?: undefined; error?: undefined; miss: "timeout" | "unavailable" };

function asHdfilmSessionResponse<T>(url: string, body: string, servedFrom?: string): import("axios").AxiosResponse<T> {
  return {
    data: body as T,
    status: 200,
    statusText: "OK",
    headers: {},
    config: { url },
    // Where the page came from after a redirect, the way axios reports it.
    request: servedFrom ? { responseURL: servedFrom } : undefined,
  } as import("axios").AxiosResponse<T>;
}

async function readHdFilmPageInSession<T>(
  url: string,
  headers?: Record<string, string>
): Promise<HdfilmSessionRead<T>> {
  let result = await hdfilmSession.fetchText(url, headers ? { headers } : undefined);

  if (!result.ok && result.reason === "http" && isHdfilmAppBlockBody(result.body)) {
    // HDFilm's "open it in Chrome" page, inside the WebView too. An Android
    // WebView names the app that hosts it in an X-Requested-With header on
    // every request, unless the page sets that header itself the way a site's
    // own AJAX does. Asked once more that way; the note says whether it helped.
    noteHdfilmRead(url, "web", "app");
    result = await hdfilmSession.fetchText(url, { headers: { ...headers, "X-Requested-With": "XMLHttpRequest" } });
    if (result.ok) noteHdfilmRead(url, "web", "ok-xrw");
  }

  if (result.ok) return { response: asHdfilmSessionResponse<T>(url, result.body, result.url) };

  if (result.reason === "http" && result.status) {
    noteHdfilmRead(url, "web", `${result.status}${isHdfilmAppBlockBody(result.body) ? "app" : ""}`);
    const error = Object.assign(new Error(`HDFilm answered ${result.status}`), {
      response: { status: result.status, data: result.body ?? "", headers: {} },
    });
    reportIfHdfilmLegalBlock(error);
    // A 403 or 404 inside a cleared browser is the site's answer. A 429 or a
    // 5xx is a bad moment, worth asking about again.
    if (result.status !== 403 && result.status !== 404) noteProviderFailure(error);
    return { error };
  }

  const miss = result.reason === "timeout" ? "timeout" : "unavailable";
  noteHdfilmRead(url, "web", miss);
  return { miss };
}

/** Dizipal-flavoured `providerGet`. */
function dizipalGet<T = string>(
  url: string,
  config: Parameters<typeof axios.get>[1]
): Promise<import("axios").AxiosResponse<T>> {
  return providerGet<T>("Dizipal", url, config);
}

/** Dizibal-flavoured `providerGet`, so the breaker covers the third tier too. */
function dizibalGet<T = string>(
  url: string,
  config: Parameters<typeof axios.get>[1]
): Promise<import("axios").AxiosResponse<T>> {
  return providerGet<T>("Dizibal", url, config);
}

function extractHref(html: string): string | null {
  const match = html.match(/href=["']([^"']+)["']/i);
  return match?.[1] ?? null;
}

function extractHrefs(html: string): string[] {
  const matches = html.matchAll(/href=["']([^"']+)["']/gi);
  return Array.from(matches, (match) => match[1]).filter((value): value is string => Boolean(value));
}

function extractText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Fold letters NFD cannot decompose, so the `[^a-z0-9\s]` strip downstream
 * keeps them instead of deleting them (ı → i, ə → e, ø → o, …). Apply BEFORE
 * that strip in every title normalization path, or Turkish-titled provider
 * results stop matching their TMDB-localized titles.
 *
 * Shared with the app's own TMDB search, which had the identical bug and no
 * fold at all — see src/utils/textFolding.ts.
 */
const foldTurkishDotlessI = foldNonDecomposingLetters;

/** Extract title from <h4 class="title">...</h4>, decode HTML entities */
function extractH4Title(html: string): string {
  const match = html.match(/<h4[^>]*class=["']title["'][^>]*>(.*?)<\/h4>/i);
  if (!match?.[1]) return "";
  return decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract year from <span class="year">2021</span> */
function extractResultYear(html: string): string {
  const match = html.match(/<span[^>]*class=["']year["'][^>]*>(\d{4})<\/span>/i);
  return match?.[1] ?? "";
}

/**
 * For HDFilm results with format "Turkish Title - English Title",
 * split and return all title variants to match against.
 */
/**
 * HDFilm lists a film as "Turkish Title - English Title", but a title can carry
 * " - " itself: "John Wick 3 Parabellum - John Wick: Chapter 3 - Parabellum".
 * Splitting on every dash cut the English name in half and the film scored 43
 * against itself (2026-10-28), so every run of adjacent parts is a candidate too.
 */
function splitDualTitle(title: string): string[] {
  const parts = title.split(/\s+-\s+/).map(p => p.trim()).filter(Boolean);
  const runs: string[] = [];
  for (let start = 0; start < parts.length; start++) {
    for (let end = start + 1; end <= parts.length; end++) {
      if (end - start === parts.length) continue; // the whole title, added first
      runs.push(parts.slice(start, end).join(" - "));
    }
  }
  return [title, ...runs];
}

type NormalizedTitle = {
  text: string;
  compact: string;
  tokens: string[];
};

const TITLE_INITIAL_STOP_WORDS = new Set(["a", "an", "and", "at", "by", "for", "in", "of", "on", "the", "to", "with"]);

const ROMAN_NUMERALS: Record<string, string> = {
  ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10",
};

/**
 * Words TMDB and the providers spell differently for the same title: TMDB's
 * "Guardians of the Galaxy Vol. 3" is HDFilm's "\u2026Volume 3", "Part II" is
 * "Part 2" elsewhere. Applied to BOTH sides of a comparison, so it can only make
 * two spellings of one title equal, never a different title. Single "i" stays a
 * word ("I, Robot").
 */
function canonicalTitleWords(folded: string): string {
  return folded
    .split(" ")
    .map((word) => (word === "volume" ? "vol" : word === "pt" ? "part" : ROMAN_NUMERALS[word] ?? word))
    .join(" ");
}

function normalizeTitle(value: string): NormalizedTitle {
  const text = canonicalTitleWords(
    foldTurkishDotlessI(value.toLowerCase())
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
  const tokens = text.split(/\s+/).filter(Boolean);

  return {
    text,
    compact: tokens.join(""),
    tokens
  };
}

function getSignificantInitials(tokens: string[]): string {
  return tokens
    .filter((token) => token.length > 0 && !TITLE_INITIAL_STOP_WORDS.has(token))
    .map((token) => token[0])
    .join("");
}

function isShortOrAcronymTitle(value: string): boolean {
  const normalized = normalizeTitle(value);
  if (!normalized.compact) return false;
  if (normalized.compact.length <= 3) return true;
  return normalized.tokens.length > 1 && normalized.tokens.every((token) => token.length === 1);
}

function hasStrictTitleIdentity(candidate: string, target: string): boolean {
  const candidateTitle = normalizeTitle(candidate);
  const targetTitle = normalizeTitle(target);

  if (!candidateTitle.compact || !targetTitle.compact) return false;
  if (candidateTitle.text === targetTitle.text) return true;
  if (candidateTitle.compact === targetTitle.compact) return true;

  if (!isShortOrAcronymTitle(target)) return false;

  const targetCompact = targetTitle.compact;
  const candidateInitials = getSignificantInitials(candidateTitle.tokens);
  const allCandidateInitials = candidateTitle.tokens.map((token) => token[0]).join("");

  return candidateInitials === targetCompact || allCandidateInitials === targetCompact;
}

function isAlternateTitleSafeForDizipal(title: string, alternateTitle?: string): boolean {
  if (!alternateTitle) return false;
  if (!isShortOrAcronymTitle(title)) return true;

  return hasStrictTitleIdentity(alternateTitle, title);
}

export function scoreMatch(resultText: string, target: string, year?: string | number | null): number {
  if (!resultText || !target) return 0;
  // Fold ı/İ → i AND apply NFD diacritic stripping so Turkish-only chars
  // (Yadigârları, Bölüm, Aşk, …) compare cleanly against ASCII slugs.
  const foldForCompare = (value: string): string =>
    canonicalTitleWords(
      foldTurkishDotlessI(value.toLowerCase())
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
    );
  const normalizedResult = foldForCompare(resultText);
  const normalizedTarget = foldForCompare(target);
  const yearStr = year ? String(year) : null;

  // Strip year from result text for title-only comparison (sites often append "2021", "1080p" etc.)
  const resultWithoutYear = yearStr
    ? normalizedResult.replace(new RegExp(`\\b${yearStr}\\b`, "g"), "").replace(/\s+/g, " ").trim()
    : normalizedResult;

  // Strip common quality/format tags from result for cleaner title matching
  const resultTitle = resultWithoutYear
    .replace(/\b(1080p|720p|480p|360p|hd|full hd|4k|uhd|bluray|webrip|webdl|hdcam)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();

  let score = 0;

  // Exact title match (after stripping year/quality) — strongest signal
  if (resultTitle === normalizedTarget) {
    score = 100;
  } else if (normalizedResult === normalizedTarget) {
    score = 100;
  } else if (resultTitle.startsWith(normalizedTarget + " ")) {
    // Result starts with target but has extra words (e.g. "dune part two" for "dune")
    // Penalize proportional to how many extra words there are.
    // Whole words only: the bare `startsWith(target)` this also allowed took
    // "Canavarcıklar" for "Canavar" (The Beast, 2026, played another film) and
    // would take "Aliens" for "Alien".
    const targetWordCount = normalizedTarget.split(/\s+/).length;
    const resultWordCount = resultTitle.split(/\s+/).length;
    const extraRatio = targetWordCount / Math.max(resultWordCount, 1);
    score = Math.round(60 + extraRatio * 30); // Range: 60-90, exact prefix = 90
  } else if (` ${resultTitle} `.includes(` ${normalizedTarget} `)) {
    // Target appears as whole words but not at the start (e.g. "planet dune" for "dune")
    // This is a weak match — heavily penalize
    const targetWordCount = normalizedTarget.split(/\s+/).length;
    const resultWordCount = resultTitle.split(/\s+/).length;
    const extraRatio = targetWordCount / Math.max(resultWordCount, 1);
    score = Math.round(30 + extraRatio * 20); // Range: 30-50, much lower than prefix
  } else {
    // Word overlap fallback
    const targetWords = normalizedTarget.split(/\s+/).filter(Boolean);
    const resultWords = resultTitle.split(/\s+/).filter(Boolean);
    if (targetWords.length > 0) {
      const matchedCount = targetWords.filter((word) => resultWords.includes(word)).length;
      const overlapRatio = matchedCount / targetWords.length;
      // Also penalize if result has many extra unmatched words
      const precision = resultWords.length > 0 ? matchedCount / resultWords.length : 0;
      let rawScore = Math.round((overlapRatio * 0.7 + precision * 0.3) * 50);
      // Hard gate: if less than 70% of target words are covered, cap score to prevent
      // weak partial matches (e.g. "The House on Pine Street" for "The House on the Dune")
      if (overlapRatio < 0.70) rawScore = Math.min(rawScore, 25);
      score = rawScore;
    }
  }

  // Boost for year match
  if (yearStr && resultText.includes(yearStr)) {
    score += 20;
  }

  return score;
}

function scoreStrictDizipalTitle(variant: string, target: string): number {
  if (!variant || !target) return 0;

  if (isShortOrAcronymTitle(target)) {
    return hasStrictTitleIdentity(variant, target) ? 100 : 0;
  }

  const score = scoreMatch(variant, target);
  const normalizedTarget = normalizeTitle(target);
  const normalizedVariant = normalizeTitle(variant);
  const targetWordCount = normalizedTarget.tokens.length;

  if (targetWordCount <= 2 && score < 90 && normalizedVariant.compact !== normalizedTarget.compact) {
    return 0;
  }

  return score;
}

function normalizeName(name: string): string {
  return foldTurkishDotlessI(name.toLowerCase())
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Long words that name nothing in particular, so they come back with hundreds of rows. */
const UNDISTINCTIVE_WORDS = new Set([
  "chapter", "volume", "episode", "season", "movie", "story", "stories", "return", "returns", "begins",
  "rising", "legend", "legends", "world", "kingdom", "christmas", "secret", "secrets", "night",
  "house", "after", "before", "under", "about", "there", "their", "these", "where", "which", "other",
  "final", "first", "last", "great", "little", "black", "white", "dead", "death", "love", "life",
]);

/**
 * The longest word of a title of three or more words that is at least five
 * letters and not on the undistinctive list ("Parabellum", "Songbirds",
 * "Philosopher" of "Philosopher's"). Null when there is none worth a request.
 */
function distinctiveTitleWord(title: string): string | null {
  const words = title
    .split(/[^\p{L}\p{N}'’]+/u)
    .map((word) => word.replace(/['’]s?$/i, ""))
    .filter(Boolean);
  if (words.length < 3) return null;
  let best: string | null = null;
  for (const word of words) {
    if (!/^\p{L}{5,}$/u.test(word) || UNDISTINCTIVE_WORDS.has(word.toLowerCase())) continue;
    if (!best || word.length > best.length) best = word;
  }
  return best;
}

type SearchQueryPlan = {
  queries: string[];
  /**
   * How many leading entries of `queries` are bare names (the original-language
   * spelling and the display title). The empty-result cutoff must never fire
   * before all of them have been sent — see EMPTY_SEARCH_QUERY_LIMIT.
   */
  bareTitleCount: number;
};

function generateSearchQueries(
  title: string,
  year?: string | null,
  originalTitle?: string
): SearchQueryPlan {
  const queries: string[] = [];
  const seen = new Set<string>();

  function add(query: string) {
    const cleaned = query.replace(/\s+/g, " ").trim();
    const key = cleaned.toLowerCase();
    if (cleaned.length >= 2 && !seen.has(key)) {
      seen.add(key);
      queries.push(cleaned);
    }
  }

  // 0. Every BARE name first: the original-language spelling, the display
  //    title, then each of those with punctuation stripped. These are all
  //    DIFFERENT names for the film rather than cheap variants of one, so every
  //    one of them has to go out before any year-qualified query — the
  //    empty-result cutoff below only budgets a couple of rounds.
  //
  //    Concrete bug this prevents (non-Latin): Harakiri (1962), whose TMDB
  //    original title is "切腹". Emitting "切腹" and "切腹 1962" first spent the
  //    entire budget on a script the Turkish catalogue doesn't carry — both
  //    returned zero rows, the sweep stopped, and the film reported "Not
  //    Available" even though /search/?q=Harakiri returns it.
  //
  //    Concrete bug this prevents (apostrophes): HDFilm's search does not
  //    tokenize an apostrophe. /search/?q=Rosemary's Baby returns ZERO rows
  //    while /search/?q=Rosemarys Baby returns the film. With the cleaned
  //    spelling sitting BEHIND the year-qualified variants, the two-query
  //    cutoff fired before it was ever sent, and "Rosemary's Baby" reported
  //    "Not Available" even though HDFilm carries it. Every possessive title —
  //    Ocean's Eleven, Schindler's List, Pandora's Box — failed the same way.
  const cleanSpelling = (value: string) =>
    value
      .replace(/['''\u2019]/g, "")         // strip apostrophes (Don't → Dont)
      .replace(/[:,\u201C\u201D"!?.,]/g, " ") // replace separators with space
      .replace(/[&]/g, "and")
      // \w is ASCII-only in JS, so this used to delete every non-ASCII
      // LETTER too: "Rosemary'nin Bebeği" cleaned to "Rosemarynin Bebei",
      // a spelling no Turkish catalogue has ever heard of. Keep letters and
      // digits in any script; strip only the punctuation.
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, " ")
      .trim();

  // HDFilm's search matches its listed title literally, colon and all, and
  // lists "&" as "and": "The Hunger Games: The Ballad of Songbirds & Snakes"
  // found nothing as written, nothing with its punctuation stripped, and only
  // "…: The Ballad of Songbirds and Snakes" (2026-10-28). So the spelling with
  // nothing but the ampersand swapped is a name of its own.
  const spellAmpersand = (value: string) => value.replace(/\s*&\s*/g, " and ");

  if (originalTitle) add(originalTitle);
  add(title);
  if (originalTitle) add(spellAmpersand(originalTitle));
  add(spellAmpersand(title));
  const cleanTitle = cleanSpelling(title);
  if (originalTitle) add(cleanSpelling(originalTitle));
  add(cleanTitle);

  // The franchise name before a subtitle ("The Hunger Games", "Alien" of
  // "Alien: Romulus") is the widest net, and it went out only after the
  // empty-result cutoff had already given up on every narrower spelling. It
  // counts as a bare name so that cutoff waits for it; scoring still requires
  // the full title, so the extra rows can't be mistaken for the film.
  if (title.includes(":")) add(title.split(":")[0].trim());
  if (title.includes(" - ")) add(title.split(" - ")[0].trim());

  // Search wide, match here. Every spelling above must equal the provider's
  // listing letter for letter, and listings differ from TMDB in ways no rule
  // foresees ("Volume 3" for "Vol. 3", "Philosopher&#039;s"). The title's most
  // distinctive word is a substring of the listing however the rest is
  // spelled, and is rare enough to come back in a short list; scoring then
  // picks the film from it.
  const distinctive = distinctiveTitleWord(title);
  if (distinctive) add(distinctive);
  const bareTitleCount = queries.length;

  // 1. Year-qualified variants for disambiguation.
  if (originalTitle && year) add(`${originalTitle} ${year}`);
  if (year) add(`${title} ${year}`);
  if (year) add(`${cleanTitle} ${year}`);

  // 5. Partial word combinations for very long titles
  const significantWords = cleanTitle.split(/\s+/).filter((word) => word.length >= 2);
  if (significantWords.length > 4) add(significantWords.slice(0, 4).join(" "));
  if (significantWords.length > 3) add(significantWords.slice(0, 3).join(" "));

  // 6. Without articles as last resort
  const withoutArticles = cleanTitle
    .replace(/\b(the|a|an|of|and|in|at|to|for|on|with|by)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (withoutArticles !== cleanTitle) add(withoutArticles);

  return { queries, bareTitleCount };
}

// How many query variants a provider gets before "nothing at all came back" is
// treated as "this provider does not have the title".
//
// generateSearchQueries emits up to ~8 spellings of the same name. When the
// first few return literally zero rows, the remaining variants (articles
// stripped, first three words, …) are progressively WEAKER versions of a query
// the catalogue already failed to match, so they cost ~300ms each and change
// nothing. Cutting them off is what keeps the "Not Available" path from
// spending its whole budget on a title no provider carries. A provider that
// returned even one row still gets the full sweep — there the extra variants
// are what break ties between near-matches.
//
// The cutoff is a FLOOR, not a cap: `bareTitleCount` raises it so the sweep can
// never stop before both the original-language title and the display title have
// each been searched once. Cheap variants of one name are what we want to skip;
// a different name entirely is not a variant.
const EMPTY_SEARCH_QUERY_LIMIT = 2;

/**
 * Maximum query rounds a provider gets per lookup, unless the title has more
 * distinct bare spellings than that (then every spelling still goes out).
 * Each round is one HTTP request against a provider that is already slow.
 */
const SEARCH_QUERY_BUDGET = 5;

function shouldStopSearchingAfterEmptyQueries(
  queryIndex: number,
  resultCount: number,
  bareTitleCount = 1
): boolean {
  const limit = Math.max(EMPTY_SEARCH_QUERY_LIMIT, bareTitleCount);
  return resultCount === 0 && queryIndex + 1 >= limit;
}

function toAbsoluteUrl(baseUrl: string, href: string): string | null {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * HDFilm's search JSON. Asked natively; where that fails — the endpoint gated
 * on this network, HDFilm's host not answering the app's own requests — the
 * WebView session reads it instead, when one is open or the gate is up.
 */
async function fetchHdFilmSearch(query: string): Promise<{ results?: string[] } | null> {
  const url = `${getHdfilmBaseUrl()}/search/?q=${encodeURIComponent(query)}`;
  const headers = { "X-Requested-With": "fetch", Accept: "application/json" };
  try {
    const response = await hdFilmGet<{ results?: string[] }>(url, {
      timeout: 6000,
      headers: { ...headers, "User-Agent": UA, Referer: getHdfilmReferer() },
    });
    recordObservedBaseUrl("hdfilm", getResponseFinalOrigin(response));
    return response.data ?? null;
  } catch (error) {
    if (isHdfilmLegallyBlocked()) throw error;
    if (!hdfilmSession.isReady() && !hdfilmSession.isOpening() && !isHdfilmGateUp()) throw error;
    const result = await hdfilmSession.fetchText(url, { headers });
    if (!result.ok) {
      noteHdfilmRead(url, "web", result.reason === "http" ? String(result.status ?? "http") : result.reason);
      throw error;
    }
    noteHdfilmRead(url, "web", "ok");
    return JSON.parse(result.body) as { results?: string[] };
  }
}

async function queryHdFilm(query: string): Promise<SearchResult[]> {
  try {
    const rawResults = (await fetchHdFilmSearch(query))?.results;
    if (!Array.isArray(rawResults) || rawResults.length === 0) return [];

    return rawResults
      .map((html) => ({
        href: extractHref(html) ?? "",
        text: extractText(html),
        title: extractH4Title(html),
        resultYear: extractResultYear(html)
      }))
      .filter((result) => result.href.length > 0);
  } catch (error: any) {
    debugLog(`[WebPlayer] HdFilm search error for "${query}":`, error?.message);
    return [];
  }
}

async function verifyCast(pageUrl: string, castNames: string[]): Promise<number> {
  if (castNames.length === 0) return 0;

  try {
    const response = await hdFilmGet<string>(pageUrl, {
      timeout: 6000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: getHdfilmReferer()
      }
    });

    const pageText = normalizeName(response.data);
    let matches = 0;

    for (const name of castNames) {
      const normalized = normalizeName(name);
      const parts = normalized.split(" ");
      const lastName = parts[parts.length - 1];

      if (lastName.length >= 3 && pageText.includes(lastName)) {
        matches += 1;
      } else if (pageText.includes(normalized)) {
        matches += 1;
      }
    }

    return matches;
  } catch {
    return 0;
  }
}

/**
 * How many years apart the provider's listing and TMDB are, or null when
 * either side doesn't state one.
 */
function yearDistance(candidateYear?: string | null, targetYear?: string | null): number | null {
  const candidate = Number.parseInt(candidateYear ?? "", 10);
  const target = Number.parseInt(targetYear ?? "", 10);
  if (!Number.isFinite(candidate) || !Number.isFinite(target)) return null;
  return Math.abs(candidate - target);
}

/**
 * Turkish providers date a film by its LOCAL release, which routinely lands in
 * the next calendar year (Dune: Part Two is 2024 on TMDB and 2023 on HDFilm).
 * One year apart is the same film; anything wider is a different one —
 * remakes, sequels and the Dune 1984/2021 pair are all far outside this.
 *
 * A near-miss year is still worse than an exact one: the scoring below keeps
 * the +50 exact-year boost, so when both listings exist the exact match wins.
 */
const NEAR_YEAR_TOLERANCE = 1;

function isYearIncompatible(candidateYear?: string | null, targetYear?: string | null): boolean {
  const distance = yearDistance(candidateYear, targetYear);
  return distance !== null && distance > NEAR_YEAR_TOLERANCE;
}

/**
 * Score an HDFilm search result against the target title + year.
 *
 * HDFilm titles often use the format "Turkish Title - English Title".
 * We split on " - " and score each part independently, taking the best.
 * The year from the structured <span class="year"> is used for disambiguation.
 */
function scoreHdFilmResult(result: SearchResult, target: string, targetYear?: string | null): number {
  const titleVariants = splitDualTitle(result.title);
  // Also try the full extracted text as a last-resort variant
  const allVariants = [...titleVariants, result.text];

  let bestScore = 0;
  for (const variant of allVariants) {
    const s = scoreMatch(variant, target);
    if (s > bestScore) bestScore = s;
  }

  // Year handling: year match is a TIE-BREAKER for already-strong title matches,
  // never a LIFTER for weak ones.
  //
  // Concrete bug this prevents: target "Fury" (2014). HDFilm has "Aşkın Dansı -
  // Cuban Fury" (2014). scoreMatch returns 40 for the substring overlap. A
  // naive +50 year boost lifts that to 90 — above the 50-point filter cutoff —
  // and "Cuban Fury" wins, even though the real Fury (2014) only exists on
  // Dizipal. By gating the boost on bestScore >= 60 (i.e. at least a clean
  // prefix or exact match), substring-only results stay weak, HDFilm returns
  // null for searches whose title isn't actually present, and the Dizipal
  // fallback kicks in correctly.
  if (targetYear && result.resultYear) {
    const distance = yearDistance(result.resultYear, targetYear);
    if (distance === 0) {
      if (bestScore >= 60) {
        bestScore += 50; // strong title + correct year → near-certain match
      }
      // bestScore < 60 → no boost. Substring-only matches stay strictly below
      // the findBestHdFilmMatch 50-point cutoff so they can't beat the real
      // match on another provider just because the year coincides.
    } else if (distance !== null && distance <= NEAR_YEAR_TOLERANCE) {
      // Off by one — almost always the local release date, not a different
      // film. Nudge it below an exact-year rival without sinking it under the
      // 50-point cutoff.
      bestScore -= 10;
    } else if (bestScore >= 80) {
      // High title match but WRONG year — penalize heavily so year-matching
      // results always win when both exist.
      bestScore -= 40;
    } else if (bestScore >= 50) {
      // Medium title match with wrong year — moderate penalty.
      bestScore -= 20;
    }
  }

  return bestScore;
}

function scoreDizipalResult(result: SearchResult, target: string, targetYear?: string | null): number {
  const titleVariants = splitDualTitle(result.title);

  let bestScore = 0;
  for (const variant of titleVariants) {
    const score = scoreStrictDizipalTitle(variant, target);
    if (score > bestScore) bestScore = score;
  }

  if (bestScore === 0 && !isShortOrAcronymTitle(target)) {
    bestScore = scoreStrictDizipalTitle(result.text, target);
  }

  if (bestScore === 0) return 0;

  if (targetYear && result.resultYear) {
    const distance = yearDistance(result.resultYear, targetYear);
    if (distance === 0) {
      bestScore += 50;
    } else if (distance !== null && distance <= NEAR_YEAR_TOLERANCE) {
      // See NEAR_YEAR_TOLERANCE: the local release year, not a different film.
      // The penalty has to stay small — Dizipal's own cutoff is 80.
      bestScore -= 10;
    } else if (bestScore >= 80) {
      bestScore -= 55;
    } else if (bestScore >= 50) {
      bestScore -= 30;
    }
  }

  return Math.max(0, bestScore);
}

/**
 * Find the single best HDFilm match for the given title + year.
 * Returns the URL of the best match, or null if nothing relevant is found.
 *
 * Strategy:
 *  - Score every result using structured title parsing (Turkish-English split)
 *  - Year match gives +50, year mismatch on close titles gives -40
 *  - Return only the #1 result — no array, no fallback to wrong movies
 */
async function findBestHdFilmMatch(title: string, castNames: string[], year?: string | null, originalTitle?: string): Promise<MatchResult | null> {
  const { queries, bareTitleCount } = generateSearchQueries(title, year, originalTitle);
  const allResults = new Map<string, SearchResult>();

  for (let qi = 0; qi < queries.length; qi++) {
    const results = await queryHdFilm(queries[qi]);
    for (const result of results) {
      const absoluteHref = toAbsoluteUrl(getHdfilmBaseUrl(), result.href);
      if (absoluteHref && !allResults.has(absoluteHref)) {
        allResults.set(absoluteHref, { ...result, href: absoluteHref });
      }
    }

    const bestSoFar = Math.max(0, ...[...allResults.values()].map(r => {
      const s1 = scoreHdFilmResult(r, title, year);
      const s2 = originalTitle ? scoreHdFilmResult(r, originalTitle, year) : 0;
      return Math.max(s1, s2);
    }));
    if (bestSoFar >= 120) break;
    if (shouldStopSearchingAfterEmptyQueries(qi, allResults.size, bareTitleCount)) break;
    // Hard budget. It is a FLOOR of five rounds, raised when the title has more
    // than five distinct spellings, so the bare-name sweep can never be cut off
    // half-way through (see generateSearchQueries).
    if (qi + 1 >= Math.max(SEARCH_QUERY_BUDGET, bareTitleCount)) break;
  }

  if (allResults.size === 0) return null;

  const scored = [...allResults.entries()]
    .map(([href, result]) => ({
      href,
      titleScore: Math.max(
        scoreHdFilmResult(result, title, year),
        originalTitle ? scoreHdFilmResult(result, originalTitle, year) : 0
      ),
      resultYear: result.resultYear,
      qualityWarning: detectQualityWarning(result)
    }))
    .filter((entry) => {
      if (entry.titleScore < 50) return false;
      // Hard year gate. The soft -40 penalty in scoreHdFilmResult can still
      // leave a wrong-year exact-title page above the 50 cutoff (e.g. Dune
      // 1984's page title "Dune: Çöl Gezegeni  - Dune 1984" contains the
      // 2021 Turkish title "Dune: Çöl Gezegeni" verbatim → variant score
      // 100, year mismatch → 60, passes — and that movie then plays even
      // though the user clicked the 2021 poster). When we know both years and
      // they disagree by more than NEAR_YEAR_TOLERANCE, the candidate is the
      // wrong movie. Reject it outright so the resolver falls through to
      // Dizipal / direct.
      if (isYearIncompatible(entry.resultYear, year)) return false;
      return true;
    })
    .sort((a, b) => b.titleScore - a.titleScore);

  if (scored.length === 0) return null;

  // If ambiguous (no clear winner by title+year), use cast to pick between top candidates
  if (scored.length > 1 && scored[0].titleScore < 120 && castNames.length > 0) {
    const top3 = scored.slice(0, 3);
    const withCast = await Promise.all(top3.map(async c => ({
      href: c.href,
      qualityWarning: c.qualityWarning,
      totalScore: c.titleScore * 10 + await verifyCast(c.href, castNames)
    })));
    withCast.sort((a, b) => b.totalScore - a.totalScore);
    return { url: withCast[0].href, qualityWarning: withCast[0].qualityWarning };
  }

  return { url: scored[0].href, qualityWarning: scored[0].qualityWarning };
}

type VideoCheck = {
  available: boolean;
  /** Why not, for telemetry: the page could not be read, or it carries no player. */
  reason?: "no_page" | "no_player";
  qualityWarning?: string;
  nativeFallback?: DizipalStreamInfo | null;
};

async function checkVideoAvailability(pageUrl: string): Promise<VideoCheck> {
  try {
    const response = await hdFilmGet<string>(pageUrl, {
      timeout: 6000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: getHdfilmReferer()
      }
    });

    const html = response.data;
    const hasRapidrame = /rapidrame/i.test(html);
    const hasAlternativeLink = /alternative-link|class=["']server|data-link|data-video/i.test(html);
    const hasPlayerIframe = /iframe[^>]+src=[^>]+(rplayer|vidmoly|closeload|fastplayer|filemoon|voe|streamwish|dood|mixdrop|streamtape)/i.test(html);

    const available = hasRapidrame || hasAlternativeLink || hasPlayerIframe || html.includes('kePlayerTitle');
    if (!available) return { available: false, reason: "no_player" };

    // Attempt native extraction whenever the page carries a trusted HDFilm
    // embed iframe — NOT only when the literal "rapidrame" string is present.
    // Many titles (e.g. "Obsession") embed hdfilmcehennemi.mobi/video/embed/…
    // without that word yet still decode to a native HLS stream via the same
    // Rapidrame decoder. Gating on the literal string sent those titles to the
    // WebView player even though native playback was fully available.
    // extractHdFilmEmbedUrl is a pure regex on the already-fetched HTML, and
    // resolveHdFilmNativeFallback returns null cleanly when nothing decodes, so
    // pages with no real native stream still fall through to the WebView path.
    const hasExtractableEmbed = extractHdFilmEmbedUrl(html, pageUrl) !== null;
    const nativeFallback = (hasRapidrame || hasExtractableEmbed || readHdFilmSourceButtons(html).length > 0)
      ? await getCachedHdFilmNativeFallback(pageUrl, html)
      : null;

    // Check server/source buttons for low-quality markers (CAM Sürüm, TS, etc.)
    const linkButtons = html.match(/<button[^>]*class=["'][^"']*alternative-link[^"']*["'][^>]*>[\s\S]*?<\/button>/gi) || [];
    if (linkButtons.length > 0) {
      const allCam = linkButtons.every(btn => {
        const text = btn.replace(/<[^>]+>/g, " ").toLowerCase();
        return /\b(cam|hdcam|ts|telesync|screener)\b/.test(text);
      });
      if (allCam) {
        // Extract the specific marker from the first button for the warning message
        const firstText = (linkButtons[0] ?? "").replace(/<[^>]+>/g, " ").toLowerCase();
        const markerMatch = firstText.match(/\b(cam|hdcam|ts|telesync|screener)\b/);
        return { available: true, qualityWarning: markerMatch ? markerMatch[1].toUpperCase() : "CAM", nativeFallback };
      }
    }

    return { available: true, nativeFallback };
  } catch {
    return { available: false, reason: "no_page" };
  }
}

function matchesSeriesEpisodeUrl(url: string, seasonNumber: number, episodeNumber: number): boolean {
  const normalized = url.toLowerCase();
  
  const seasonRegex = new RegExp(`(sezon[/-]?${seasonNumber}\\b|\\b${seasonNumber}[/-]?sezon|\\bs${seasonNumber}\\b)`, 'i');
  const episodeRegex = new RegExp(`(bolum[/-]?${episodeNumber}\\b|\\b${episodeNumber}[/-]?bolum|\\be${episodeNumber}\\b|ep[/-]?${episodeNumber}\\b)`, 'i');

  return seasonRegex.test(normalized) && episodeRegex.test(normalized);
}

function buildHdFilmResult(pageUrl: string, qualityWarning?: string, nativeFallback?: DizipalStreamInfo | null): WebPlayerResult {
  // If the decoder produced a real stream URL, ALWAYS go native.
  //
  // Why: the WebView path is structurally fragile across Android skins. It
  // requires our injected JS to win a race against the provider's pre-roll ad
  // overlay — heuristic click-through that's been observed to fail on HyperOS
  // (POCO F7) and similar non-stock Androids, leaving the user with a black
  // screen and an unclickable "Skip in 10s" prompt. Native expo-video has no
  // pre-rolls, no overlays, and no per-OS DOM/JS timing quirks, so this is the
  // only way to get deterministic playback on every device.
  //
  // The previous `preferNative` heuristic (disguised-.jpg HLS segments only) is
  // kept on `DizipalStreamInfo` for telemetry/diagnostics but no longer gates
  // playback. expo-video plays both proper master playlists AND the disguised
  // shape correctly.
  if (nativeFallback?.streamUrl) {
    return {
      url: nativeFallback.streamUrl,
      source: "direct",
      streamUrl: nativeFallback.streamUrl,
      streamType: nativeFallback.streamType,
      poster: nativeFallback.poster,
      referer: nativeFallback.referer,
      embedUrl: nativeFallback.referer,
      subtitles: nativeFallback.subtitles,
      // Marks the stream as HDFilm-derived: if it fails at runtime (broken
      // segment, expired token, regional block) PlayerScreen asks the other
      // providers for a native stream instead.
      webViewFallbackUrl: pageUrl,
      qualityWarning
    };
  }

  // Decoder couldn't extract a stream. The page result has no `streamUrl`, and
  // the resolver treats that as "HDFilm has nothing playable" — it never hands
  // the provider's own page player to the user.
  return {
    url: pageUrl,
    source: "hdfilm",
    qualityWarning
  };
}

async function findSeriesEpisodeUrl(
  seriesPageUrl: string,
  seasonNumber: number,
  episodeNumber: number
): Promise<string | null> {
  if (matchesSeriesEpisodeUrl(seriesPageUrl, seasonNumber, episodeNumber)) {
    return seriesPageUrl;
  }

  try {
    const response = await hdFilmGet<string>(seriesPageUrl, {
      timeout: 6000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: getHdfilmReferer()
      }
    });

    const hrefs = extractHrefs(response.data);
    const episodeUrls = Array.from(
      new Set(
        hrefs.map((href) => toAbsoluteUrl(seriesPageUrl, href))
          .filter((href): href is string => Boolean(href))
      )
    );

    const directMatch = episodeUrls.find((href) => matchesSeriesEpisodeUrl(href, seasonNumber, episodeNumber));
    if (directMatch) return directMatch;
    
    return episodeUrls.find(href => {
        const parts = href.split('/').filter(Boolean);
        const lastPart = parts[parts.length - 1] || "";
        return matchesSeriesEpisodeUrl(lastPart, seasonNumber, episodeNumber);
    }) ?? null;

  } catch (e: any) {
    debugLog(`[WebPlayer] Error fetching series page: ${seriesPageUrl}`, e?.message || String(e));
    return null;
  }
}

async function queryDizipal(query: string, mediaType: "movie" | "tv"): Promise<SearchResult[]> {
  try {
    const response = await dizipalGet<DizipalSearchResponse>(`${getDizipalBaseUrl()}/ajax-search`, {
      timeout: 6000,
      params: { q: query },
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest",
        Referer: getDizipalReferer()
      }
    });

    // Self-heal: if Dizipal redirected us to a new domain, pin it so the
    // rest of this session (and the next cold start, via AsyncStorage) skip
    // the 1s-per-hop chain. Costs nothing on the happy path.
    recordObservedBaseUrl("dizipal", getResponseFinalOrigin(response));

    const rawResults = Array.isArray(response.data?.results) ? response.data.results : [];
    if (!response.data?.success || rawResults.length === 0) {
      return [];
    }

    return rawResults
      .filter((result) => {
        const type = (result.type ?? "").toLowerCase();
        return mediaType === "movie" ? type.includes("film") : type.includes("dizi");
      })
      .map((result) => ({
        href: result.url ?? "",
        text: `${result.title ?? ""} ${result.year ?? ""}`.trim().toLowerCase(),
        title: result.title ?? "",
        resultYear: result.year ? String(result.year) : ""
      }))
      .filter((result) => result.href.length > 0);
  } catch {
    return [];
  }
}

/**
 * Slugify a title the way Dizipal builds its page URLs: lowercase, fold the
 * Turkish dotless-i, strip diacritics, and collapse every non-alphanumeric run
 * to a single dash (e.g. "From" → "from", "Alcatraz'dan Kaçış" → "alcatrazdan-kacis").
 */
export function slugifyForDizipal(title: string): string {
  return foldTurkishDotlessI(title.toLowerCase())
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    // Apostrophes are removed (not dashed) — Dizipal slugs "Alcatraz'dan" as
    // "alcatrazdan" and "Don't" as "dont", matching how it drops them entirely.
    .replace(/['’‘`´]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Extract the production year from a Dizipal title page. Deliberately
 * conservative: only structured spots count — JSON-LD release dates, a
 * year/yıl-classed element, the "Yapım Yılı" label, or a "(YYYY)" suffix in
 * the page/og title. A bare 4-digit number anywhere in the HTML is NOT
 * trusted. Returns null when nothing reliable is found so callers can decide
 * how to fail.
 */
export function extractDizipalPageYear(html: string): string | null {
  if (!html) return null;

  // A string date or, since 2026-10, a bare number (`"datePublished":2024`).
  const jsonLd = html.match(
    /"(?:datePublished|dateCreated|releaseDate|startDate)"\s*:\s*"?((?:19|20)\d{2})/i
  );
  if (jsonLd?.[1]) return jsonLd[1];

  const yearNode = html.match(
    /class=["'][^"']*\b(?:year|yil)\b[^"']*["'][^>]*>\s*((?:19|20)\d{2})\b/i
  );
  if (yearNode?.[1]) return yearNode[1];

  // Label and value may sit in adjacent tags (<td>Yapım Yılı</td><td>1984</td>),
  // so the gap may cross tag boundaries — but stays short to keep the match local.
  const yapimYili = html.match(/yap[ıi]m\s*y[ıi]l[ıi][^0-9]{0,60}?((?:19|20)\d{2})\b/i);
  if (yapimYili?.[1]) return yapimYili[1];

  const titleTag = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  const ogTitle = html.match(/property=["']og:title["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? "";
  for (const candidate of [titleTag, ogTitle]) {
    const inParens = candidate.match(/\(((?:19|20)\d{2})\)/);
    if (inParens?.[1]) return inParens[1];
  }

  return null;
}

/**
 * Dizipal's `/ajax-search` caps at ~10 fuzzy results and buries short
 * common-word titles: e.g. searching "from" returns "Notes from the Last Row",
 * "Agent From Above", … but never the actual series "From", even though its
 * page exists at `/dizi/from`. When the normal search finds nothing, hit the
 * deterministic slug URL directly. Gated on HTTP 200 (Dizipal returns a real
 * 404 for missing pages) plus the same title-compatibility check the search
 * path uses, so a wrong slug fails closed rather than mismatching.
 *
 * Year disambiguation: Dizipal hosts same-title remakes at year-suffixed
 * slugs (extractDizipalTitleFromUrl strips a `-YYYY` suffix for exactly this
 * reason), so when the target year is known we probe `slug-year` first — a
 * hit there is year-verified by construction. A plain-slug movie hit is then
 * checked against the year printed on the page itself: /film/dune can be
 * Dune 1984 while the user tapped the 2021 poster, and title compatibility
 * alone can't tell them apart. TV keeps failing open on an unreadable page
 * year (regional premiere years drift), which preserves the "From" fix.
 */
async function probeDizipalDirectSlug(
  title: string,
  mediaType: "movie" | "tv",
  year?: string | null,
  originalTitle?: string,
): Promise<MatchResult | null> {
  const kind = mediaType === "movie" ? "film" : "dizi";
  const base = getDizipalBaseUrl();
  const baseSlugs = [title, originalTitle]
    .filter((value): value is string => Boolean(value))
    .map((value) => slugifyForDizipal(value))
    .filter((slug) => slug.length > 0);
  const slugs = Array.from(
    new Set(baseSlugs.flatMap((slug) => (year ? [`${slug}-${year}`, slug] : [slug])))
  );

  for (const slug of slugs) {
    const url = `${base}/${kind}/${slug}`;
    try {
      // A film page is a watch page, behind the verification gate since
      // 2026-10-13, so it is read the way playback reads it. A missing page is
      // a 404 there, which reads as null.
      const page = await fetchDizipalPlayerPage(url);
      if (!page) continue;

      if (!isDizipalUrlTitleCompatible(url, title, originalTitle)) continue;

      const isYearVerifiedSlug = Boolean(year) && slug.endsWith(`-${year}`);
      const pageYear = isYearVerifiedSlug
        ? year ?? null
        : extractDizipalPageYear(page.html);
      if (isYearIncompatible(pageYear, year)) {
        debugLog(
          `[WebPlayer] Dizipal direct-slug ${url} is year ${pageYear}, wanted ${year} — rejected`
        );
        continue;
      }
      // Movies with a known target year must positively confirm the page year:
      // same-title remakes share the plain slug, so an unreadable year is not
      // safe to play. (TV stays fail-open — see doc comment.)
      if (mediaType === "movie" && year && !pageYear) {
        debugLog(
          `[WebPlayer] Dizipal direct-slug ${url} has no readable year, wanted ${year} — rejected`
        );
        continue;
      }

      debugLog(`[WebPlayer] Dizipal direct-slug hit ${url} for "${title}"`);
      return { url, title, resultYear: pageYear ?? "" };
    } catch (error) {
      // Missing page (404) or network error — try the next slug candidate.
      noteProviderFailure(error);
    }
  }
  return null;
}

/**
 * Dizipal's `/ajax-search` answers an EMPTY body to any query with a letter
 * outside ASCII (checked 2026-10-16: "Çöl Gezegeni" → nothing, "Gezegeni" →
 * Dune: Çöl Gezegeni Bölüm İki), so every Turkish-title search came back
 * empty, and Dune: Part Two, listed only under its Turkish title, could not
 * be found. Its matching is a substring match on the listed title, so
 * folding "Çöl" to "Col" does not help. Ask for the longest run of words the
 * query already spells in ASCII instead; scoring then ranks the results
 * against the full title. Null when no run is worth asking for.
 */
const NOT_PRINTABLE_ASCII = /[^ -~]/;

function toDizipalSearchQuery(query: string): string | null {
  if (!NOT_PRINTABLE_ASCII.test(query)) return query;
  let best = "";
  let run: string[] = [];
  const flush = () => {
    const phrase = run.join(" ").replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
    if (phrase.replace(/[^a-z0-9]/gi, "").length > best.replace(/[^a-z0-9]/gi, "").length) best = phrase;
    run = [];
  };
  for (const word of query.split(/\s+/)) {
    if (word && !NOT_PRINTABLE_ASCII.test(word)) run.push(word);
    else flush();
  }
  flush();
  return best.replace(/[^a-z]/gi, "").length >= 3 ? best : null;
}

async function searchDizipal(title: string, mediaType: "movie" | "tv", year?: string | null, originalTitle?: string): Promise<MatchResult | null> {
  const safeOriginalTitle = isAlternateTitleSafeForDizipal(title, originalTitle) ? originalTitle : undefined;
  const generated = generateSearchQueries(title, year, safeOriginalTitle);
  const queries = Array.from(
    new Set(generated.queries.map(toDizipalSearchQuery).filter((query): query is string => Boolean(query)))
  );
  const { bareTitleCount } = generated;
  const allResults = new Map<string, SearchResult>();

  for (let qi = 0; qi < queries.length; qi++) {
    const results = await queryDizipal(queries[qi], mediaType);
    for (const result of results) {
      if (result.href && !allResults.has(result.href)) {
        allResults.set(result.href, result);
      }
    }

    // Early exit if we already have a strong match
    const bestSoFar = Math.max(0, ...[...allResults.values()].map(r => {
      const s1 = scoreDizipalResult(r, title, year);
      const s2 = safeOriginalTitle ? scoreDizipalResult(r, safeOriginalTitle, year) : 0;
      return Math.max(s1, s2);
    }));
    if (bestSoFar >= 120) break;
    if (shouldStopSearchingAfterEmptyQueries(qi, allResults.size, bareTitleCount)) break;
    // Hard budget. It is a FLOOR of five rounds, raised when the title has more
    // than five distinct spellings, so the bare-name sweep can never be cut off
    // half-way through (see generateSearchQueries).
    if (qi + 1 >= Math.max(SEARCH_QUERY_BUDGET, bareTitleCount)) break;
  }

  if (allResults.size === 0) {
    return probeDizipalDirectSlug(title, mediaType, year, safeOriginalTitle);
  }

  const scored = [...allResults.entries()]
    .map(([href, result]) => ({
      href,
      score: Math.max(
        scoreDizipalResult(result, title, year),
        safeOriginalTitle ? scoreDizipalResult(result, safeOriginalTitle, year) : 0
      ),
      title: result.title,
      resultYear: result.resultYear,
      qualityWarning: detectQualityWarning(result)
    }))
    .filter((entry) => {
      if (entry.score < 80) return false;
      // Same hard year gate as HDFilm: if the user clicked a specific
      // year's poster (e.g. Dune 2021), never substitute a same-title
      // different-year movie (Dune 1984) just because the title scored
      // high enough after the -55 penalty.
      if (isYearIncompatible(entry.resultYear, year)) return false;
      return isDizipalUrlTitleCompatible(entry.href, title, safeOriginalTitle, entry.title);
    })
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    // Fuzzy search returned candidates but none matched (e.g. short
    // common-word titles like "From" drowned out by "…from…" results).
    return probeDizipalDirectSlug(title, mediaType, year, safeOriginalTitle);
  }
  return {
    url: scored[0].href,
    qualityWarning: scored[0].qualityWarning,
    title: scored[0].title,
    resultYear: scored[0].resultYear,
    score: scored[0].score
  };
}

/**
 * An HTML attribute value as written in markup → the string the DOM exposes.
 * Since 2026-09-18 Dizipal's `data-cfg` is a JSON object serialised with
 * `&quot;` entities; `dataset.cfg` in the browser decodes them, so the site's
 * own POST carries real quotes. Sending the raw markup gets "Invalid config".
 */
function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&#x0*22;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&"); // last, so "&amp;quot;" does not double-decode
}

function extractDizipalCfg(html: string): string | null {
  const match = html.match(/id=["']videoContainer["'][^>]*data-cfg=["']([^"']+)["']/i);
  const raw = match?.[1] ?? html.match(/data-cfg=["']([^"']+)["']/i)?.[1] ?? null;
  return raw ? decodeHtmlAttribute(raw) : null;
}

function normalizeDizipalEmbedUrl(embedUrl: string, pageUrl: string, baseUrl: string): string | null {
  const trimmed = (embedUrl ?? "").trim();
  if (!trimmed) return null;

  return (
    toAbsoluteUrl(pageUrl, trimmed) ??
    toAbsoluteUrl(baseUrl, trimmed) ??
    toAbsoluteUrl(getDizipalBaseUrl(), trimmed)
  );
}

function extractDizipalTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url, getDizipalBaseUrl());
    const segments = parsed.pathname.split("/").filter(Boolean);
    const rawSlug = segments[segments.length - 1] ?? "";
    const cleanedSlug = decodeURIComponent(rawSlug)
      .replace(/-\d+-sezon-\d+-bolum$/i, "")
      .replace(/-\d{4}$/i, "")
      .replace(/-(?:turkce-dublaj|turkce-altyazili|altyazili|dublaj|izle)$/i, "")
      .replace(/-/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    return cleanedSlug;
  } catch {
    return "";
  }
}

/**
 * `listedTitle` is the title Dizipal's own search row gave the page. Its slugs
 * abbreviate ("John Wick: Chapter 3 - Parabellum" lives at
 * /film/john-wick-3-parabellum, 2026-10-28), so a slug alone rejected the right
 * page; a row that names the title exactly vouches for it.
 */
function isDizipalUrlTitleCompatible(
  url: string,
  title: string,
  originalTitle?: string,
  listedTitle?: string,
): boolean {
  if (listedTitle) {
    const targets = [title, ...(isAlternateTitleSafeForDizipal(title, originalTitle) ? [originalTitle ?? ""] : [])];
    const listed = splitDualTitle(listedTitle);
    if (listed.some((variant) => targets.some((target) => hasStrictTitleIdentity(variant, target)))) return true;
  }

  const slugTitle = extractDizipalTitleFromUrl(url);
  if (!slugTitle) return false;

  if (hasStrictTitleIdentity(slugTitle, title)) return true;

  if (isAlternateTitleSafeForDizipal(title, originalTitle)) {
    return hasStrictTitleIdentity(slugTitle, originalTitle ?? "");
  }

  if (isShortOrAcronymTitle(title)) return false;

  const titleScore = scoreStrictDizipalTitle(slugTitle, title);
  const originalScore = originalTitle ? scoreStrictDizipalTitle(slugTitle, originalTitle) : 0;

  return Math.max(titleScore, originalScore) >= 80;
}

async function fetchDizipalPageHtml(pageUrl: string): Promise<string | null> {
  try {
    const response = await dizipalGet<string>(pageUrl, {
      timeout: 7000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: getDizipalReferer()
      }
    });

    recordObservedBaseUrl("dizipal", getResponseFinalOrigin(response));

    return response.data;
  } catch {
    return null;
  }
}

type SubtitleTrack = {
  url: string;
  label: string;
  lang: string;
};

type DizipalStreamInfo = {
  streamUrl: string;
  streamType: string;
  poster: string;
  referer: string;
  subtitles: SubtitleTrack[];
  preferNative?: boolean;
};

const HDFILM_NATIVE_FALLBACK_CACHE_LIMIT = 80;
/**
 * A decoded HDFilm stream is remembered per page so a second look at the same
 * title (the detail page's check, then Watch) costs nothing. Not for long: the
 * link is signed and short-lived, and a remembered one that had gone bad was
 * handed back to every retry for as long as the app stayed open — the player's
 * own re-resolve came back in 0.1s with the link that had just failed.
 */
const HDFILM_NATIVE_FALLBACK_CACHE_TTL_MS = 10 * 60_000;
const hdfilmNativeFallbackCache = new Map<string, { task: Promise<DizipalStreamInfo | null>; storedAt: number }>();

/**
 * Drop what is remembered about a result's stream, so the next resolve asks the
 * provider again. The player calls this before re-resolving a stream that
 * failed or froze.
 */
export function forgetResolvedStream(result: WebPlayerResult | null | undefined): void {
  if (result?.webViewFallbackUrl) hdfilmNativeFallbackCache.delete(result.webViewFallbackUrl);
}

function getStreamTypeFromUrl(url: string): string {
  return /\.m3u8(?:[?#].*)?$/i.test(url) ? "m3u8" : "mp4";
}

function isDirectStreamUrl(url: string): boolean {
  return /\.(?:m3u8|mp4)(?:[?#].*)?$/i.test(url);
}

function isTrustedHdFilmEmbedUrl(url: string): boolean {
  return /rapidrame|hdfilmcehennemi\.mobi|rplayer|vidmoly|closeload|fastplayer|filemoon|voe|streamwish|dood|mixdrop|streamtape/i.test(url);
}

function getCachedHdFilmNativeFallback(pageUrl: string, pageHtml: string) {
  const cacheKey = pageUrl;
  const cached = hdfilmNativeFallbackCache.get(cacheKey);
  if (cached && Date.now() - cached.storedAt < HDFILM_NATIVE_FALLBACK_CACHE_TTL_MS) return cached.task;

  const task = resolveHdFilmNativeFallback(pageUrl, pageHtml);
  // Re-inserted, so the map's order stays oldest-first for the size cap below.
  hdfilmNativeFallbackCache.delete(cacheKey);
  hdfilmNativeFallbackCache.set(cacheKey, { task, storedAt: Date.now() });
  // Only a success is worth remembering. A miss (embed unreachable, decoder
  // rotated) memoised for the whole session made the resolver's own retry and
  // every manual Retry return the same cached null instantly.
  void task.then(
    (stream) => {
      if (!stream && hdfilmNativeFallbackCache.get(cacheKey)?.task === task) hdfilmNativeFallbackCache.delete(cacheKey);
    },
    () => {
      if (hdfilmNativeFallbackCache.get(cacheKey)?.task === task) hdfilmNativeFallbackCache.delete(cacheKey);
    }
  );

  if (hdfilmNativeFallbackCache.size > HDFILM_NATIVE_FALLBACK_CACHE_LIMIT) {
    const oldestKey = hdfilmNativeFallbackCache.keys().next().value;
    if (oldestKey) hdfilmNativeFallbackCache.delete(oldestKey);
  }

  return task;
}

function rot13(value: string): string {
  return caesarShift(value, 13);
}

/**
 * Final byte de-scramble shared by every Rapidrame obfuscation scheme:
 * each char is shifted back by `<modConstant> % (i + 5)`.
 *
 * The provider rotates `modConstant` inside the inline `dc_*()` helper on the
 * embed page (observed: 399756995 → 112511818). We parse the live value from
 * the embed HTML at runtime (see parseRapidrameUnmixConstant) so a rotation of
 * just this number can no longer break playback; the known values below are
 * fallbacks for the rare case the parse misses.
 */
const KNOWN_RAPIDRAME_UNMIX_CONSTANTS = [3708627584, 112511818, 399756995];
// The `(i + N)` divisor offset inside the unmix loop. The provider rotated it
// from 5 to 10; both are tried so an embed on either scheme still decodes.
const KNOWN_RAPIDRAME_UNMIX_OFFSETS = [10, 5];

type RapidrameUnmixParams = { constant: number; offset: number };

function unmixRapidrameBytes(
  value: string,
  modConstant = KNOWN_RAPIDRAME_UNMIX_CONSTANTS[0],
  offset = KNOWN_RAPIDRAME_UNMIX_OFFSETS[0]
): string {
  let unmix = "";
  for (let index = 0; index < value.length; index += 1) {
    const nextCode = (value.charCodeAt(index) - (modConstant % (index + offset)) + 256) % 256;
    unmix += String.fromCharCode(nextCode);
  }
  return unmix;
}

/**
 * Read the unmix constant AND the divisor offset straight out of the embed
 * page's `dc_*()` body, e.g. `charCode - (3708627584 % (i + 10))`. Both numbers
 * are rotated by the provider (offset seen: 5 → 10), so we parse whatever is
 * live. Returns null when the shape changed enough that the numbers aren't
 * where we expect — the caller then falls back to the known values.
 */
function parseRapidrameUnmixConstant(embedHtml: string): RapidrameUnmixParams | null {
  const match = embedHtml.match(/(\d{6,})\s*%\s*\(\s*[A-Za-z_$][\w$]*\s*\+\s*(\d+)\s*\)/);
  if (!match) return null;
  const constant = Number(match[1]);
  const offset = Number(match[2]);
  if (!Number.isSafeInteger(constant) || constant <= 0) return null;
  if (!Number.isSafeInteger(offset) || offset <= 0) return null;
  return { constant, offset };
}

/**
 * Pre-`unmix` transforms for the Rapidrame `s_*` source array, newest first.
 *
 * Rapidrame periodically rotates the obfuscation that wraps the stream URL
 * (the inline `dc_*()` helper on the embed page). We don't control that page,
 * so instead of hardcoding a single scheme we try each KNOWN scheme and let
 * the caller keep the first candidate that decodes to a real http(s) URL.
 *
 *  - "double-base64" (current): join → reverse → base64 → base64 → unmix
 *  - "rot13-legacy"  (older):   join → base64 → rot13 → reverse → unmix
 *
 * If the provider flips between these, playback keeps working with no release.
 */
const RAPIDRAME_PRE_UNMIX_TRANSFORMS: Array<(joined: string) => string> = [
  // Current scheme (Aug 2026): reverse → base64 → caesar(+18) → base64.
  // The dc_*() body applies three reverses (net one) before the first base64.
  (joined) => decodeBase64Binary(caesarShift(decodeBase64Binary(reverseString(joined)), 18)),
  (joined) => rot13(decodeBase64Binary(reverseString(joined))), // auto-derived by check-hdfilm-resolver
  (joined) => reverseString(decodeBase64Binary(rot13(joined))), // auto-derived by check-hdfilm-resolver
  (joined) => decodeBase64Binary(rot13(reverseString(joined))), // auto-derived by check-hdfilm-resolver
  // Current scheme — reverse the joined parts, then base64-decode twice.
  (joined) => decodeBase64Binary(decodeBase64Binary(reverseString(joined))),
  // Legacy scheme — base64-decode once, rot13, then reverse.
  (joined) => reverseString(rot13(decodeBase64Binary(joined)))
];

/**
 * Decode the Rapidrame `s_*` parts array into the underlying stream URL.
 * Returns every scheme's candidate so the caller can pick the valid URL;
 * an unrecognised/garbage decode simply fails the http(s) check upstream.
 *
 * `modConstant` is the value parsed from the live embed page when available.
 * We try it first, then the known constants, so playback survives a rotation
 * of just the unmix number even if the parse fails.
 */
function decodeRapidrameValueCandidates(
  valueParts: string[],
  unmixParams?: RapidrameUnmixParams | null
): string[] {
  const joined = valueParts.join("");
  const constants = Array.from(
    new Set([...(unmixParams ? [unmixParams.constant] : []), ...KNOWN_RAPIDRAME_UNMIX_CONSTANTS])
  );
  const offsets = Array.from(
    new Set([...(unmixParams ? [unmixParams.offset] : []), ...KNOWN_RAPIDRAME_UNMIX_OFFSETS])
  );
  const candidates: string[] = [];
  for (const transform of RAPIDRAME_PRE_UNMIX_TRANSFORMS) {
    let transformed: string;
    try {
      transformed = transform(joined);
    } catch {
      continue;
    }
    for (const constant of constants) {
      for (const offset of offsets) {
        try {
          candidates.push(unmixRapidrameBytes(transformed, constant, offset));
        } catch {
          /* skip this constant/offset pair */
        }
      }
    }
  }
  return candidates;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Index of `var <name>` / `let <name>` / `const <name>`, matched on a whole
 * identifier so `var s_a` is not found inside `var s_abc`.
 */
function findVariableDeclaration(html: string, name: string): number {
  return html.search(new RegExp(`\\b(?:var|let|const)\\s+${escapeRegExp(name)}\\b`));
}

function extractJsonArrayLiteral(value: string): string | null {
  const start = value.indexOf("[");
  if (start === -1) return null;

  let inString = false;
  let escaped = false;
  let depth = 0;

  for (let index = start; index < value.length; index += 1) {
    const char = value[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        return value.slice(start, index + 1);
      }
    }
  }

  return null;
}

/** `text` up to its first `;` outside a string literal (all of it if none). */
function sliceStatement(text: string): string {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === ";") return text.slice(0, index);
  }
  return text;
}

/** The JS string literal starting at `text[start]`, decoded, plus where it ends. */
function readStringLiteral(text: string, start: number): { value: string; end: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char !== quote) continue;
    const inner = text.slice(start + 1, index);
    // JSON covers every escape the provider emits; a single-quoted body only
    // needs its quotes swapped round first.
    const asJson = quote === '"' ? inner : inner.replace(/\\'/g, "'").replace(/"/g, '\\"');
    try {
      return { value: JSON.parse(`"${asJson}"`) as string, end: index + 1 };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The decoder's argument, as string parts. Two call forms are live:
 *   name(["a","b",…])            — array literal (until 2026-09-19)
 *   name("a|b|…".split("|"))     — delimited string (since 2026-09-20)
 * `declarationSnippet` starts at `var <sourceVariable>`; only that statement is
 * read, so an unrelated `[` later in the script (the decoy `hzz2([...])` call,
 * the jwplayer setup) can never be picked up.
 */
function extractRapidrameParts(declarationSnippet: string): string[] | null {
  const statement = sliceStatement(declarationSnippet);
  const open = statement.indexOf("(");
  if (open === -1) return null;

  let cursor = open + 1;
  while (/\s/.test(statement[cursor] ?? "")) cursor += 1;

  let parts: unknown;
  if (statement[cursor] === "[") {
    const literal = extractJsonArrayLiteral(statement.slice(cursor));
    if (!literal) return null;
    try {
      parts = JSON.parse(literal);
    } catch {
      return null;
    }
  } else {
    const literal = readStringLiteral(statement, cursor);
    if (!literal) return null;
    const split = statement.slice(literal.end).match(/^\s*\.\s*split\s*\(\s*/);
    if (!split) return null;
    const separatorStart = literal.end + split[0].length;
    const separator = readStringLiteral(statement, separatorStart);
    if (!separator || !/^\s*\)/.test(statement.slice(separator.end))) return null;
    parts = literal.value.split(separator.value);
  }

  return Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === "string")
    ? parts
    : null;
}

function normalizeExtractedMediaUrl(value: string | null): string | null {
  const normalized = value
    ?.replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .trim();

  return normalized && /^https?:\/\//i.test(normalized) ? normalized : null;
}

function isRapidrameNativeSafeStream(streamUrl: string): boolean {
  return isDirectStreamUrl(streamUrl);
}

/**
 * Inline packer.js (`eval(function(p,a,c,k,e,d){...}(...))`) unpacker.
 *
 * The HDFilmCehennemi /rplayer/ flow wraps its `dc_*()` decoder AND the
 * `var s_* = dc_*([...])` parts assignment inside one of these packed blocks.
 * Without unpacking we can't see the assignment, so `extractRapidrameStreamUrl`
 * fails its regex lookup and the result falls back to the WebView player — which
 * is what kept titles like "Still Alice" / "Unutma Beni" off the native path
 * even after the global decoder scheme was fixed.
 *
 * Returns the original HTML with the FIRST packed block replaced by its
 * expansion. Idempotent / safe to call on HTML with no packed block.
 */
/** The value of a single-quoted JS string literal's body. */
function unescapeJsStringLiteral(body: string): string {
  return body.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g, (_, escape: string) => {
    if (escape.length > 1) return String.fromCharCode(parseInt(escape.slice(1), 16));
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" } as Record<string, string>)[escape] ?? escape;
  });
}

function tryUnpackInlinePackerJs(html: string): string {
  const match = html.match(/eval\(function\(p,a,c,k,e,(?:d|r)\)\{[\s\S]*?\}\('((?:[^'\\]|\\.)*?)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*?)'\.split\('\|'\)/);
  if (!match) return html;

  const [fullEvalPrefix, payload, baseStr, , wordsStr] = match;
  const base = parseInt(baseStr, 10);
  if (!Number.isFinite(base) || base < 2 || base > 62) return html;

  const words = unescapeJsStringLiteral(wordsStr).split("|");
  const digits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

  function fromBase(token: string): number {
    let n = 0;
    for (const ch of token) {
      const v = digits.indexOf(ch);
      if (v < 0 || v >= base) return -1;
      n = n * base + v;
    }
    return n;
  }

  // The payload is a JS string literal; the packer works on its VALUE. Left
  // escaped, the /rplayer/ decoder kept its `\'`s and the interpreter bailed
  // on the backslash (2026-10-28).
  const expanded = unescapeJsStringLiteral(payload).replace(/\b\w+\b/g, (token) => {
    const idx = fromBase(token);
    if (idx < 0 || idx >= words.length) return token;
    const word = words[idx];
    return word === "" ? token : word;
  });

  // Replace the full eval(...) call — find its closing paren by scanning from
  // the start of the match. Regex-only matching is fragile around the trailing
  // `{}))` so we walk parentheses to be safe.
  const startIdx = html.indexOf(fullEvalPrefix);
  if (startIdx < 0) return html;
  let depth = 0;
  let endIdx = -1;
  for (let i = startIdx + "eval".length; i < html.length; i += 1) {
    const ch = html[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) { endIdx = i; break; }
    }
  }
  if (endIdx < 0) return html;
  return html.slice(0, startIdx) + expanded + html.slice(endIdx + 1);
}

/**
 * Interpret the live `dc_*()` decoder body instead of matching it to a fixed
 * scheme. HDFilm RANDOMIZES the decoder per request — the reverse count, the
 * Caesar shifts, the de-scramble constants, and (since Aug 2026) the whole
 * de-scramble family all change on every embed fetch — so no static transform
 * list can keep up.
 *
 * The body is plain, un-obfuscated JS. `runRapidrameDecoder` parses and replays
 * it (see rapidrameScript.ts for why that is safe and what subset is allowed).
 * Returns null if the body steps outside that subset, so the caller can fall
 * back to the static schemes.
 */
function decodeRapidrameByInterpretingDcBody(
  embedHtml: string,
  sourceVariable: string,
  valueParts: string[],
  embedUrl?: string
): string | null {
  const assignmentIndex = findVariableDeclaration(embedHtml, sourceVariable);
  if (assignmentIndex === -1) return null;

  // The decoder used to be named `dc_*`; since Sep 2026 it is a random short
  // identifier, so match any callee here and let the `function <name>` lookup
  // below decide whether it is a real local function. A built-in like `atob`
  // simply finds no declaration and falls through to the static schemes.
  const decoderName = embedHtml
    .slice(assignmentIndex, assignmentIndex + 120)
    .match(/=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/)?.[1];
  if (!decoderName) return null;

  return runRapidramePageDecoder(embedHtml, decoderName, valueParts, embedUrl);
}

/** Find the page's own function `decoderName` and run it on the parts. */
function runRapidramePageDecoder(
  embedHtml: string,
  decoderName: string,
  valueParts: string[],
  embedUrl?: string
): string | null {
  const declaration = findRapidramePageFunction(embedHtml, decoderName);
  return declaration ? runRapidrameDecoder(declaration, valueParts, embedUrl) : null;
}

/** The page's own function `name`, as the `function name(…) {…}` text the interpreter parses. */
function findRapidramePageFunction(embedHtml: string, name: string): string | null {
  // `function name(…) {…}` until 2026-09-19; since then usually a function
  // EXPRESSION, `var name = function (…) {…};`, which is rewritten into the
  // declaration form.
  let fnStart = embedHtml.search(new RegExp(`\\bfunction\\s+${escapeRegExp(name)}\\s*\\(`));
  let declarationPrefix = "";
  if (fnStart === -1) {
    const expression = new RegExp(
      `\\b(?:var|let|const)\\s+${escapeRegExp(name)}\\s*=\\s*function\\s*\\(`
    ).exec(embedHtml);
    if (!expression) return null;
    fnStart = embedHtml.indexOf("(", expression.index + expression[0].length - 1);
    declarationPrefix = `function ${name}`;
  }

  const braceStart = embedHtml.indexOf("{", fnStart);
  if (braceStart === -1) return null;

  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < embedHtml.length; i += 1) {
    const ch = embedHtml[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) { braceEnd = i; break; }
    }
  }
  if (braceEnd === -1) return null;

  return declarationPrefix + embedHtml.slice(fnStart, braceEnd + 1);
}

/**
 * The text between a call's parentheses, given the index of its "(". Strings
 * are skipped whole, so a bracket inside a literal does not count. Null when the
 * call never closes.
 */
function readCallArguments(source: string, openParenIndex: number): string | null {
  let depth = 0;
  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i += 1; i < source.length && source[i] !== ch; i += 1) {
        if (source[i] === "\\") i += 1;
      }
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIndex + 1, i);
    }
  }
  return null;
}

/**
 * The inline source of 2026-11: no parts variable any more, the config reads
 *
 *   sources: [{file:(function(){ …guards on a hidden element of the page…
 *                                return hyz("ab~cd~…".split("~")); })()}]
 *
 * with the decoder named afresh per request, written as a declaration or an
 * expression, and its argument a split string on one request and an array
 * literal (`qxj(["PW85","yeE8",…])`) on the next. The guards only check that
 * the page is the player's own document and the decoder is pure, so the call is
 * run as the page wrote it — decoder and argument both — in the interpreter.
 * Null when the config is not of this shape.
 */
function decodeRapidrameInlineSource(embedHtml: string, embedUrl?: string): string | null {
  const wrapper = /sources\s*:\s*\[\s*\{\s*file\s*:\s*\(\s*function\s*\(\s*\)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = wrapper.exec(embedHtml)) !== null) {
    const body = embedHtml.slice(match.index + match[0].length);
    const call = /return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(body);
    if (!call) continue;
    const args = readCallArguments(body, call.index + call[0].length - 1);
    const decoder = findRapidramePageFunction(embedHtml, call[1]);
    if (args === null || !decoder) continue;
    // The interpreter takes a nested function as an expression, not a declaration.
    const decoderExpression = decoder.replace(/^function\s+[A-Za-z_$][A-Za-z0-9_$]*/, "function");
    const decoded = runRapidrameDecoder(
      `function inlineSource() { var ${call[1]} = ${decoderExpression};\nreturn ${call[1]}(${args}); }`,
      [],
      embedUrl
    );
    if (decoded) return decoded;
  }
  return null;
}

/**
 * `embedUrl` is the page the embed was served from. Since 2026-10-22 the
 * decoder keys off `self.location.hostname`, so without it nothing decodes.
 */
function extractRapidrameStreamUrl(embedHtmlInput: string, embedUrl?: string): string | null {
  // Unpack any inline packer.js block first. For the older /video/embed/ flow
  // this is a no-op (no packed block). For the newer /rplayer/ flow it's what
  // makes the `s_* = dc_*(…)` assignment visible to the regex below.
  const embedHtml = tryUnpackInlinePackerJs(embedHtmlInput);
  // The parts variable was `s_*` until Sep 2026 and is a random short
  // identifier since, so match any identifier. A quoted URL (`file: "http…"`)
  // is not an identifier and correctly falls through to the m3u8 scrape.
  // The /rplayer/ page keeps a commented-out `//sources: [{file:atob(file_link)}]`
  // ahead of the live one, so a call is never the variable, and the first
  // candidate actually declared in the page wins.
  const sourceVariable = Array.from(
    embedHtml.matchAll(/sources\s*:\s*\[\s*\{\s*file\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)(?!\s*\()/g),
    (match) => match[1]
  ).find((name) => findVariableDeclaration(embedHtml, name) !== -1);
  if (!sourceVariable) {
    const inline = normalizeExtractedMediaUrl(decodeRapidrameInlineSource(embedHtml, embedUrl));
    return inline ?? normalizeExtractedMediaUrl(extractM3u8FromEmbedHtml(embedHtml));
  }

  const variableIndex = findVariableDeclaration(embedHtml, sourceVariable);
  if (variableIndex === -1) {
    return normalizeExtractedMediaUrl(extractM3u8FromEmbedHtml(embedHtml));
  }

  // Wide enough for the largest parts payload seen in the wild (~6 KB); the
  // statement scanner in extractRapidrameParts stops at the `;` regardless.
  const variableSnippet = embedHtml.slice(variableIndex, variableIndex + 16000);
  const parts = extractRapidrameParts(variableSnippet);
  if (!parts) {
    return normalizeExtractedMediaUrl(extractM3u8FromEmbedHtml(embedHtml));
  }

  // Read the live unmix constant + divisor offset from the dc_*() body so a
  // rotation of just those numbers (the provider's most common change)
  // self-heals without a release.
  const unmixParams = parseRapidrameUnmixConstant(embedHtml);

  try {
    // Primary path: interpret the live dc_*() body (handles the per-request
    // randomized schemes). Falls through to the static schemes on any mismatch.
    const interpreted = decodeRapidrameByInterpretingDcBody(embedHtml, sourceVariable, parts, embedUrl);
    const normalizedInterpreted = interpreted ? normalizeExtractedMediaUrl(interpreted) : null;
    if (normalizedInterpreted) return normalizedInterpreted;

    // Fallback: try every known static Rapidrame scheme and keep the first
    // candidate that normalizes to a real http(s) URL.
    for (const candidate of decodeRapidrameValueCandidates(parts, unmixParams)) {
      const normalized = normalizeExtractedMediaUrl(candidate);
      if (normalized) return normalized;
    }

    // No scheme produced a usable URL — fall back to scraping a plain m3u8.
    return normalizeExtractedMediaUrl(extractM3u8FromEmbedHtml(embedHtml));
  } catch {
    return normalizeExtractedMediaUrl(extractM3u8FromEmbedHtml(embedHtml));
  }
}

function extractHdFilmEmbedUrl(pageHtml: string, pageUrl: string): string | null {
  // Iframe URLs may live on a few different attributes depending on how the
  // page was authored. Some titles (e.g. "Still Alice" / "Unutma Beni") use
  // lazy-loaded iframes where the real URL is on `data-src` and `src` is
  // empty or absent — missing this case sends the user to the WebView player
  // instead of native expo-video, which is the same fragile path that caused
  // the POCO F7 black-screen-on-pre-roll incident.
  const iframeAttrRegexes = [
    /<iframe[^>]+\bsrc=["']([^"']+)["']/i,
    /<iframe[^>]+\bdata-src=["']([^"']+)["']/i,
    /<iframe[^>]+\bdata-lazy-src=["']([^"']+)["']/i
  ];
  for (const regex of iframeAttrRegexes) {
    const match = pageHtml.match(regex);
    if (match?.[1] && /rapidrame|hdfilmcehennemi\.mobi|rplayer|vidmoly|closeload|fastplayer/i.test(match[1])) {
      return toAbsoluteUrl(pageUrl, match[1]);
    }
  }

  const dataVideoMatch = pageHtml.match(/data-(?:video|link|url)=["']([^"']+)["']/i);
  if (dataVideoMatch?.[1] && /rapidrame|hdfilmcehennemi\.mobi|rplayer|vidmoly|closeload|fastplayer/i.test(dataVideoMatch[1])) {
    return toAbsoluteUrl(pageUrl, dataVideoMatch[1]);
  }

  return null;
}

/**
 * The `tracks` captions of a Rapidrame player config. The .mobi embed writes
 * `{"file","kind","label"}` with absolute URLs; the /rplayer/ page writes
 * `{"file","label","language","kind"}` with a root-relative "\/srt\/…" path and
 * \u-escaped labels — so each track object is read field by field.
 */
function extractRapidrameSubtitles(embedHtml: string, embedUrl?: string): SubtitleTrack[] {
  const subtitles: SubtitleTrack[] = [];
  const trackBlock = embedHtml.match(/tracks\s*:\s*(\[[^\]]*\])/i)?.[1];
  if (!trackBlock) return subtitles;

  const field = (track: string, name: string) =>
    track.match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, "i"))?.[1];
  for (const track of trackBlock.match(/\{[^{}]*\}/g) ?? []) {
    const kind = field(track, "kind");
    const file = field(track, "file");
    if (!file || (kind && kind.toLowerCase() !== "captions")) continue;
    const url = embedUrl ? toAbsoluteUrl(embedUrl, unescapeJsStringLiteral(file)) : unescapeJsStringLiteral(file);
    if (!url) continue;
    const label = unescapeJsStringLiteral(field(track, "label") ?? "") || "Subtitle";
    const langMatch = url.match(/[-_/]([a-z]{2,3})(?:[-_.][^/?#]*)?\.vtt/i);
    subtitles.push({ url, label, lang: field(track, "language") ?? langMatch?.[1] ?? label.toLowerCase().slice(0, 3) });
  }

  return subtitles;
}

type RapidramePlaylistInspection = {
  preferNative: boolean;
  childPlaylistUrls: string[];
};

const HDFILM_NATIVE_PLAYLIST_PROBE_LIMIT = 3;

function getPlaylistMediaLines(playlist: string): string[] {
  return playlist
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function resolvePlaylistUrl(baseUrl: string, value: string): string | null {
  const cleaned = value.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return null;
  return toAbsoluteUrl(baseUrl, cleaned);
}

function inspectRapidramePlaylist(playlist: string, playlistUrl: string): RapidramePlaylistInspection {
  if (!playlist || !playlist.includes("#EXTM3U")) {
    return { preferNative: false, childPlaylistUrls: [] };
  }

  const lines = playlist.split(/\r?\n/).map((line) => line.trim());
  const mediaLines = getPlaylistMediaLines(playlist);
  const hasVariantPlaylist = /#EXT-X-STREAM-INF/i.test(playlist);
  const hasMediaSegments = /#EXTINF/i.test(playlist);
  const usesDisguisedImageSegments = mediaLines.some((line) =>
    /\.(?:jpg|jpeg|png|webp)(?:[?#].*)?$/i.test(line)
  );

  const childPlaylistUrls: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/#EXT-X-STREAM-INF/i.test(lines[index])) continue;
    const nextLine = lines.slice(index + 1).find((line) => line && !line.startsWith("#"));
    if (!nextLine) continue;
    const childUrl = resolvePlaylistUrl(playlistUrl, nextLine);
    if (childUrl && !childPlaylistUrls.includes(childUrl)) {
      childPlaylistUrls.push(childUrl);
    }
  }

  for (const mediaLine of mediaLines) {
    if (!/\.m3u8(?:[?#].*)?$/i.test(mediaLine)) continue;
    const childUrl = resolvePlaylistUrl(playlistUrl, mediaLine);
    if (childUrl && childUrl !== playlistUrl && !childPlaylistUrls.includes(childUrl)) {
      childPlaylistUrls.push(childUrl);
    }
  }

  // Rapidrame sometimes serves real transport-stream bytes through .jpg segment URLs.
  // Android WebView/JWPlayer can play audio for those uploads while the video surface
  // stays black, but expo-video handles the same HLS stream reliably.
  const preferNative = hasMediaSegments && !hasVariantPlaylist && usesDisguisedImageSegments;

  return { preferNative, childPlaylistUrls };
}

async function fetchHlsPlaylist(url: string, referer: string): Promise<string | null> {
  try {
    const response = await axios.get<string>(url, {
      timeout: 8000,
      headers: {
        "User-Agent": UA,
        Accept: "application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*",
        Referer: referer
      },
      transformResponse: [(data) => (typeof data === "string" ? data : String(data ?? ""))]
    });

    return response.data;
  } catch {
    return null;
  }
}

async function shouldPreferNativeForRapidrameStream(streamUrl: string, referer: string): Promise<boolean> {
  const playlist = await fetchHlsPlaylist(streamUrl, referer);
  if (!playlist) return false;

  const rootInspection = inspectRapidramePlaylist(playlist, streamUrl);
  if (rootInspection.preferNative) return true;

  const childUrls = rootInspection.childPlaylistUrls.slice(0, HDFILM_NATIVE_PLAYLIST_PROBE_LIMIT);
  if (childUrls.length === 0) return false;

  const childPlaylists = await Promise.all(
    childUrls.map((childUrl) => fetchHlsPlaylist(childUrl, referer).then((childPlaylist) => ({
      childUrl,
      childPlaylist
    })))
  );

  for (const { childUrl, childPlaylist } of childPlaylists) {
    if (!childPlaylist) continue;
    if (inspectRapidramePlaylist(childPlaylist, childUrl).preferNative) {
      return true;
    }
  }

  return false;
}

/** Where an embed actually loaded: its post-redirect URL when axios exposes one. */
function embedPageUrl(response: unknown, requestedUrl: string): string {
  const finalUrl = (response as { request?: { responseURL?: unknown } } | null)?.request?.responseURL;
  return typeof finalUrl === "string" && /^https?:\/\//i.test(finalUrl) ? finalUrl : requestedUrl;
}

/**
 * Since 2026-12-07 a film or episode page no longer names its player: the
 * iframe is `<iframe data-v="155144" data-src="about:blank">` and the sources
 * are buttons,
 *
 *   <button class="alternative-link" data-active="1" data-video="155144"> Close </button>
 *   <button class="alternative-link" data-video="122909"> Rapidrame </button>
 *   <button class="alternative-link n849ot" data-video="969727" aria-hidden="true" tabindex="-1" inert> Close </button>
 *
 * the last one a hidden decoy no viewer can press. The page's script asks
 * `GET /video/{id}/` (403 without `X-Requested-With: fetch`) and gets
 * `{"success":true,"data":{"html":"<iframe class=\"rapidrame\" data-src=\"…/__hdc/r/{hex}/\">"}}`.
 * That address answers 302: `/__hdc/r/…` to `/rplayer/{rapidrame_id}/?sg=…` on
 * the same origin, the page the decoder reads; `/__hdc/c/…` ("Close") to the
 * .mobi embed, another origin, which the session's fetch cannot follow and
 * which turns the app away in any case. Every play answered `hd:no_stream`
 * for a week, for the viewers HDFilm accepts, until this was read.
 */
type HdFilmSourceButton = { videoId: string; label: string };

/** The page's source buttons a viewer could press, Rapidrame ones first. */
function readHdFilmSourceButtons(pageHtml: string): HdFilmSourceButton[] {
  const buttons: HdFilmSourceButton[] = [];
  for (const match of pageHtml.matchAll(/<button\b([^>]*\balternative-link\b[^>]*)>([\s\S]*?)<\/button>/gi)) {
    const attributes = match[1];
    const videoId = attributes.match(/\bdata-video=["'](\d{1,12})["']/i)?.[1];
    if (!videoId) continue;
    if (/\baria-hidden=["']true["']|\binert\b|\bhidden\b|\btabindex=["']-1["']/i.test(attributes)) continue;
    if (buttons.some((button) => button.videoId === videoId)) continue;
    buttons.push({ videoId, label: match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() });
  }
  const isRapidrame = (button: HdFilmSourceButton) => /rapid/i.test(button.label);
  return [...buttons.filter(isRapidrame), ...buttons.filter((button) => !isRapidrame(button))];
}

/** Sources asked per page: the Rapidrame one, and one more when the page has none by that name. */
const HDFILM_SOURCE_BUTTON_LIMIT = 2;

/** The player address `/video/{id}/` hands out for one source button. */
async function fetchHdFilmSourceEmbedUrl(videoId: string, pageUrl: string): Promise<string | null> {
  const url = `${getHdfilmBaseUrl()}/video/${videoId}/`;
  const headers = { "X-Requested-With": "fetch", Accept: "application/json" };
  try {
    const response = await hdFilmGet<unknown>(
      url,
      { timeout: 6000, headers: { ...headers, "User-Agent": UA, Referer: pageUrl } },
      headers
    );
    // The session hands the body back as text; axios has parsed it already.
    const payload = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
    const html = (payload as { data?: { html?: unknown } } | null)?.data?.html;
    const source =
      typeof html === "string"
        ? html.match(/<iframe[^>]+\bdata-src=["']([^"']+)["']/i)?.[1] ?? html.match(/<iframe[^>]+\bsrc=["']([^"']+)["']/i)?.[1]
        : undefined;
    // Answered, but with no player in it.
    if (!source) noteHdfilmRead(url, "web", "noplayer");
    return source ? toAbsoluteUrl(pageUrl, source) : null;
  } catch {
    return null;
  }
}

/** `/__hdc/r/{hex}/`: the redirect to the same-origin `/rplayer/` page. */
function isHdFilmRplayerGateUrl(url: string): boolean {
  return isHdfilmOriginUrl(url) && /\/__hdc\/r\/[0-9a-f]+\/?$/i.test(new URL(url).pathname);
}

/**
 * What a page with no source button is. One whose only player is a YouTube
 * trailer is a title HDFilm lists ahead of its release (an episode not out
 * yet): `trailer`. Anything else is `nobutton`, and worth a look — a page
 * that changed looks like that. Pure.
 */
function describeButtonlessHdFilmPage(pageHtml: string): "trailer" | "nobutton" {
  return /<iframe\b[^>]*\bclass=["']youtube["']/i.test(pageHtml) ? "trailer" : "nobutton";
}

async function resolveHdFilmSourceButtonStream(pageUrl: string, pageHtml: string): Promise<DizipalStreamInfo | null> {
  const buttons = readHdFilmSourceButtons(pageHtml);
  // A miss with every read answered was telling nothing: the notes below say
  // which step had nothing to give (`hdReads`).
  if (buttons.length === 0) noteHdfilmRead(pageUrl, "web", describeButtonlessHdFilmPage(pageHtml));
  for (const button of buttons.slice(0, HDFILM_SOURCE_BUTTON_LIMIT)) {
    const embedUrl = await fetchHdFilmSourceEmbedUrl(button.videoId, pageUrl);
    if (!embedUrl) continue;
    // The older answer, should it return: the embed itself, or the .mobi one
    // that names the rapidrame id of the same-origin player.
    const playerUrl = isHdFilmRplayerGateUrl(embedUrl) || /\/rplayer\//i.test(embedUrl) ? embedUrl : hdFilmRplayerUrl(embedUrl);
    if (!playerUrl) {
      // A source that leads off the site ("Close" → the .mobi embed).
      noteHdfilmRead(`${getHdfilmBaseUrl()}/video/${button.videoId}/`, "web", "offsite");
      continue;
    }
    const stream = await resolveHdFilmEmbedStream(playerUrl, pageUrl);
    if (stream?.streamUrl) return stream;
  }
  return null;
}

async function resolveHdFilmNativeFallback(pageUrl: string, pageHtml: string): Promise<DizipalStreamInfo | null> {
  const embedUrl = extractHdFilmEmbedUrl(pageHtml, pageUrl);
  if (!embedUrl) return resolveHdFilmSourceButtonStream(pageUrl, pageHtml);

  // The same video's second source: HDFilm's own /rplayer/{rapidrame_id}/,
  // served from the main domain. hdfilmcehennemi.mobi answers 429 to an address
  // that asked too often, and every viewer behind it lost HDFilm ("The Cycle",
  // 2026-10-28); the rplayer page kept answering.
  const rplayerUrl = hdFilmRplayerUrl(embedUrl);
  if (!rplayerUrl || rplayerUrl === embedUrl) return resolveHdFilmEmbedStream(embedUrl, pageUrl);

  // Both are asked at once. The .mobi stream is preferred (it carries the dual
  // Turkish/English audio) when it arrives with or just after the rplayer one,
  // but the play no longer waits on it: since 2026-11 the .mobi host turns the
  // app away, and where it does so slowly that was up to 8s before the rplayer
  // page was even asked.
  return firstHitByPriority(
    [resolveHdFilmEmbedStream(embedUrl, pageUrl), resolveHdFilmEmbedStream(rplayerUrl, pageUrl)],
    HDFILM_EMBED_PRIORITY_GRACE_MS,
    (stream) => Boolean(stream?.streamUrl)
  );
}

/** How long a decoded /rplayer/ stream waits for the .mobi one still loading. */
const HDFILM_EMBED_PRIORITY_GRACE_MS = 600;

/** `…/video/embed/{id}/?rapidrame_id=ss6tggj5phmo` → `{hdfilm}/rplayer/ss6tggj5phmo/`. */
function hdFilmRplayerUrl(embedUrl: string): string | null {
  try {
    const id = new URL(embedUrl).searchParams.get("rapidrame_id");
    return id && /^[a-z0-9]{6,32}$/i.test(id) ? `${getHdfilmBaseUrl()}/rplayer/${id}/` : null;
  } catch {
    return null;
  }
}

async function resolveHdFilmEmbedStream(embedUrl: string, pageUrl: string): Promise<DizipalStreamInfo | null> {
  try {
    const response = await hdFilmGet<string>(embedUrl, {
      timeout: 8000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: pageUrl
      }
    });

    const servedFrom = embedPageUrl(response, embedUrl);
    const streamUrl = extractRapidrameStreamUrl(response.data, servedFrom);
    if (!streamUrl) {
      // The player page was read and nothing decoded from it.
      noteHdfilmRead(embedUrl, isHdfilmSessionPath(embedUrl) ? "web" : "native", "nostream");
      return null;
    }
    // A gate address is a one-off redirect; the player it led to is the page
    // the stream belongs to (`/rplayer/{id}/`, without its `?sg=` token).
    const playerUrl = isHdFilmRplayerGateUrl(embedUrl) && servedFrom !== embedUrl ? servedFrom.split("?")[0] : embedUrl;
    const preferNative = isRapidrameNativeSafeStream(streamUrl)
      ? true
      : await shouldPreferNativeForRapidrameStream(streamUrl, playerUrl);

    return {
      streamUrl,
      streamType: "m3u8",
      poster: "",
      referer: playerUrl,
      subtitles: extractRapidrameSubtitles(response.data, playerUrl),
      preferNative
    };
  } catch (error) {
    noteHdFilmEmbedRateLimit(error);
    return null;
  }
}

/**
 * HDFilm's embed host answers 429 to an address that asks too often (seen
 * 2026-10-28 after ~60 titles in a few minutes), and the title then plays from
 * a lower tier or not at all. Phones share addresses behind carrier NAT, so
 * report it, once per app session, to see whether real viewers meet it.
 */
let hdFilmEmbedRateLimitReported = false;

function noteHdFilmEmbedRateLimit(error: unknown): void {
  if (hdFilmEmbedRateLimitReported) return;
  if ((error as { response?: { status?: number } } | null)?.response?.status !== 429) return;
  hdFilmEmbedRateLimitReported = true;
  trackEvent("hdfilm_embed_rate_limited", "network", {}, "warning");
}

export async function resolveHdFilmRuntimeStream(discoveredUrl: string, pageUrl: string): Promise<WebPlayerResult | null> {
  const absoluteUrl = toAbsoluteUrl(pageUrl, discoveredUrl);
  if (!absoluteUrl) return null;

  if (isDirectStreamUrl(absoluteUrl)) {
    return {
      url: absoluteUrl,
      source: "direct",
      streamUrl: absoluteUrl,
      streamType: getStreamTypeFromUrl(absoluteUrl),
      referer: pageUrl,
      embedUrl: pageUrl,
      subtitles: []
    };
  }

  if (!isTrustedHdFilmEmbedUrl(absoluteUrl)) return null;

  try {
    const response = await hdFilmGet<string>(absoluteUrl, {
      timeout: 8000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: pageUrl
      }
    });

    const streamUrl = extractRapidrameStreamUrl(response.data, embedPageUrl(response, absoluteUrl));
    if (streamUrl) {
      return {
        url: streamUrl,
        source: "direct",
        streamUrl,
        streamType: getStreamTypeFromUrl(streamUrl),
        poster: "",
        referer: absoluteUrl,
        embedUrl: absoluteUrl,
        subtitles: [
          ...extractRapidrameSubtitles(response.data, absoluteUrl),
          ...extractSubtitlesFromEmbedHtml(response.data)
        ]
      };
    }

    const embedStream = await resolveEmbedToM3u8(absoluteUrl, pageUrl);
    if (!embedStream) return null;

    return {
      url: embedStream.streamUrl,
      source: "direct",
      streamUrl: embedStream.streamUrl,
      streamType: embedStream.streamType,
      poster: embedStream.poster,
      referer: embedStream.referer || absoluteUrl,
      embedUrl: absoluteUrl,
      subtitles: embedStream.subtitles
    };
  } catch {
    return null;
  }
}

function extractM3u8FromEmbedHtml(html: string): string | null {
  const sourcesMatch = html.match(/sources\s*:\s*\[\s*\{[^}]*file\s*:\s*"([^"]+\.m3u8[^"]*)"/i);
  if (sourcesMatch?.[1]) return sourcesMatch[1];

  const fileMatch = html.match(/file\s*:\s*"([^"]+\.m3u8[^"]*)"/i);
  if (fileMatch?.[1]) return fileMatch[1];

  const srcMatch = html.match(/src\s*=\s*["']([^"']+\.m3u8[^"']*)/i);
  if (srcMatch?.[1]) return srcMatch[1];

  return null;
}

function extractSubtitlesFromEmbedHtml(html: string): Array<{ url: string; label: string; lang: string }> {
  const subs: Array<{ url: string; label: string; lang: string }> = [];
  const regex = /file\s*:\s*"([^"]+\.vtt[^"]*)"\s*,\s*label\s*:\s*"([^"]*)"\s*,\s*kind\s*:\s*"captions"/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const url = match[1];
    const label = match[2];
    const langMatch = url.match(/_([a-z]{2,3})\.vtt/i);
    subs.push({ url, label, lang: langMatch?.[1] ?? label.toLowerCase().slice(0, 3) });
  }
  return subs;
}

function extractVideoHash(embedUrl: string, html: string): string | null {
  const urlPathMatch = embedUrl.match(/\/video\/([a-f0-9]{20,})/i);
  if (urlPathMatch?.[1]) return urlPathMatch[1];

  const embedPathMatch = embedUrl.match(/\/embed-([a-z0-9]{8,})\.html/i);
  if (embedPathMatch?.[1]) return embedPathMatch[1];

  const firePlayerMatch = html.match(/FirePlayer\s*\(\s*["']([a-f0-9]{20,})["']/i);
  if (firePlayerMatch?.[1]) return firePlayerMatch[1];

  const fileIdMatch = html.match(/file_id['"]\s*,\s*['"](\d+)['"]/i);
  if (fileIdMatch?.[1]) return fileIdMatch[1];

  return null;
}

/**
 * FirePlayer's `playerjsSubtitle` list: "[Label]url,[Label]url". imagestoo
 * writes ROOT-RELATIVE urls ("[Turkish]/netflix/altyazi/CMS01E01.srt"), which
 * resolve against the embed. Dropping them (Criminal Minds, 2026-09) left the
 * CC menu with ExoPlayer's copy of the same file from the master playlist,
 * where LANGUAGE="" reads as `",name=` and a raw .srt is not a loadable HLS
 * rendition, so picking it did nothing.
 */
function extractSubtitlesFromPlayerJs(html: string, embedUrl: string): SubtitleTrack[] {
  const match = html.match(/playerjsSubtitle\s*=\s*"([^"]+)"/);
  if (!match?.[1]) return [];

  const subs: SubtitleTrack[] = [];
  for (const part of match[1].split(",")) {
    const m = part.match(/\[([^\]]+)\]\s*(\S+)/);
    if (!m || !/^(?:https?:\/\/|\/)/i.test(m[2])) continue;
    const url = toAbsoluteUrl(embedUrl, m[2]);
    if (!url) continue;
    const label = m[1].trim();
    const langMatch = url.match(/_([a-z]{2,3})\.vtt/i);
    subs.push({ url, label, lang: langMatch?.[1] ?? label.toLowerCase().slice(0, 3) });
  }
  return subs;
}

/** FirePlayer's `getVideo` call. `siteReferer` is the site that embedded the player. */
async function resolveViaGetVideoApi(
  embedUrl: string,
  html: string,
  siteReferer = getDizipalReferer()
): Promise<DizipalStreamInfo | null> {
  const hash = extractVideoHash(embedUrl, html);
  if (!hash) return null;

  const embedOrigin = new URL(embedUrl).origin;

  try {
    const resp = await axios.post<{
      hls?: boolean;
      videoSource?: string;
      securedLink?: string;
    }>(
      `${embedOrigin}/player/index.php?data=${hash}&do=getVideo`,
      `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(siteReferer)}`,
      {
        timeout: 8000,
        headers: {
          "User-Agent": UA,
          Accept: "*/*",
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Requested-With": "XMLHttpRequest",
          Referer: embedUrl
        }
      }
    );

    const m3u8 = resp.data?.securedLink || resp.data?.videoSource || "";
    if (!m3u8 || (!m3u8.includes(".m3u8") && !m3u8.includes(".mp4"))) {
      return null;
    }

    const subs = [
      ...extractSubtitlesFromPlayerJs(html, embedUrl),
      ...extractSubtitlesFromEmbedHtml(html)
    ];
    const seen = new Set<string>();
    const uniqueSubs = subs.filter((s) => {
      if (seen.has(s.url)) return false;
      seen.add(s.url);
      return true;
    });

    return {
      streamUrl: m3u8,
      streamType: m3u8.includes(".m3u8") ? "m3u8" : "mp4",
      poster: "",
      referer: embedUrl,
      subtitles: uniqueSubs
    };
  } catch (e) {
    noteProviderFailure(e);
    return null;
  }
}

/**
 * Dizipal hands out embeds on several hosts, and one going dark (imagestoo.com
 * answered 522 on 2026-09-25) used to cost every title on it a full timeout.
 * Each host gets its own breaker, so after two silent failures it is skipped
 * and the other tiers answer at once.
 */
function embedHostBreakerName(embedUrl: string): string {
  try {
    return `Dizipal embed ${new URL(embedUrl).hostname}`;
  } catch {
    return "Dizipal embed";
  }
}

/**
 * The caption tracks of a FirePlayer config (`"tracks":[{"kind":"captions",
 * "file":…,"label":…,"language":…}]`), read out of an unpacked imagestoo embed.
 * The files are WebVTT served under a `.jpg` name, so the extension says nothing.
 */
function extractFirePlayerCaptionTracks(script: string): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  const pattern = /"kind":"captions","file":"([^"]+)","label":"([^"]*)"(?:,"language":"([a-z]{2,3})")?/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(script)) !== null) {
    const url = match[1].replace(/\\+\//g, "/");
    if (!/^https?:\/\//i.test(url)) continue;
    const label = match[2].trim();
    tracks.push({ url, label, lang: match[3] ?? label.toLowerCase().slice(0, 3) });
  }
  return tracks;
}

async function resolveEmbedToM3u8(embedUrl: string, referer: string): Promise<DizipalStreamInfo | null> {
  try {
    const resp = await providerGet<string>(embedHostBreakerName(embedUrl), embedUrl, {
      timeout: 6000,
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        Referer: referer
      }
    });

    // imagestoo packs its `FirePlayer("{hash}", {…})` call with Dean Edwards'
    // packer since 2026-10; read packed, the page carried no hash and every
    // title on that host (Harry Potter and the Deathly Hallows: Part 1, among
    // others) had no Dizipal stream.
    const html = tryUnpackInlinePackerJs(resp.data);

    const m3u8 = extractM3u8FromEmbedHtml(html);
    if (m3u8) {
      const subs = extractSubtitlesFromEmbedHtml(html);
      return {
        streamUrl: m3u8,
        streamType: "m3u8",
        poster: "",
        referer: embedUrl,
        subtitles: subs
      };
    }

    const apiResult = await resolveViaGetVideoApi(embedUrl, html);
    if (apiResult) {
      const known = new Set(apiResult.subtitles.map((subtitle) => subtitle.url));
      const captions = extractFirePlayerCaptionTracks(html).filter((track) => !known.has(track.url));
      return { ...apiResult, subtitles: [...apiResult.subtitles, ...captions] };
    }

    return null;
  } catch (e) {
    noteProviderFailure(e);
    return null;
  }
}

const STREAM_PREFLIGHT_TIMEOUT_MS = 4_000;

/**
 * Whether the stream's host turns the player away (403, 404, 410…), asked the
 * way the player will ask. A Dizipal embed can hand out a stream its CDN then
 * refuses (imagestoo's 410s, the formationfeed 403s of 2026-10); the player
 * learned that only after loading it, and spun through its recoveries and a
 * silent re-resolve that came back with the same stream. Refused here, the
 * title falls through to the other providers at once. No answer, or a 5xx, is
 * not a refusal: the player's own retries handle a slow or flaky host.
 */
async function isStreamRefused(stream: DizipalStreamInfo): Promise<boolean> {
  try {
    const response = await axios.get<string>(stream.streamUrl, {
      timeout: STREAM_PREFLIGHT_TIMEOUT_MS,
      responseType: "text",
      validateStatus: () => true,
      headers: {
        ...streamRequestHeaders(stream.referer),
        // A playlist is a few hundred bytes; an MP4 answered whole would be the film.
        ...(stream.streamType === "mp4" ? { Range: "bytes=0-1" } : {}),
      },
    });
    const refused = response.status >= 400 && response.status < 500;
    if (refused) debugLog(`[WebPlayer] Stream refused (${response.status}):`, stream.streamUrl);
    return refused;
  } catch {
    return false;
  }
}

type DizipalStreamResult = {
  stream: DizipalStreamInfo | null;
  embedUrl: string | null;
};

type DizipalEncryptedValue = { c?: unknown; iv?: unknown; k1?: unknown; k2?: unknown };

type DizipalPlayerConfigResponse = {
  success?: boolean;
  /** Why a refusal: `no_ticket` since 2026-12-28 (see `isDizipalTicketRefusal`). */
  error?: string;
  config?: { v?: string; t?: string; p?: string };
  enc?: DizipalEncryptedValue;
};

function base64ToBytes(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !value) return null;
  const binary = decodeBase64Binary(value);
  return binary ? Uint8Array.from(binary, (char) => char.charCodeAt(0)) : null;
}

/**
 * Since 2026-09-27 the player-config answer hides the embed URL: `config.v` is
 * "" and `enc` carries it AES-256-CBC encrypted under the key k1 XOR k2 (the
 * page's main.js decrypts it with CryptoJS and writes it back into
 * `config.v`). Returns the plaintext, or null when `enc` is absent or does not
 * decrypt.
 */
function decryptDizipalEnc(enc: DizipalEncryptedValue | undefined): string | null {
  if (!enc || typeof enc !== "object") return null;
  const k1 = base64ToBytes(enc.k1);
  const k2 = base64ToBytes(enc.k2);
  const iv = base64ToBytes(enc.iv);
  const ciphertext = base64ToBytes(enc.c);
  if (!k1 || !k2 || !iv || !ciphertext) return null;

  const key = Uint8Array.from(k1.subarray(0, Math.min(k1.length, k2.length)), (byte, i) => byte ^ k2[i]);
  const plain = aesCbcDecrypt(ciphertext, key, iv);
  if (!plain?.length) return null;
  try {
    return decodeURIComponent(Array.from(plain, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""));
  } catch {
    return null;
  }
}

/**
 * Dizipal's `data-cfg` attribute was, for a while, base64(url) of the exact
 * JSON the player-config endpoint hands back: `{"v":…,"t":…,"p":…}`. Decoding
 * it on device skips the POST entirely. Since dizipal2134 (2026-09-25) the
 * attribute is a 32-hex token instead, which this rejects in one regex, so the
 * caller falls through to the network path.
 *
 * Returns null on anything that isn't the expected shape so the caller falls
 * back to the network path rather than playing something wrong.
 */
function decodeDizipalCfg(cfg: string): DizipalPlayerConfigResponse | null {
  const normalized = cfg.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || !/^[A-Za-z0-9+/=]+$/.test(normalized)) return null;

  let json: string;
  try {
    json = decodeBase64Binary(normalized);
  } catch {
    return null;
  }
  if (!json.trim().startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  const config = parsed as { v?: unknown; t?: unknown; p?: unknown };
  if (typeof config?.v !== "string" || !/^https?:\/\//i.test(config.v)) return null;
  if (typeof config?.t !== "string" || !config.t) return null;

  return {
    success: true,
    config: {
      v: config.v,
      t: config.t,
      p: typeof config.p === "string" ? config.p : "",
    },
  };
}

/**
 * Paths the player-config endpoint has lived at, the live one first. The site
 * has moved it between these three; dizipal2134 answers only
 * `/ajax-player-config` and 404s the others. A 404 moves on to the next path,
 * so a rename is a one-request penalty rather than an outage.
 */
const DIZIPAL_PLAYER_CONFIG_PATHS = ["/ajax-player-config", "/ajax", "/ajax/player-config"];
let liveDizipalPlayerConfigPath = DIZIPAL_PLAYER_CONFIG_PATHS[0];

/** `name=…` out of a response's Set-Cookie, for the explicit retry. */
function readDizipalCookie(headers: unknown, name: string): string | null {
  const raw = (headers as Record<string, unknown> | undefined)?.["set-cookie"];
  const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const pattern = new RegExp(`(?:^|[\\s,;])${escapeRegExp(name)}=([^;,\\s]+)`);
  for (const value of values) {
    const match = String(value).match(pattern);
    if (match) return `${name}=${match[1]}`;
  }
  return null;
}

/** `PHPSESSID=…` out of a page response's Set-Cookie, for the explicit retry. */
function readDizipalSessionCookie(headers: unknown): string | null {
  return readDizipalCookie(headers, "PHPSESSID");
}

/** `ctCookie`: since 2026-10-26 the page render sets `_ct` itself, not only `/_pb`. */
type DizipalPlayerPage = { html: string; sessionCookie: string | null; ctCookie: string | null };

/**
 * Since 2026-10-13 Dizipal answers every `/film/` and `/bolum/` page with a 429
 * Turnstile gate ("Doğrulama gerekiyor", posting to `/_ts_verify`), so no cfg
 * and no playback: devices fell through to Dizibal or "Not available". The
 * series pages, search and the player-config POST are not gated.
 *
 * Two doors stay open, checked 2026-10-16. The gate matches the path
 * literally, so the same page asked for as `//bolum/…` renders normally. And
 * search-engine crawlers are let through for SEO. Either render's cfg is
 * accepted by the POST from the app's own user agent. The doubled slash goes
 * first; the crawler agent covers the day the site closes that one.
 */
const DIZIPAL_CRAWLER_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

function isDizipalGatePage(status: number, html: string): boolean {
  return status === 429 || html.includes("/_ts_verify");
}

function withDoubledLeadingSlash(pageUrl: string): string {
  const url = new URL(pageUrl);
  return `${url.origin}/${url.pathname}${url.search}`;
}

async function fetchDizipalPlayerPage(pageUrl: string): Promise<DizipalPlayerPage | null> {
  const attempts = [
    { url: withDoubledLeadingSlash(pageUrl), userAgent: UA },
    { url: pageUrl, userAgent: DIZIPAL_CRAWLER_UA },
  ];
  for (const { url, userAgent } of attempts) {
    try {
      const response = await dizipalGet<string>(url, {
        timeout: 7000,
        withCredentials: true,
        // The gate is an answer, not a failure: let it through to be recognised.
        validateStatus: (status) => (status >= 200 && status < 300) || status === 429,
        headers: { "User-Agent": userAgent, Accept: "text/html", Referer: getDizipalReferer() },
      });
      if (typeof response.data !== "string") return null;
      if (isDizipalGatePage(response.status, response.data)) {
        debugLog(`[WebPlayer] Dizipal verification gate on ${url}`);
        continue;
      }
      recordObservedBaseUrl("dizipal", getResponseFinalOrigin(response));
      return {
        html: response.data,
        sessionCookie: readDizipalSessionCookie(response.headers),
        ctCookie: readDizipalCookie(response.headers, "_ct"),
      };
    } catch {
      // A 404 for the doubled slash, say; the breaker stops a dead host.
      continue;
    }
  }
  return null;
}

/**
 * Since 2026-10-23 the player-config POST answers 403/429 `{"success":false}`
 * unless the session first sent the player beacon the watch page's script
 * sends: `POST /_pb` with `s=f:{slug}` for a film or `s=b:{slug}` for an
 * episode. Its answer sets the `_ct` cookie the config POST is checked
 * against. (The browser check in front of the gated page, `/_bcs` →
 * `/_bc_verify`, is not needed: the doubled-slash render skips it.)
 */
function dizipalPlayerBeaconValue(pageUrl: string): string | null {
  const match = new URL(pageUrl).pathname.match(/^\/+(film|bolum)\/([^/?#]+)/);
  if (!match) return null;
  return `${match[1] === "film" ? "f" : "b"}:${match[2]}`;
}

/** `refused`: the beacon itself was turned away (403 `{"ok":false}`), whatever the title. */
type DizipalBeaconAnswer = { cookie: string | null; refused: boolean };

async function postDizipalPlayerBeacon(
  baseUrl: string,
  pageUrl: string,
  cookieHeader: string | null
): Promise<DizipalBeaconAnswer> {
  const value = dizipalPlayerBeaconValue(pageUrl);
  if (!value) return { cookie: null, refused: false };
  try {
    const response = await axios.post(`${baseUrl}/_pb`, `s=${encodeURIComponent(value)}`, {
      timeout: 5000,
      withCredentials: true,
      validateStatus: (status) => status >= 200 && status < 500,
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Referer: pageUrl,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });
    const data = response.data as { ok?: unknown } | null | undefined;
    return {
      cookie: readDizipalCookie(response.headers, "_ct"),
      refused: response.status === 403 && data?.ok === false,
    };
  } catch (error: any) {
    debugLog("[WebPlayer] Dizipal player beacon failed:", error?.message ?? error);
    return { cookie: null, refused: false };
  }
}

/**
 * Exchange a page's `cfg` for its player config.
 *
 * The cfg is a SINGLE-USE token minted by the page render and bound to that
 * render's PHP session: posted from another session, or a second time, it
 * answers `{"success":false,"message":"Invalid token"}`. So the POST rides the
 * session the page read opened — the native cookie jar (OkHttp /
 * NSURLSession) carries PHPSESSID — and no `/ajax-token` round-trip is needed.
 * A caller that is rejected must re-render the page, never replay the cfg.
 */
async function postDizipalPlayerConfig(
  baseUrl: string,
  pageUrl: string,
  cfg: string,
  cookieHeader: string | null,
  /** Set when the POST got no answer at all in its time. */
  outcome: { unanswered?: boolean } = {}
): Promise<DizipalPlayerConfigResponse | null> {
  const askedAt = Date.now();
  const postTo = (path: string) =>
    axios.post<DizipalPlayerConfigResponse>(`${baseUrl}${path}`, `cfg=${encodeURIComponent(cfg)}`, {
      timeout: DIZIPAL_PLAYER_CONFIG_TIMEOUT_MS,
      withCredentials: true,
      validateStatus: (status) => status >= 200 && status < 500,
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Referer: pageUrl,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });

  try {
    let response = await postTo(liveDizipalPlayerConfigPath);
    if (response.status === 404) {
      for (const path of DIZIPAL_PLAYER_CONFIG_PATHS) {
        if (path === liveDizipalPlayerConfigPath) continue;
        const attempt = await postTo(path);
        if (attempt.status !== 404) {
          liveDizipalPlayerConfigPath = path;
          response = attempt;
          break;
        }
      }
    }
    // Only a config handed out says the player works: a refusal must not wipe
    // what `fetchDizipalStreamUrl` holds against a player refusing everything.
    if (response.data?.success) noteProviderAnswered(DIZIPAL_PLAYER);
    noteDizipalConfigTime(Date.now() - askedAt);
    return response.data && typeof response.data === "object" ? response.data : null;
  } catch (error: any) {
    if (!error?.response) {
      outcome.unanswered = true;
      noteDizipalConfigTime(Date.now() - askedAt);
    }
    // The player's backend down behind its edge is an outage, not a request to
    // repeat: the next render's POST gets the same 520.
    noteProviderSilence(DIZIPAL_PLAYER, error);
    if (!isOriginDownStatus(error?.response?.status)) noteProviderFailure(error);
    debugLog("[WebPlayer] Dizipal player-config failed:", error?.message ?? error);
    return null;
  }
}

/**
 * Breaker name for Dizipal's player-config endpoint on its own. The site can be
 * up (search, pages, the beacon) while the endpoint that hands out the video
 * is not: on 2026-11-26, the day it moved to dizipal2161, every title's POST
 * answered Cloudflare's 520, in a real browser too. Each resolve was rendering
 * the page twice and running a second pass to hear it again.
 *
 * From 2026-11-27, on dizipal2162, the same endpoint refuses instead: the
 * beacon answers 403 `{"ok":false}` and the config POST 403
 * `{"success":false}`, for every title and for the site's own page in a real
 * browser. A refused beacon has nothing to do with the title asked for, so two
 * renders refused that way open this breaker too (`noteProviderDown`). Until
 * then every play ran the whole chain to hear "no" again: a stream Dizibal
 * already had waited out the 2.5s priority grace for it, on most plays.
 */
const DIZIPAL_PLAYER = "Dizipal player";

/**
 * How long the player-config POST may take. Since 2026-12 the site answers the
 * app's `cfg` slowly on purpose: 3.3s on 12-14, 3-5s from a fast line on
 * 12-24, longer on a phone. At the old 6s the app gave up, rendered the page
 * again, gave up again and ran out the tier's 12s: a title only Dizipal has
 * came back "Not available" (`dp:miss/12012`, on most slow misses of that
 * week). One longer wait fits the tier's limit; a second render does not, so an
 * unanswered POST is not repeated.
 */
const DIZIPAL_PLAYER_CONFIG_TIMEOUT_MS = 9_000;

/**
 * How long Dizipal's last player-config answer took, kept for a while. While
 * it is longer than the priority grace, Dizipal cannot finish inside that
 * grace, so a stream a lower tier already has is not held back for it (see
 * `isWorthWaitingFor`): 85 of 104 Dizibal plays in the week to 2026-12-14
 * waited the full 2.5s for a Dizipal that was never going to make it. Every
 * resolve still runs Dizipal's chain, so a fast answer is noticed on the next
 * play and the wait comes back.
 */
const DIZIPAL_SLOW_MEMORY_MS = 30 * 60_000;
let lastDizipalConfig: { ms: number; at: number } | null = null;

function noteDizipalConfigTime(ms: number): void {
  lastDizipalConfig = { ms, at: Date.now() };
}

function isDizipalTooSlowToWaitFor(): boolean {
  return Boolean(
    lastDizipalConfig &&
      Date.now() - lastDizipalConfig.at < DIZIPAL_SLOW_MEMORY_MS &&
      lastDizipalConfig.ms >= PROVIDER_PRIORITY_GRACE_MS
  );
}

/**
 * Since 2026-12-28 (dizipal2171) the watch page earns a ticket before its
 * player answers: it solves a proof-of-work challenge (`/_al_challenge` →
 * `/_al_verify`), trades the page's `data-k` for the player token at `/_pi`,
 * and sends the ticket with that and with the config POST. Without one the
 * POST answers 403 `{"success":false,"error":"no_ticket"}`, for every title.
 * The app has no ticket, so this is the player closed to it, not an answer
 * about the title asked for: a second render would only hear it again.
 */
function isDizipalTicketRefusal(response: DizipalPlayerConfigResponse | null): boolean {
  return response?.success !== true && response?.error === "no_ticket";
}

async function fetchDizipalStreamUrl(pageUrl: string): Promise<DizipalStreamResult | null> {
  try {
    const pageOrigin = new URL(pageUrl).origin;
    const baseUrl = pageOrigin.includes("dizipal") ? pageOrigin : getDizipalBaseUrl();

    // Two renders at most: a rejected cfg is spent, so the retry needs a fresh
    // page — and it names the session explicitly, for a runtime whose cookie
    // jar did not keep the first one.
    let configResp: DizipalPlayerConfigResponse | null = null;
    let refusals = 0;
    for (let attempt = 0; attempt < 2 && !configResp?.success; attempt++) {
      const page = await fetchDizipalPlayerPage(pageUrl);
      const cfg = page ? extractDizipalCfg(page.html) : null;
      if (!page || !cfg) return null;

      configResp = decodeDizipalCfg(cfg);
      if (!configResp) {
        const sessionCookie = attempt === 0 ? null : page.sessionCookie;
        const beacon = await postDizipalPlayerBeacon(baseUrl, pageUrl, sessionCookie);
        const cookieHeader =
          attempt === 0 ? null : [sessionCookie, beacon.cookie ?? page.ctCookie].filter(Boolean).join("; ") || null;
        const posted: { unanswered?: boolean } = {};
        configResp = await postDizipalPlayerConfig(baseUrl, pageUrl, cfg, cookieHeader, posted);
        // Down behind its edge: a second render would only spend another cfg.
        if (!configResp && providerSilence.get(DIZIPAL_PLAYER)?.originDown) return null;
        // No answer in 9s: a second render and wait would not fit the tier's limit.
        if (!configResp && posted.unanswered) return null;
        // No ticket, no title: the tier stands down, and the tiers below it
        // stop waiting out the priority grace for a Dizipal that cannot play.
        if (isDizipalTicketRefusal(configResp)) {
          noteProviderDown(DIZIPAL_PLAYER);
          return null;
        }
        if (beacon.refused && !configResp?.success) refusals += 1;
      }
      if (!configResp?.success) {
        debugLog("[WebPlayer] Dizipal player-config rejected:", (configResp as any)?.message ?? "no answer");
      }
    }
    // Both renders, the second naming its session outright, had the beacon
    // itself refused: the player is turning everything away, not this title.
    if (refusals === 2) noteProviderDown(DIZIPAL_PLAYER);

    const config = configResp?.config;
    if (config && !config.v) config.v = decryptDizipalEnc(configResp?.enc) ?? undefined;
    if (!configResp?.success || !config?.v) return null;

    const streamType = (config.t ?? "").toLowerCase();

    if (streamType === "m3u8" || streamType === "mp4") {
      return {
        stream: {
          streamUrl: config.v,
          streamType,
          poster: config.p ?? "",
          referer: pageUrl,
          subtitles: []
        },
        embedUrl: null
      };
    }

    if (streamType === "embed" || streamType === "iframe") {
      const normalizedEmbedUrl = normalizeDizipalEmbedUrl(config.v, pageUrl, baseUrl);
      if (!normalizedEmbedUrl) return null;

      const embedStream = await resolveEmbedToM3u8(normalizedEmbedUrl, pageUrl);
      const playable = embedStream && (await isStreamRefused(embedStream)) ? null : embedStream;
      return { stream: playable, embedUrl: normalizedEmbedUrl };
    }

    return null;
  } catch {
    return null;
  }
}

function matchesDizipalEpisodeUrl(url: string, seasonNumber: number, episodeNumber: number): boolean {
  const normalized = url.toLowerCase();
  return normalized.includes(`/bolum/`) && normalized.includes(`${seasonNumber}-sezon-${episodeNumber}-bolum`);
}

async function findDizipalEpisodeUrl(
  seriesPageUrl: string,
  seasonNumber: number,
  episodeNumber: number
): Promise<string | null> {
  if (matchesDizipalEpisodeUrl(seriesPageUrl, seasonNumber, episodeNumber)) {
    return seriesPageUrl;
  }

  const html = await fetchDizipalPageHtml(seriesPageUrl);
  if (!html) return null;

  const episodeUrls = Array.from(
    new Set(
      extractHrefs(html)
        .map((href) => toAbsoluteUrl(seriesPageUrl, href))
        .filter((href): href is string => Boolean(href && href.includes("/bolum/")))
    )
  );

  return episodeUrls.find((href) => matchesDizipalEpisodeUrl(href, seasonNumber, episodeNumber)) ?? null;
}

type DizipalResolveResult = {
  pageUrl: string;
  stream: DizipalStreamInfo | null;
  embedUrl: string | null;
  qualityWarning?: string;
};

async function resolvePlayableDizipalUrl(request: WebPlayerRequest): Promise<DizipalResolveResult | null> {
  // The player endpoint is down: no title can play, so none is looked up.
  if (isProviderSkipped(DIZIPAL_PLAYER)) return null;
  const dizipalMatch = await searchDizipal(request.title, request.mediaType, request.year, request.originalTitle);
  if (!dizipalMatch) return null;

  let targetUrl = dizipalMatch.url;
  const qualityWarning = dizipalMatch.qualityWarning;

  if (request.mediaType === "tv" && request.seasonNumber && request.episodeNumber) {
    const episodeUrl = await findDizipalEpisodeUrl(
      dizipalMatch.url,
      request.seasonNumber,
      request.episodeNumber
    );
    if (!episodeUrl) return null;
    targetUrl = episodeUrl;
  } else if (request.mediaType === "tv") return null;

  if (!isDizipalUrlTitleCompatible(targetUrl, request.title, request.originalTitle, dizipalMatch.title)) {
    debugLog("[WebPlayer] Dizipal rejected mismatched page:", targetUrl, "for", request.title);
    return null;
  }

  const result = await fetchDizipalStreamUrl(targetUrl);
  if (result?.stream) {
    return { pageUrl: targetUrl, stream: result.stream, embedUrl: result.embedUrl, qualityWarning };
  }

  // No extractable stream. There is deliberately no "the page looks playable"
  // consolation result any more — see the caller: handing back a page or embed
  // shell only puts the user inside the provider's own player.
  return null;
}

// A result carries a real playable native stream (as opposed to a WebView
// fallback or "Not Available"). This is the only outcome worth stopping at.
export function isNativeResult(result: WebPlayerResult): boolean {
  return Boolean(result.streamUrl) && (result.source === "direct" || result.source === "dizipal_direct");
}

// Pick the better of two resolutions so a retry never returns something worse
// than the first attempt already found: native > any watchable page (WebView
// fallback / embed) > "Not Available".
export function preferResolution(a: WebPlayerResult, b: WebPlayerResult): WebPlayerResult {
  const rank = (r: WebPlayerResult) => (isNativeResult(r) ? 2 : r.source === "not_found" ? 0 : 1);
  return rank(b) > rank(a) ? b : a;
}

// Ceiling for a single pipeline pass, and for the whole resolve including the
// one retry. The common path (first pass returns native) is unaffected; only
// a degraded first pass pays for the refresh + retry, and never beyond the
// total ceiling — so the "Not Available" spinner stays bounded.
const RESOLVER_ATTEMPT_TIMEOUT_MS = RESOLVER_TOTAL_TIMEOUT_MS;
const RESOLVER_MAX_TOTAL_MS = 20_000;
const RESOLVER_RETRY_REFRESH_TIMEOUT_MS = 3_000;
/**
 * A second pass runs only when the first one ended within this. A first pass
 * that took longer spent its time on hosts that did not answer, and asking
 * them again with what was left of the 20s only stretched "Not available":
 * of 92 second passes (2026-11-23 to 12-06) one ended in a play, 6.5s after a
 * short first pass, and the rest were misses averaging 12.5s.
 */
const RESOLVER_SECOND_PASS_WITHIN_MS = 10_000;

/** The pipeline's answer, or `null` when it is still running after `timeoutMs`. */
async function awaitResolveWithin(
  pending: Promise<WebPlayerResult>,
  timeoutMs: number
): Promise<WebPlayerResult | null> {
  // Bound the wait. Without this, a combination of slow provider failures can
  // stack to 60-90 seconds and the user sees an unbounded spinner. The pass
  // itself is NOT cancelled — the caller can keep waiting on the same promise.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What each tier of one pass came to, as `outcome/ms` (see `buildResolveTrace`). */
type PassTrace = Record<string, string>;

function startResolvePass(request: WebPlayerRequest, trace: PassTrace): Promise<WebPlayerResult> {
  // A rejection here is a bug, not a provider failure (every provider helper
  // swallows its own errors), but the caller races this promise twice, so it
  // must never reject.
  return resolveWebPlayerUrlInner(request, trace).catch(() => ({ url: "", source: "not_found" }));
}

/**
 * The resolve in a few words, for the `player_resolve` event. `tiers` is each
 * provider's outcome and time in the last pass, e.g.
 * `hd:no_stream/2100 dp:miss/4 db:hit/900 kf:pending`: `hit`, `miss`, `pending`
 * (still running when the answer was given), and for HDFilm the step it
 * stopped at — `no_match` (search), `no_episode`, `no_page`, `no_player`,
 * `no_stream` (player or decoder). `hdReads` lists the HDFilm reads that did
 * not simply succeed. The keys avoid the words telemetry redacts.
 */
function buildResolveTrace(passes: PassTrace[], startedAt: number): Record<string, string | number> {
  const last = passes[passes.length - 1] ?? {};
  const trace: Record<string, string | number> = {
    tiers: ["hd", "dp", "fz", "db", "kf"].map((tier) => `${tier}:${last[tier] ?? "pending"}`).join(" "),
    passes: passes.length,
  };
  const reads = hdfilmReadNotesSince(startedAt);
  if (reads) trace.hdReads = reads;
  return trace;
}

/** Published base URLs, to tell "the operator rotated a domain" from "nothing changed". */
function summariseProviderBaseUrls(): string {
  const configs = getAllProviderConfigs();
  return `${configs.hdfilm.baseUrl}|${configs.dizipal.baseUrl}|${configs.filmizletv.baseUrl}|${configs.dizibal.baseUrl}|${configs.kultfilmler.baseUrl}`;
}

export async function resolveWebPlayerUrl(request: WebPlayerRequest): Promise<WebPlayerResult> {
  if (request.videoId) {
    return {
      url: request.videoId,
      source: "youtube_embed"
    };
  }

  // Wait briefly for provider config so we don't run against stale hardcoded URLs.
  await ensureProviderConfigReady();

  const startedAt = Date.now();
  const deadline = startedAt + RESOLVER_MAX_TOTAL_MS;
  const transientFailuresBefore = transientProviderFailures;
  const skipsBefore = providerSkips;
  const passes: PassTrace[] = [{}];
  const traced = (result: WebPlayerResult): WebPlayerResult => ({
    ...result,
    trace: buildResolveTrace(passes, startedAt),
  });
  const pending = startResolvePass(request, passes[0]);
  const first = await awaitResolveWithin(pending, RESOLVER_ATTEMPT_TIMEOUT_MS);
  if (first && isNativeResult(first)) return traced(first);

  // Still running. It used to be abandoned here and the whole pipeline started
  // again from the top — re-paying for the very requests that were slow, with
  // less budget left than the first pass had. Wait on the pass already in
  // flight instead: a stale Dizipal domain, the usual cause, self-heals inside
  // it (recordObservedBaseUrl pins the post-redirect origin as soon as one
  // request completes), so the answer is on its way.
  if (!first) {
    const remainingForPass = deadline - Date.now();
    const late = remainingForPass > 0 ? await awaitResolveWithin(pending, remainingForPass) : null;
    return traced(late ?? { url: "", source: "not_found" });
  }

  // A miss. When every provider actually answered and none had a native
  // stream, running them again changes nothing unless the published domains
  // moved — that is what makes "Not available" arrive after one pass for a
  // title that is genuinely on no provider. But a pass in which a request got
  // no answer proved nothing: the fetchers read a timeout as "no results", and
  // that is the "Not available, then it plays on the second tap" report. Take
  // the second tap for the viewer.
  const sawTransientFailure = transientProviderFailures !== transientFailuresBefore;
  // A provider the breaker skipped was never asked. The retry asks it: a host
  // that is really down costs one more timeout, inside the same 20s ceiling.
  const sawSkip = providerSkips !== skipsBefore;
  if (sawSkip) reopenUnsettledProviders();
  if (Date.now() - startedAt > RESOLVER_SECOND_PASS_WITHIN_MS) return traced(first);
  const remaining = deadline - Date.now();

  const baseUrlsBefore = summariseProviderBaseUrls();
  await Promise.race([
    refreshProviderConfigs(),
    new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(RESOLVER_RETRY_REFRESH_TIMEOUT_MS, remaining))
    ),
  ]).catch(() => undefined);
  if (!sawTransientFailure && !sawSkip && summariseProviderBaseUrls() === baseUrlsBefore) return traced(first);

  const retryBudget = deadline - Date.now();
  if (retryBudget <= 0) return traced(first);

  passes.push({});
  const retry = await awaitResolveWithin(startResolvePass(request, passes[1]), retryBudget);
  return traced(retry ? preferResolution(first, retry) : first);
}

/**
 * How long a lower tier's native stream waits for a higher tier still running.
 * HDFilm answers in 1-3s when it has a title; past that, a Dizipal or Dizibal
 * stream already in hand is worth more than the chance of an HDFilm one.
 */
const PROVIDER_PRIORITY_GRACE_MS = 2_500;

/**
 * Answer with the highest-priority native stream among tiers that all run at
 * once. `tasks` is in priority order. A tier's hit wins as soon as every tier
 * above it has missed; a lower tier's hit waits at most `graceMs` for the ones
 * above it. Resolves null when every tier misses. Never rejects.
 */
function firstNativeByPriority(
  tasks: Array<Promise<WebPlayerResult | null>>,
  graceMs: number,
  isWorthWaitingFor?: (index: number) => boolean
): Promise<WebPlayerResult | null> {
  return firstHitByPriority(tasks, graceMs, (value) => Boolean(value?.streamUrl), isWorthWaitingFor);
}

/** `firstNativeByPriority` for any kind of answer; `isHit` says which ones count. */
function firstHitByPriority<T>(
  tasks: Array<Promise<T | null>>,
  graceMs: number,
  isHit: (value: T | null) => boolean,
  /**
   * Whether the tier at `index`, still running, could yet answer inside the
   * grace. Asked each time a tier finishes; a hit waits only for the tiers
   * above it that say yes.
   */
  isWorthWaitingFor: (index: number) => boolean = () => true
): Promise<T | null> {
  const outcomes: Array<{ done: boolean; value: T | null }> = tasks.map(() => ({
    done: false,
    value: null,
  }));
  const bestFinishedHit = () => outcomes.find((outcome) => outcome.done && outcome.value)?.value ?? null;

  return new Promise((resolve) => {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let answered = false;
    const answer = (value: T | null) => {
      if (answered) return;
      answered = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(value);
    };

    const evaluate = () => {
      for (const outcome of outcomes) {
        if (!outcome.done) break;
        if (outcome.value) return answer(outcome.value);
      }
      if (outcomes.every((outcome) => outcome.done)) return answer(null);
      const best = outcomes.findIndex((outcome) => outcome.done && outcome.value);
      if (best === -1) return;
      const heldBack = outcomes.some((outcome, index) => index < best && !outcome.done && isWorthWaitingFor(index));
      if (!heldBack) return answer(outcomes[best].value);
      if (!graceTimer) graceTimer = setTimeout(() => answer(bestFinishedHit()), graceMs);
    };

    tasks.forEach((task, index) => {
      void task
        .catch(() => null)
        .then((value) => {
          outcomes[index] = { done: true, value: isHit(value) ? value : null };
          evaluate();
        });
    });
  });
}

function toDizipalWebPlayerResult(dizipalResult: DizipalResolveResult | null): WebPlayerResult | null {
  // ONLY a real extracted stream counts. Dizipal's page and embed shells used
  // to be returned as playable results too, but those render the provider's
  // own Playerjs in a WebView — pre-roll ads and its own controls.
  if (!dizipalResult?.stream) return null;
  const { pageUrl, stream, embedUrl, qualityWarning } = dizipalResult;
  return {
    url: pageUrl,
    source: "dizipal_direct",
    streamUrl: stream.streamUrl,
    streamType: stream.streamType,
    poster: stream.poster,
    referer: stream.referer || "",
    embedUrl: embedUrl ?? undefined,
    subtitles: stream.subtitles,
    qualityWarning,
  };
}

/**
 * TMDB's Turkish title when it differs from both titles the request carries.
 * Cross-language titles ("Harry Potter and the Deathly Hallows" vs "Harry
 * Potter ve Ölüm Yadigârları") score too low against a Turkish-only listing,
 * so the Turkish tiers retry with it. Never rejects.
 */
function fetchTurkishAlternativeTitle(request: WebPlayerRequest): Promise<string | null> {
  if (!request.tmdbId) return Promise.resolve(null);
  const lookup = getTurkishAlternativeTitle(request.tmdbId, request.mediaType)
    .then((alt) => (alt && alt !== request.title && alt !== request.originalTitle ? alt : null))
    .catch(() => null);
  return settleWithin(lookup, TURKISH_TITLE_WAIT_MS);
}

/**
 * How long the tiers wait for TMDB's Turkish title, counted from the start of
 * the resolve. TMDB answers in well under a second; when it does not (its
 * client allows 12s per host), HDFilm and Dizipal sit on the lookup after their
 * own miss, long enough to hold "Not available" to the 20s ceiling.
 */
const TURKISH_TITLE_WAIT_MS = 4_000;

/**
 * Dizipal's whole tier, like Dizibal's and Kült Filmler's: up to a dozen
 * requests in a row have no bound of their own, and on a slow link they ran
 * past the resolver's ceiling with every other tier long finished.
 */
const DIZIPAL_TIER_TIMEOUT_MS = 12_000;

/** `task`'s answer, or null once `timeoutMs` has passed. Never rejects. */
function settleWithin<T>(task: Promise<T | null>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    void task
      .catch(() => null)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
  });
}

/** Dizipal's stream for the request, retried under the Turkish title. */
async function resolveDizipalStream(
  request: WebPlayerRequest,
  turkishTitle: Promise<string | null>
): Promise<WebPlayerResult | null> {
  const direct = toDizipalWebPlayerResult(await resolvePlayableDizipalUrl(request));
  if (direct) return direct;
  // The player is down: the Turkish title would be looked up for nothing.
  if (isProviderSkipped(DIZIPAL_PLAYER)) return null;
  const alt = await turkishTitle;
  if (!alt) return null;
  return toDizipalWebPlayerResult(
    await resolvePlayableDizipalUrl({ ...request, title: alt, originalTitle: undefined })
  );
}

/** HDFilm's steps in order; the furthest one a pass reached is the one reported. */
const HDFILM_STAGES = ["no_match", "no_episode", "no_page", "no_player", "no_stream"] as const;
type HdfilmStage = (typeof HDFILM_STAGES)[number];

async function resolveWebPlayerUrlInner(request: WebPlayerRequest, trace: PassTrace = {}): Promise<WebPlayerResult> {
  // Every tier starts at once and the answer follows tier priority (HDFilm →
  // Dizipal → FilmizleTV → Dizibal → Kült Filmler). They used to run one after another, so a title only
  // Dizibal had paid for HDFilm's search, both Turkish-title retries and
  // Dizipal's sweep first — the 10-15s "Watch" waits of Sept 2026.
  const isSeries = request.mediaType !== "movie";

  // Only a real extracted stream counts. An HDFilm page whose decoder yields
  // nothing used to be kept as a last-resort WebView result, which put the
  // user inside hdfilmcehennemi's own player. Playback is native or it is
  // "Not available"; the page is never a result.
  const considerHdFilmResult = (result: WebPlayerResult): WebPlayerResult | null =>
    result.streamUrl ? result : null;

  // Fetched once, and early, so no tier's retry waits for it.
  const turkishTitle = fetchTurkishAlternativeTitle(request);

  let hdfilmStage: HdfilmStage | null = null;
  const stoppedAt = (stage: HdfilmStage): null => {
    if (!hdfilmStage || HDFILM_STAGES.indexOf(stage) > HDFILM_STAGES.indexOf(hdfilmStage)) hdfilmStage = stage;
    return null;
  };

  const hdfilmStream = async (title: string, originalTitle?: string): Promise<WebPlayerResult | null> => {
    const match = await findBestHdFilmMatch(title, request.castNames ?? [], request.year, originalTitle);
    if (!match) return stoppedAt("no_match");
    if (isSeries) {
      if (!request.seasonNumber || !request.episodeNumber) return stoppedAt("no_episode");
      const episodeUrl = await findSeriesEpisodeUrl(match.url, request.seasonNumber, request.episodeNumber);
      if (!episodeUrl) return stoppedAt("no_episode");
      const episodeCheck = await checkVideoAvailability(episodeUrl);
      if (!episodeCheck.available) return stoppedAt(episodeCheck.reason ?? "no_player");
      return (
        considerHdFilmResult(
          buildHdFilmResult(episodeUrl, episodeCheck.qualityWarning, episodeCheck.nativeFallback)
        ) ?? stoppedAt("no_stream")
      );
    }
    const videoCheck = await checkVideoAvailability(match.url);
    if (!videoCheck.available) return stoppedAt(videoCheck.reason ?? "no_player");
    return (
      considerHdFilmResult(buildHdFilmResult(match.url, videoCheck.qualityWarning, videoCheck.nativeFallback)) ??
      stoppedAt("no_stream")
    );
  };

  // Each tier's outcome and time, for the resolve's telemetry.
  const timed = (
    tier: string,
    task: Promise<WebPlayerResult | null>,
    missLabel: () => string = () => "miss"
  ): Promise<WebPlayerResult | null> => {
    const tierStartedAt = Date.now();
    return task.then((value) => {
      trace[tier] = `${value?.streamUrl ? "hit" : missLabel()}/${Date.now() - tierStartedAt}`;
      return value;
    });
  };

  const hdfilmTier = async () => {
    // Closed to this network: not asked at all (see isHdfilmLegallyBlocked).
    if (isHdfilmLegallyBlocked()) return null;
    const direct = await hdfilmStream(request.title, request.originalTitle);
    if (direct || isHdfilmLegallyBlocked()) return direct;
    const alt = await turkishTitle;
    return alt ? hdfilmStream(alt) : null;
  };

  const dizipalTier = () => settleWithin(resolveDizipalStream(request, turkishTitle), DIZIPAL_TIER_TIMEOUT_MS);

  // FilmizleTV (filmizletv.to) serves multi-audio HLS through its vidmixi-style
  // embeds; resolved wholly on device (see the tier-3 section below).
  const filmizletvTier = () =>
    settleWithin(resolveFilmizletvStream(request, turkishTitle), FILMIZLETV_TIER_TIMEOUT_MS);

  // Dizibal serves HLS from its own player CDN (pilavyer*.top).
  const dizibalTier = async () => {
    const result = await resolveDirectWebPlayerFallback(request);
    return result.source === "not_found" ? null : result;
  };

  const kultfilmlerTier = () =>
    settleWithin(resolveKultfilmlerStream(request, turkishTitle), KULTFILMLER_TIER_TIMEOUT_MS);

  const result = await firstNativeByPriority(
    [
      timed("hd", hdfilmTier(), () => (isHdfilmLegallyBlocked() ? "legal" : hdfilmStage ?? "miss")),
      timed("dp", dizipalTier()),
      timed("fz", filmizletvTier()),
      timed("db", dizibalTier()),
      timed("kf", kultfilmlerTier()),
    ],
    PROVIDER_PRIORITY_GRACE_MS,
    // Dizipal is the second tier (index 1).
    (index) => index !== 1 || !isDizipalTooSlowToWaitFor()
  );
  return result ?? { url: "", source: "not_found" };
}

/**
 * A native stream of the same title from a provider OTHER than HDFilm — for
 * when an HDFilm stream resolved but will not play on this device. Dizipal,
 * FilmizleTV and Dizibal are asked at once, preferred in that order. Never
 * throws; answers `not_found` when none has it within the budget.
 */
export async function resolveNativeAlternativeToHdFilm(request: WebPlayerRequest): Promise<WebPlayerResult> {
  const turkishTitle = fetchTurkishAlternativeTitle(request);
  const dizipal = Promise.race([
    resolveDizipalStream(request, turkishTitle),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), DIRECT_FALLBACK_TIMEOUT_MS)),
  ]);
  const result = await firstNativeByPriority(
    [
      dizipal,
      settleWithin(resolveFilmizletvStream(request, turkishTitle), FILMIZLETV_TIER_TIMEOUT_MS),
      resolveDirectWebPlayerFallback(request),
    ],
    PROVIDER_PRIORITY_GRACE_MS,
    (index) => index !== 0 || !isDizipalTooSlowToWaitFor()
  );
  return result ?? { url: "", source: "not_found" };
}

// ===========================================================================
// Tier 3 — FilmizleTV scraper (filmizletv.to, on-device, residential IP)
// ===========================================================================
//
// A Laravel catalogue (Turkish titles, English `orj` name alongside) that
// carries dual-audio HLS. Everything resolves on device, no WebView:
//
//   1. GET /arama?q={title}   (the header search box; plain GET, no CSRF)
//        → an HTML grid of `<a class="tv-afis" href="/film|dizi/{slug}">` cards,
//        each with the Turkish title (`span.ad`), the original/English name
//        (`span.orj`) and the year (in the poster `alt`). The search matches
//        either name; scoring ranks both against the request.
//   2. The watch page: the film url itself, or `{dizi url}/sezon-{S}/bolum-{E}`.
//        Its HTML carries a CSRF meta token and an Alpine component
//        `bx(JSON.parse('[{"i":<partId>,"s":"<signed token>"}]'))` — one entry
//        per source/part. A page with no `bx(...)` is trailer-only (unreleased).
//   3. POST /px  with `i` + `s` (form-encoded), `X-CSRF-TOKEN` (the meta token)
//        and `X-Requested-With: XMLHttpRequest`. The session cookie the page GET
//        set rides the native cookie jar. → { "u": "<embed url>", "pr": [ads] }.
//        403/404 is the site's answer (bad/expired token), not an outage.
//   4. The embed (vidmixi.com and same-engine hosts): GET it, find the inline
//        `bePlayer('<passphrase>', '{"ct","iv","s"}')` call, decrypt it
//        (CryptoJS OpenSSL AES-256-CBC, passphrase KDF → `opensslAes.ts`) to
//        the player `setparams`, whose `video_location` is the HLS master and
//        `strSubtitles` the WebVTT tracks. An embed host whose page carries no
//        `bePlayer(...)` is one this resolver does not decode → the title falls
//        through to Dizibal.
//
// Result is a `source:"direct"` WebPlayerResult (`provider:"filmizletv"`) with a
// plain HLS URL, so it flows through PlayerScreen's native-video path with no special-casing.

const FILMIZLETV = "FilmizleTV";

const FILMIZLETV_HEADERS = {
  Accept: "text/html,application/xhtml+xml,*/*",
  "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.8",
  "User-Agent": UA,
};

const FILMIZLETV_REQUEST_TIMEOUT_MS = 6_000;
// The whole tier: search + page + /px + embed are up to four requests in a row
// with no bound of their own; on a slow link they must not outrun the resolver.
const FILMIZLETV_TIER_TIMEOUT_MS = 12_000;
// A Turkish listing whose name does not already settle it is worth opening only
// so often; FilmizleTV's search names both titles, so this is rarely reached.
const FILMIZLETV_TITLE_SCORE_FLOOR = 70;

type FilmizletvCandidate = {
  kind: "film" | "dizi";
  url: string;
  title: string;
  original: string;
  year: string | null;
  titleScore: number;
};
type FilmizletvPart = { i: number; s: string };
type FilmizletvEmbedStream = { streamUrl: string; referer: string; subtitles: SubtitleTrack[] };

function filmizletvBaseUrl(): string {
  return getProviderConfig("filmizletv").baseUrl.replace(/\/+$/, "");
}
function filmizletvReferer(): string {
  return getProviderConfig("filmizletv").referer || `${filmizletvBaseUrl()}/`;
}

/** FilmizleTV-flavoured `providerGet`, so the breaker covers the third tier too. */
function filmizletvGet<T = string>(
  url: string,
  config: Parameters<typeof axios.get>[1]
): Promise<import("axios").AxiosResponse<T>> {
  return providerGet<T>(FILMIZLETV, url, config);
}

/**
 * The result cards of an /arama page, ranked against the request. Only cards of
 * the requested kind (film for a movie, dizi for a series) are considered, and a
 * card whose year is outside tolerance is dropped — the search is loose. Pure
 * (no network) so it is unit-testable.
 */
function rankFilmizletvResults(html: string, request: WebPlayerRequest): FilmizletvCandidate[] {
  const base = filmizletvBaseUrl();
  const wantedKind = request.mediaType === "movie" ? "film" : "dizi";
  const candidates: FilmizletvCandidate[] = [];
  const seen = new Set<string>();
  const cardRe =
    /<a\b[^>]*\bhref="([^"]*\/(film|dizi)\/[^"]+)"[^>]*\bclass="[^"]*\btv-afis\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(cardRe)) {
    const kind = match[2].toLowerCase() as "film" | "dizi";
    if (kind !== wantedKind) continue;
    let url = match[1];
    if (!/^https?:\/\//i.test(url)) url = `${base}${url.startsWith("/") ? "" : "/"}${url}`;
    url = url.replace(/\/+$/, "");
    if (!url.startsWith(base) || seen.has(url)) continue;
    const inner = match[3];
    const alt = inner.match(/alt="([^"]*)"/i)?.[1] ?? "";
    const title = decodeHtmlEntities(inner.match(/class="ad"[^>]*>([^<]*)</i)?.[1] ?? "").trim();
    const original = decodeHtmlEntities(inner.match(/class="orj"[^>]*>([^<]*)</i)?.[1] ?? "").trim();
    const year = (alt.match(/\((\d{4})\)/) ?? inner.match(/\b((?:19|20)\d{2})\b/))?.[1] ?? null;
    if (isYearIncompatible(year, request.year ?? null)) continue;
    let titleScore = 0;
    for (const name of [original, title]) {
      if (!name) continue;
      titleScore = Math.max(titleScore, scoreMatch(name, request.title, request.year));
      if (request.originalTitle) {
        titleScore = Math.max(titleScore, scoreMatch(name, request.originalTitle, request.year));
      }
    }
    seen.add(url);
    candidates.push({ kind, url, title, original, year, titleScore });
  }
  return candidates.sort((a, b) => b.titleScore - a.titleScore);
}

/**
 * The title page whose identity matches the request. The site's search matches
 * its listing literally, punctuation included: "…Deathly Hallows: Part 1" finds
 * nothing because it is listed "…Deathly Hallows - Part 1". So the shared query
 * plan's bare names are swept (narrow spellings first, then the name before the
 * colon and the most distinctive word) and the film is picked here by score. Its
 * year-qualified variants can never match a literal search, and the site answers
 * 429 after some fifteen searches in a short while, which ends the sweep.
 */
async function findFilmizletvTitle(request: WebPlayerRequest): Promise<string | null> {
  const { queries, bareTitleCount } = generateSearchQueries(request.title, request.year, request.originalTitle);

  for (const q of queries.slice(0, bareTitleCount)) {
    try {
      const response = await filmizletvGet<string>(`${filmizletvBaseUrl()}/arama`, {
        timeout: FILMIZLETV_REQUEST_TIMEOUT_MS,
        responseType: "text",
        headers: { ...FILMIZLETV_HEADERS, Referer: filmizletvReferer() },
        params: { q },
      });
      recordObservedBaseUrl("filmizletv", getResponseFinalOrigin(response));
      const ranked = rankFilmizletvResults(String(response.data ?? ""), request);
      if (ranked[0]?.titleScore >= FILMIZLETV_TITLE_SCORE_FLOOR) return ranked[0].url;
    } catch (error: any) {
      debugLog(`[WebPlayer:filmizletv] search "${q}" failed: ${error?.response?.status ?? error?.code ?? "?"}`);
      if (error?.response?.status === 429 || isProviderSkipped(FILMIZLETV)) return null;
    }
  }
  return null;
}

/** The CSRF meta token a watch page carries, for the /px POST. Pure. */
function extractFilmizletvCsrf(html: string): string | null {
  return html.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i)?.[1] ?? null;
}

/**
 * The `bx(JSON.parse('[…]'))` source parts on a watch page. The argument is a
 * single-quoted JS string in which the JSON's double quotes are written `\u0022`.
 * Pure (no network) so it is unit-testable.
 */
function extractFilmizletvParts(html: string): FilmizletvPart[] {
  const raw = html.match(/bx\(JSON\.parse\('([\s\S]*?)'\)\)/)?.[1];
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/\\u0022/g, '"').replace(/\\\//g, "/"));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const parts: FilmizletvPart[] = [];
  for (const entry of parsed) {
    const i = (entry as { i?: unknown })?.i;
    const s = (entry as { s?: unknown })?.s;
    if (typeof i === "number" && typeof s === "string" && s) parts.push({ i, s });
  }
  return parts;
}

/**
 * POST /px for one part and return the embed URL it hands back. 403/404 is the
 * site's own "no" (an expired or bad token), not an outage, so it does not trip
 * the breaker; anything else is a request failure the breaker should see.
 */
async function fetchFilmizletvEmbedUrl(
  pageUrl: string,
  csrf: string,
  part: FilmizletvPart
): Promise<string | null> {
  if (isProviderSkipped(FILMIZLETV)) return null;
  const base = filmizletvBaseUrl();
  try {
    const body = `i=${encodeURIComponent(String(part.i))}&s=${encodeURIComponent(part.s)}`;
    const response = await axios.post<{ u?: string }>(`${base}/px`, body, {
      timeout: FILMIZLETV_REQUEST_TIMEOUT_MS,
      responseType: "json",
      headers: {
        ...FILMIZLETV_HEADERS,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-CSRF-TOKEN": csrf,
        "X-Requested-With": "XMLHttpRequest",
        Origin: base,
        Referer: pageUrl,
      },
    });
    noteProviderAnswered(FILMIZLETV);
    const u = response.data?.u;
    return typeof u === "string" && /^https?:\/\//i.test(u) ? u : null;
  } catch (error: any) {
    const status = error?.response?.status;
    if (status !== 403 && status !== 404) {
      noteProviderFailure(error);
      noteProviderSilence(FILMIZLETV, error);
    }
    debugLog(`[WebPlayer:filmizletv] /px failed: ${status ?? error?.code ?? "?"}`);
    return null;
  }
}

/**
 * The `bePlayer('<passphrase>','<payload>')` call an embed page carries, and the
 * player `setparams` it decrypts to. `payload` is a CryptoJS salted JSON
 * (`{ ct, iv, s }`); the passphrase is the OpenSSL KDF passphrase. Returns the
 * parsed config, or null when the call is absent or does not decrypt. Pure.
 */
function decryptBePlayerConfig(html: string): Record<string, any> | null {
  const call = html.match(/bePlayer\(\s*'([^']+)'\s*,\s*'([^']*)'/);
  if (!call) return null;
  let payload: { ct?: unknown; s?: unknown };
  try {
    payload = JSON.parse(call[2].replace(/\\\//g, "/"));
  } catch {
    return null;
  }
  if (typeof payload?.ct !== "string" || typeof payload?.s !== "string") return null;
  const ciphertext = base64ToBytes(payload.ct);
  if (!ciphertext) return null;
  const plain = decryptOpenSslAes(call[1], payload.s, ciphertext);
  if (!plain?.length) return null;
  try {
    const text = decodeURIComponent(Array.from(plain, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""));
    const config = JSON.parse(text);
    return config && typeof config === "object" ? config : null;
  } catch {
    return null;
  }
}

/** The HLS URL + WebVTT subtitles out of a decrypted `setparams`. Pure. */
function readBePlayerStream(config: Record<string, any>, embedUrl: string): FilmizletvEmbedStream | null {
  const raw = typeof config.video_location === "string" ? config.video_location.trim() : "";
  if (!raw) return null;
  let streamUrl: string;
  let embedOrigin: string;
  try {
    embedOrigin = new URL(embedUrl).origin;
    streamUrl = new URL(raw, `${embedOrigin}/`).toString();
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(streamUrl)) return null;

  const subtitles: SubtitleTrack[] = [];
  const subs = Array.isArray(config.strSubtitles) ? config.strSubtitles : [];
  for (const sub of subs) {
    const file = typeof sub?.file === "string" ? sub.file.trim() : "";
    if (!file) continue;
    let url: string;
    try {
      url = new URL(file, `${embedOrigin}/`).toString();
    } catch {
      continue;
    }
    const label = typeof sub?.label === "string" && sub.label.trim() ? sub.label.trim() : "Altyazı";
    const langRaw = typeof sub?.language === "string" ? sub.language : "";
    const lang = /^[a-z]{2,3}$/i.test(langRaw) ? langRaw.toLowerCase() : "und";
    subtitles.push({ url, label, lang });
  }
  return { streamUrl, referer: `${embedOrigin}/`, subtitles };
}

/** ExoPlayer reads BANDWIDTH as a 32-bit int and throws the playlist out above this. */
const MAX_HLS_BANDWIDTH = 2_147_483_647;

/**
 * A master playlist the player can parse, or null when it already is one.
 * vidmixi writes some bandwidths a thousand times too large (2542739000 for
 * 2.5 Mbps); all of them are scaled together so variants keep their order. Links
 * become absolute because the copy no longer has an address to resolve against.
 */
function repairHlsMasterBandwidth(master: string, masterUrl: string): string | null {
  const attribute = /(BANDWIDTH=)(\d+)/g;
  const oversized = [...master.matchAll(attribute)].some((match) => Number(match[2]) > MAX_HLS_BANDWIDTH);
  if (!oversized) return null;
  const absolute = (href: string) => toAbsoluteUrl(masterUrl, href) ?? href;
  return master
    .split(/\r?\n/)
    .map((line) => {
      if (!line.startsWith("#")) return line.trim() ? absolute(line.trim()) : line;
      return line
        .replace(attribute, (_, name: string, value: string) => `${name}${Math.round(Number(value) / 1000)}`)
        .replace(/URI="([^"]+)"/g, (_, href: string) => `URI="${absolute(href)}"`);
    })
    .join("\n");
}

/**
 * The stream address to hand the player: the host's own, or, when its master
 * needs repairing, the repaired copy as a data: URI. expo-video sends no custom
 * headers for a non-http source; vidmixi's playlists and segments ask for none
 * (checked 2027-01-02). Base64, since ExoPlayer splits a data: URI on commas.
 */
async function playableFilmizletvStreamUrl(stream: FilmizletvEmbedStream): Promise<string> {
  try {
    const response = await axios.get<string>(stream.streamUrl, {
      timeout: STREAM_PREFLIGHT_TIMEOUT_MS,
      responseType: "text",
      headers: streamRequestHeaders(stream.referer),
    });
    const repaired = repairHlsMasterBandwidth(String(response.data ?? ""), stream.streamUrl);
    if (!repaired) return stream.streamUrl;
    const latin1 = encodeURIComponent(repaired).replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16))
    );
    return `data:application/x-mpegURL;base64,${btoa(latin1)}`;
  } catch {
    return stream.streamUrl;
  }
}

/** Resolve one embed URL (vidmixi and same-engine hosts) to a native HLS stream. */
async function resolveFilmizletvEmbed(embedUrl: string): Promise<FilmizletvEmbedStream | null> {
  let host: string;
  try {
    host = new URL(embedUrl).host;
  } catch {
    return null;
  }
  try {
    // A dead embed host has its own breaker, so it never gets the FilmizleTV
    // site itself skipped (the "Dizipal embed <host>" pattern).
    const response = await providerGet<string>(`${FILMIZLETV} embed ${host}`, embedUrl, {
      timeout: FILMIZLETV_REQUEST_TIMEOUT_MS,
      responseType: "text",
      headers: { ...FILMIZLETV_HEADERS, Referer: filmizletvReferer() },
    });
    const html = typeof response.data === "string" ? response.data : "";
    const config = decryptBePlayerConfig(html);
    if (!config) {
      debugLog(`[WebPlayer:filmizletv] embed ${host}: no decodable bePlayer config`);
      return null;
    }
    const stream = readBePlayerStream(config, embedUrl);
    return stream && { ...stream, streamUrl: await playableFilmizletvStreamUrl(stream) };
  } catch (error: any) {
    debugLog(`[WebPlayer:filmizletv] embed ${host} failed: ${error?.response?.status ?? error?.code ?? "?"}`);
    return null;
  }
}

/** FilmizleTV's stream for the request, retried under the Turkish title. */
async function resolveFilmizletvStream(
  request: WebPlayerRequest,
  turkishTitle: Promise<string | null>
): Promise<WebPlayerResult | null> {
  const direct = await resolveFilmizletvFor(request);
  if (direct) return direct;
  if (isProviderSkipped(FILMIZLETV)) return null;
  const alt = await turkishTitle;
  if (!alt) return null;
  return resolveFilmizletvFor({ ...request, title: alt, originalTitle: undefined });
}

async function resolveFilmizletvFor(request: WebPlayerRequest): Promise<WebPlayerResult | null> {
  const isSeries = request.mediaType !== "movie";
  if (isSeries && (!request.seasonNumber || !request.episodeNumber)) return null;

  const titleUrl = await findFilmizletvTitle(request);
  if (!titleUrl) {
    debugLog("[WebPlayer:filmizletv] no matching title");
    return null;
  }

  const pageUrl = isSeries ? `${titleUrl}/sezon-${request.seasonNumber}/bolum-${request.episodeNumber}` : titleUrl;
  let pageHtml: string | null = null;
  try {
    const response = await filmizletvGet<string>(pageUrl, {
      timeout: FILMIZLETV_REQUEST_TIMEOUT_MS,
      responseType: "text",
      headers: { ...FILMIZLETV_HEADERS, Referer: filmizletvReferer() },
    });
    recordObservedBaseUrl("filmizletv", getResponseFinalOrigin(response));
    pageHtml = typeof response.data === "string" ? response.data : null;
  } catch (error: any) {
    debugLog(`[WebPlayer:filmizletv] page ${pageUrl} failed: ${error?.response?.status ?? error?.code ?? "?"}`);
    return null;
  }
  if (!pageHtml) return null;

  const csrf = extractFilmizletvCsrf(pageHtml);
  const parts = extractFilmizletvParts(pageHtml);
  if (!csrf || parts.length === 0) {
    // No parts means a trailer-only (unreleased) page; no CSRF means the page
    // shape changed. Either way there is nothing to play here.
    debugLog(`[WebPlayer:filmizletv] ${pageUrl}: csrf=${Boolean(csrf)} parts=${parts.length}`);
    return null;
  }

  for (const part of parts) {
    const embedUrl = await fetchFilmizletvEmbedUrl(pageUrl, csrf, part);
    if (!embedUrl) continue;
    const stream = await resolveFilmizletvEmbed(embedUrl);
    if (!stream) continue;
    debugLog(`[WebPlayer:filmizletv] resolved m3u8 for ${request.title} via ${pageUrl}`);
    return {
      url: pageUrl,
      // "direct" is what PlayerScreen plays natively; `provider` names the site.
      source: "direct",
      provider: "filmizletv",
      streamUrl: stream.streamUrl,
      streamType: "m3u8",
      referer: stream.referer,
      embedUrl,
      subtitles: stream.subtitles,
    };
  }
  return null;
}

// ===========================================================================
// Tier 4 — Dizibal scraper (on-device, residential IP)
// ===========================================================================
//
// Dizibal rebuilt its site in Sept 2026 (Laravel). The JSON API this resolver
// used (/api/movies, /api/series, /api/anime, /api/stream/embed) is GONE —
// every route answers 404 — so it now reads the pages a browser reads:
//
//   1. GET /ara/oneri?q={title}   (the header search box; Accept: application/json)
//        → { movies: [...], series: [...], anime: [...] }, each item
//        { title, alt, url, year, badge }. `title` is the Turkish release name
//        ("Başlangıç") and `alt` the English one ("Inception"), null when they
//        are the same; the search matches either. `year` is a number. Anime has
//        its own list, with /anime/{slug} urls. Until 2026-12 an item was
//        { title, url, meta } — `meta` "Film · 2025" / "Dizi · 2005" — with no
//        `alt` and anime inside `series`; both shapes are read. No TMDB/IMDb
//        ids anywhere, and the search is loose (a dozen "The …" titles for
//        "the office").
//   2. The watch page: the movie url itself, or
//        {series url}/season/{S}/episode/{E} (404 when the episode is missing).
//        A title page's JSON-LD carries `name` plus the English `alternateName`.
//   3. The page's player box, by `data-player-type`:
//        "embed"  → <div data-pv="{slug}"> + <script src="https://{host}/assets/js/core.js">;
//                   GET https://{host}/assets/js/s.php?s={slug} is origin-locked
//                   (403 unless the Referer is the Dizibal origin) and its
//                   `window.__PLAYER__` JSON carries `stream` — an AES-128 HLS
//                   playlist whose token lives ~7 days and which plays without a
//                   Referer — and `subs` [{ src, label, lang }] (WebVTT).
//        "direct" → <video data-src="{base}/video/bolum/{id}">, a range-served MP4.
//                   Some ids 502 or hang upstream, so it is probed before use.
//        "none"   → nothing to play.
//
// Result is a regular source:"direct" WebPlayerResult so it flows through
// the existing PlayerScreen native-video path with no special-casing.

const DIZIBAL_HEADERS = {
  Accept: "application/json,text/plain,*/*",
  "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.8",
  "User-Agent":
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
};

const DIZIBAL_REQUEST_TIMEOUT_MS = 5_000;
// The series player host (pilavyerplay.top) takes 4-10s to answer s.php
// (measured 2026-09-25); at 5s it timed out, and two timeouts had the breaker
// skip it for every title after. The movie host (play2.) answers in 0.2s.
const DIZIBAL_PLAYER_TIMEOUT_MS = 10_000;
// A title the listing names in Turkish can only be confirmed on its own page;
// cap how many such pages one search may open.
const DIZIBAL_MAX_PAGE_CHECKS = 3;

type DizibalSuggestion = {
  title?: string;
  /** The English name, when the listing is under a Turkish one. */
  alt?: string | null;
  url?: string;
  year?: number | string | null;
  /** The older answer's "Film · 2025". */
  meta?: string;
};
type DizibalSuggestResponse = {
  movies?: DizibalSuggestion[];
  series?: DizibalSuggestion[];
  anime?: DizibalSuggestion[];
};
type DizibalCandidate = { title: string; url: string; year: string | null; titleScore: number };
type DizibalPlayerBox =
  | { type: "embed"; slug: string; playerOrigin: string }
  | { type: "direct"; src: string }
  | { type: "none" };
type DizibalSubtitle = { url: string; label: string; lang: string };

function dizibalBaseUrl(): string {
  return getProviderConfig("dizibal").baseUrl.replace(/\/+$/, "");
}
function dizibalReferer(): string {
  return getProviderConfig("dizibal").referer || `${dizibalBaseUrl()}/`;
}

function scoreDizibalNames(names: Array<string | null | undefined>, request: WebPlayerRequest): number {
  let best = 0;
  for (const name of names) {
    if (!name) continue;
    best = Math.max(best, scoreMatch(name, request.title));
    if (request.originalTitle) best = Math.max(best, scoreMatch(name, request.originalTitle));
  }
  return best;
}

/**
 * Candidates from one /ara/oneri answer, best first. A listing whose year is
 * outside tolerance is never a candidate — Dizibal's search returns loose
 * matches, and a same-named title from another year is a different film.
 * Pure (no network) so it is unit-testable.
 */
function rankDizibalSuggestions(
  response: DizibalSuggestResponse | null | undefined,
  request: WebPlayerRequest,
): DizibalCandidate[] {
  // Anime FILMS are listed as one-episode anime series ("Jujutsu Kaisen 0
  // Movie" → /anime/jujutsu-kaisen-0-movie/season/1/episode/1), so a movie
  // request also looks at /anime/ entries; films come first on a tie.
  const series = [...(response?.series ?? []), ...(response?.anime ?? [])];
  const items = request.mediaType === "movie" ? [...(response?.movies ?? []), ...series] : series;
  const wantedPath = request.mediaType === "movie" ? /\/(movie|anime)\/[^/?#]+\/?$/ : /\/(series|anime)\/[^/?#]+\/?$/;
  const candidates: DizibalCandidate[] = [];
  for (const item of items) {
    if (!item?.title || !item.url || !wantedPath.test(item.url)) continue;
    const year = String(item.year ?? item.meta ?? "").match(/\b(?:19|20)\d{2}\b/)?.[0] ?? null;
    if (isYearIncompatible(year, request.year ?? null)) continue;
    candidates.push({
      title: item.title,
      url: item.url.replace(/\/+$/, ""),
      year,
      // `alt` settles a Turkish listing here, without opening its page.
      titleScore: scoreDizibalNames([item.title, item.alt], request),
    });
  }
  return candidates.sort((a, b) => b.titleScore - a.titleScore);
}

/** `name` / `alternateName` of the Movie or TVSeries JSON-LD block on a title page. */
function readDizibalPageNames(html: string): string[] {
  const names: string[] = [];
  for (const block of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
    let data: any;
    try { data = JSON.parse(block[1]); } catch { continue; }
    const nodes: any[] = Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
    for (const node of nodes) {
      if (node?.["@type"] !== "Movie" && node?.["@type"] !== "TVSeries") continue;
      for (const value of [node.name, node.alternateName].flat()) {
        if (typeof value === "string" && value.trim()) names.push(value.trim());
      }
    }
  }
  return names;
}

/** Which player a watch page mounts. Pure (no network) so it is unit-testable. */
function extractDizibalPlayerBox(html: string): DizibalPlayerBox | null {
  const type = html.match(/data-player-type="([a-z]+)"/i)?.[1]?.toLowerCase();
  if (type === "embed") {
    const slug = html.match(/data-pv="([^"]+)"/)?.[1];
    const core = html.match(/<script[^>]+src="(https:\/\/[^"/]+)\/(?:assets\/js\/core|e\/c)\.js/i)?.[1];
    return slug && core ? { type: "embed", slug, playerOrigin: core } : null;
  }
  if (type === "direct") {
    const src = html.match(/<video[^>]*\sdata-src="(https?:\/\/[^"]+)"/i)?.[1];
    return src ? { type: "direct", src: src.replace(/&amp;/g, "&") } : null;
  }
  return type === "none" ? { type: "none" } : null;
}

/**
 * The stream and subtitles out of the player page's `window.__PLAYER__` JSON.
 * Pure (no network) so it is unit-testable.
 */
function extractPilavyerPlayerConfig(html: string): { stream: string; subtitles: DizibalSubtitle[] } | null {
  const raw = html.match(/window\.__PLAYER__\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/)?.[1];
  if (!raw) return null;
  let config: any;
  try { config = JSON.parse(raw); } catch { return null; }
  if (typeof config?.stream !== "string" || !/^https:\/\//i.test(config.stream)) return null;

  const subtitles: DizibalSubtitle[] = [];
  for (const sub of Array.isArray(config.subs) ? config.subs : []) {
    if (typeof sub?.src !== "string" || !/^https:\/\//i.test(sub.src)) continue;
    const label = typeof sub.label === "string" && sub.label.trim() ? sub.label.trim() : "Altyazı";
    const lang = typeof sub.lang === "string" && /^[a-z]{2,3}$/i.test(sub.lang) ? sub.lang.toLowerCase() : "und";
    subtitles.push({ url: sub.src, label, lang });
  }
  return { stream: config.stream, subtitles };
}

async function fetchDizibalPage(url: string): Promise<string | null> {
  try {
    const response = await dizibalGet<string>(url, {
      timeout: DIZIBAL_REQUEST_TIMEOUT_MS,
      responseType: "text",
      headers: { ...DIZIBAL_HEADERS, Accept: "text/html,*/*", Referer: dizibalReferer() },
    });
    recordObservedBaseUrl("dizibal", getResponseFinalOrigin(response));
    return typeof response.data === "string" ? response.data : null;
  } catch (error: any) {
    debugLog(`[WebPlayer:dizibal] page ${url} failed: ${error?.response?.status ?? error?.code ?? "?"}`);
    return null;
  }
}

/** The title page (movie or series) whose identity matches the request. */
async function findDizibalTitle(request: WebPlayerRequest): Promise<{ url: string; html: string | null } | null> {
  const queries = [request.title];
  if (request.originalTitle && request.originalTitle !== request.title) queries.push(request.originalTitle);

  let pageChecks = 0;
  const checked = new Set<string>();
  for (const q of queries) {
    let response: DizibalSuggestResponse | null = null;
    try {
      const reply = await dizibalGet<DizibalSuggestResponse>(`${dizibalBaseUrl()}/ara/oneri`, {
        timeout: DIZIBAL_REQUEST_TIMEOUT_MS,
        headers: { ...DIZIBAL_HEADERS, Accept: "application/json", Referer: dizibalReferer() },
        params: { q },
      });
      recordObservedBaseUrl("dizibal", getResponseFinalOrigin(reply));
      response = reply.data;
    } catch (error: any) {
      debugLog(`[WebPlayer:dizibal] search "${q}" failed: ${error?.response?.status ?? error?.code ?? "?"}`);
      continue;
    }

    for (const candidate of rankDizibalSuggestions(response, request)) {
      // The listing already names it — no need to open the page to know.
      if (candidate.titleScore >= 70) return { url: candidate.url, html: null };
      // Otherwise the listing is a Turkish name: only the page's English
      // alternateName can say whether it is the requested title.
      if (checked.has(candidate.url) || pageChecks >= DIZIBAL_MAX_PAGE_CHECKS) continue;
      checked.add(candidate.url);
      pageChecks++;
      const html = await fetchDizibalPage(candidate.url);
      if (html && scoreDizibalNames(readDizibalPageNames(html), request) >= 70) {
        return { url: candidate.url, html };
      }
    }
  }
  return null;
}

/**
 * Some /video/bolum ids 502 or hang upstream; a HEAD tells them apart cheaply.
 *
 * On dizibal.icu (2026-12-26) every such file answers 413 to a HEAD, to a plain
 * GET and to an open-ended `Range: bytes=0-`, and 206 only to a bounded range.
 * The native player asks open-ended, so it could not play them: the HEAD
 * failing is the right answer for now, and these titles (the anime films) are
 * "not found" on Dizibal until the site serves them whole again. Do not swap
 * this for a bounded-range probe: it passes, and the player then fails.
 */
async function isDizibalDirectSourceLive(src: string): Promise<boolean> {
  try {
    await axios.head(src, {
      timeout: DIZIBAL_REQUEST_TIMEOUT_MS,
      headers: { ...DIZIBAL_HEADERS, Accept: "*/*", Referer: dizibalReferer() },
    });
    return true;
  } catch {
    return false;
  }
}

async function resolveDizibalStream(
  request: WebPlayerRequest,
): Promise<WebPlayerResult | null> {
  const title = await findDizibalTitle(request);
  if (!title) {
    debugLog("[WebPlayer:dizibal] no matching title");
    return null;
  }

  let watchHtml: string | null;
  if (/\/movie\/[^/]+$/.test(title.url)) {
    watchHtml = title.html ?? (await fetchDizibalPage(title.url));
  } else {
    // Series and anime play from an episode page; an anime film is episode 1×1.
    const season = request.mediaType === "movie" ? 1 : request.seasonNumber;
    const episode = request.mediaType === "movie" ? 1 : request.episodeNumber;
    if (!season || !episode) return null;
    watchHtml = await fetchDizibalPage(`${title.url}/season/${season}/episode/${episode}`);
  }
  const box = watchHtml ? extractDizibalPlayerBox(watchHtml) : null;
  if (!box || box.type === "none") {
    debugLog(`[WebPlayer:dizibal] no player on ${title.url}`);
    return null;
  }

  if (box.type === "direct") {
    if (!(await isDizibalDirectSourceLive(box.src))) return null;
    debugLog(`[WebPlayer:dizibal] resolved direct mp4 for ${request.title} via ${title.url}`);
    return {
      url: box.src,
      source: "direct",
      streamUrl: box.src,
      streamType: "mp4",
      referer: dizibalReferer(),
    };
  }

  try {
    // Its own breaker: a slow player host (pilavyer*) must not get the whole
    // Dizibal site skipped, which it did when it shared the site's.
    const response = await providerGet<string>(
      "Dizibal player",
      `${box.playerOrigin}/assets/js/s.php?s=${encodeURIComponent(box.slug)}`,
      {
        timeout: DIZIBAL_PLAYER_TIMEOUT_MS,
        responseType: "text",
        // Origin-locked: the embed iframe sends only the site origin as Referer.
        headers: { ...DIZIBAL_HEADERS, Accept: "text/html,*/*", Referer: `${dizibalBaseUrl()}/` },
      },
    );
    const player = typeof response.data === "string" ? extractPilavyerPlayerConfig(response.data) : null;
    if (!player) return null;
    debugLog(`[WebPlayer:dizibal] resolved m3u8 for ${request.title} via ${title.url}`);
    return {
      url: player.stream,
      source: "direct",
      streamUrl: player.stream,
      streamType: "m3u8",
      referer: `${box.playerOrigin}/`,
      subtitles: player.subtitles,
    };
  } catch (error: any) {
    debugLog(`[WebPlayer:dizibal] player ${box.slug} failed: ${error?.response?.status ?? error?.code ?? "?"}`);
    return null;
  }
}

/** Resolve a third-source stream after the Dizipal CDN fails (or for proactive prefetch). */
export async function resolveDirectWebPlayerFallback(
  request: WebPlayerRequest,
): Promise<WebPlayerResult> {
  try {
    const result = await Promise.race<WebPlayerResult | null>([
      resolveDizibalStream(request),
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), DIRECT_FALLBACK_TIMEOUT_MS),
      ),
    ]);
    return result ?? { url: "", source: "not_found" };
  } catch (error) {
    debugLog("[WebPlayerService] Dizibal resolution skipped:", error);
    return { url: "", source: "not_found" };
  }
}

// ===========================================================================
// Tier 5 — Kült Filmler (kultfilmler.net, through kultfilmlerSession)
// ===========================================================================
//
// A WordPress catalogue of classics and arthouse (~5,000 films, a few dozen
// series) that the other three often lack. Every page sits behind a Cloudflare
// challenge, so pages are read through the session WebView; the player and
// the video are not challenged and are fetched natively.
//
//   1. GET /wp-admin/admin-ajax.php?action=kf_live_search&q={title}
//        → { success, data: [{ title, url, year, type }] }. `title` is both
//        names joined by an en dash, either way round ("İhtiyar Delikanlı –
//        Oldboy", "The Godfather – Baba"); `type` is "Film" or "Dizi"; `year`
//        "2003" or "2010–2017". Turkish letters and punctuation are fine, and
//        the original title matches too ("Jagten" finds it, "The Hunt" doesn't).
//   2. The film page, or for a series its page, whose episodes sit in
//        <div class="eps" data-season="S"> <a class="ep" href> … <h4>S. Sezon E. Bölüm</h4>
//      A watch page lists its players as a JSON array:
//        [{"name":"KULT","langLabel":"Altyazılı","html":"<iframe src=…>"}, …]
//      "Altyazılı" is the original audio with Turkish subtitles; "Türkçe
//      Dublaj" is the dub.
//   3. Two players carry nearly the whole catalogue (a 40-film sample on
//      2026-10-23: 22 ok.ru, 17 FirePlayer, 1 vidmoly):
//      - ok.ru / odnoklassniki.ru `/videoembed/{id}`: the embed's
//        `data-options` JSON holds `flashvars.metadata`, whose
//        `hlsManifestUrl` is signed for the requesting IP — the phone fetches
//        the embed itself, so it matches — and plays with any user agent.
//        Subtitles are burned in.
//      - FirePlayer on vidpapi.xyz (`/video/{hash}`): the embed page carries
//        the .srt subtitles (`playerjsSubtitle`) and the IMDb id; POST
//        /player/index.php?data={hash}&do=getVideo answers the HLS
//        `securedLink`. Segments are MPEG-TS named .html, and need no Referer.
//      vidmoly is skipped: it does not answer from Azerbaijan.

/**
 * A session not yet warmed from a detail page pays for the challenge on top of
 * search, page and player. Past this the pass answers without Kült Filmler.
 *
 * It was 14s, and a challenge still running then counted as a transient
 * failure so the second pass would ask again. In two weeks (to 2026-12-06)
 * that second pass never once ended in a play, and every Kült Filmler play
 * had its stream within 9.4s, while each "Not available" on a phone still in
 * the challenge took 18-20s. The session stays open after the answer, so a
 * viewer who asks again finds it ready.
 *
 * A phone passes that challenge in a median 10.5s (a quarter take over 15s), so
 * this limit only works when the challenge started well before Watch: the
 * session is warmed when the app opens (`KULTFILMLER_LAUNCH_WARM_DELAY_MS`),
 * not only from a detail page.
 */
const KULTFILMLER_TIER_TIMEOUT_MS = 10_000;
const KULTFILMLER_PLAYER_TIMEOUT_MS = 8_000;
/** Listings opened per search; the search is loose. */
const KULTFILMLER_MAX_CANDIDATES = 2;
/** A listing must name the title this well (see scoreMatch) to be opened. */
const KULTFILMLER_MIN_TITLE_SCORE = 80;
const FIREPLAYER_EMBED_URL = /^https:\/\/[^/]+\/video\/[a-f0-9]{20,}\/?$/i;
const OKRU_EMBED_URL = /^https:\/\/(?:www\.)?(?:ok\.ru|odnoklassniki\.ru)\/videoembed\/\d+/i;

type KultfilmlerCandidate = { url: string; year: string | null; titleScore: number };
type KultfilmlerSource = { label: string; embedUrl: string };

function kultfilmlerBaseUrl(): string {
  return getProviderConfig("kultfilmler").baseUrl.replace(/\/+$/, "");
}

function isKultfilmlerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.includes("kultfilmler");
  } catch {
    return false;
  }
}

/** How well one listed name matches the best of the requested titles. */
function scoreKultfilmlerName(name: string, titles: string[], year: string | null): number {
  let best = 0;
  for (const title of titles) {
    const score = isShortOrAcronymTitle(title)
      ? (hasStrictTitleIdentity(name.replace(/\b(?:19|20)\d{2}\b/g, " "), title) ? 100 : 0)
      : scoreMatch(name, title, year);
    best = Math.max(best, score);
  }
  return best;
}

/**
 * Candidates from one search answer, best first. A listing whose year is out
 * of tolerance is never one: a namesake from another year is another film.
 * Pure (no network) so it is unit-testable.
 */
function rankKultfilmlerResults(response: unknown, request: WebPlayerRequest, titles: string[]): KultfilmlerCandidate[] {
  const items = (response as { data?: unknown } | null)?.data;
  if (!Array.isArray(items)) return [];
  const wantedType = request.mediaType === "movie" ? "film" : "dizi";
  const candidates: KultfilmlerCandidate[] = [];
  for (const item of items as Array<Record<string, unknown> | null>) {
    if (typeof item?.title !== "string" || typeof item.url !== "string" || !isKultfilmlerUrl(item.url)) continue;
    if (String(item.type ?? "").toLowerCase() !== wantedType) continue;
    const year = String(item.year ?? "").match(/\b(?:19|20)\d{2}\b/)?.[0] ?? null;
    if (isYearIncompatible(year, request.year ?? null)) continue;
    const names = item.title.split(/\s+[–—-]\s+/).map((name) => name.trim()).filter(Boolean);
    const titleScore = Math.max(0, ...names.map((name) => scoreKultfilmlerName(name, titles, year)));
    if (titleScore >= KULTFILMLER_MIN_TITLE_SCORE) candidates.push({ url: item.url, year, titleScore });
  }
  return candidates.sort((a, b) => b.titleScore - a.titleScore);
}

/** An episode's page from its series page. Pure. */
function readKultfilmlerEpisodeUrl(seriesHtml: string, seasonNumber: number, episodeNumber: number): string | null {
  for (const block of seriesHtml.split(/<div class="eps"/).slice(1)) {
    if (Number(block.match(/^[^>]*data-season="(\d+)"/)?.[1]) !== seasonNumber) continue;
    for (const link of block.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
      if (!/class="ep"/.test(link[1])) continue;
      const href = link[1].match(/href="([^"]+)"/)?.[1];
      const number = Number(link[2].match(/(\d+)\.\s*B(?:ö|o)l(?:ü|u)m/i)?.[1]);
      if (href && number === episodeNumber && isKultfilmlerUrl(href)) return href;
    }
  }
  return null;
}

/** A watch page's players, the original audio before the dub. Pure. */
function readKultfilmlerSources(pageHtml: string): KultfilmlerSource[] {
  const start = pageHtml.indexOf('[{"name":');
  const literal = start === -1 ? null : extractJsonArrayLiteral(pageHtml.slice(start));
  if (!literal) return [];
  let items: unknown;
  try {
    items = JSON.parse(literal);
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];

  const sources: KultfilmlerSource[] = [];
  for (const item of items as Array<Record<string, unknown> | null>) {
    if (typeof item?.html !== "string") continue;
    const src = item.html.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1];
    if (!src) continue;
    const embedUrl = src.startsWith("//") ? `https:${src}` : src;
    sources.push({ label: typeof item.langLabel === "string" ? item.langLabel : "", embedUrl });
  }
  const isDub = (source: KultfilmlerSource) => /dublaj/i.test(source.label);
  return [...sources.filter((source) => !isDub(source)), ...sources.filter(isDub)];
}

/** The IMDb id a FirePlayer embed names, if any. Pure. */
function readFirePlayerImdbId(embedHtml: string): string | null {
  return embedHtml.match(/\b(tt\d{7,9})\b/)?.[1] ?? null;
}

/** The HLS manifest an ok.ru embed plays, from its `data-options`. Pure. */
function readOkRuHlsManifest(embedHtml: string): string | null {
  const raw = embedHtml.match(/data-options="([^"]+)"/)?.[1];
  if (!raw) return null;
  try {
    const options = JSON.parse(decodeHtmlAttribute(raw));
    const metadata = typeof options?.flashvars?.metadata === "string"
      ? JSON.parse(options.flashvars.metadata)
      : options?.flashvars?.metadata;
    const manifest = metadata?.hlsManifestUrl ?? metadata?.ondemandHls;
    return typeof manifest === "string" && /^https:\/\//i.test(manifest) ? manifest : null;
  } catch {
    return null;
  }
}

/** FirePlayer labels its subtitles by name ("Türkçe"). */
function kultfilmlerSubtitleLang(label: string): string {
  if (/t[üu]rk/i.test(label)) return "tr";
  if (/ingilizce|english/i.test(label)) return "en";
  return "und";
}

/**
 * A page off the site, through the session. A request that got no answer is
 * a transient failure, so a miss in this pass gets the resolver's second one.
 */
async function readKultfilmlerPage(url: string): Promise<KultfilmlerFetchResult> {
  const result = await fetchKultfilmlerText(url);
  if (!result.ok && result.reason === "timeout") noteProviderFailure({});
  if (!result.ok) debugLog(`[WebPlayer:kultfilmler] ${url} failed: ${result.reason} ${result.status ?? ""}`);
  return result;
}

/** A player's embed page, as the site's iframe would load it. */
async function fetchKultfilmlerEmbed(embedUrl: string): Promise<string | null> {
  try {
    const response = await providerGet<string>(`Kultfilmler player ${new URL(embedUrl).hostname}`, embedUrl, {
      timeout: KULTFILMLER_PLAYER_TIMEOUT_MS,
      responseType: "text",
      headers: { "User-Agent": UA, Accept: "text/html", Referer: `${kultfilmlerBaseUrl()}/` },
    });
    return typeof response.data === "string" ? response.data : null;
  } catch (error: any) {
    debugLog(`[WebPlayer:kultfilmler] player ${embedUrl} failed: ${error?.response?.status ?? error?.code ?? "?"}`);
    return null;
  }
}

async function resolveKultfilmlerOkRu(embedUrl: string): Promise<DizipalStreamInfo | null> {
  const html = await fetchKultfilmlerEmbed(embedUrl);
  const manifest = html ? readOkRuHlsManifest(html) : null;
  if (!manifest) return null;
  return { streamUrl: manifest, streamType: "m3u8", poster: "", referer: embedUrl, subtitles: [] };
}

async function resolveKultfilmlerFirePlayer(embedUrl: string, request: WebPlayerRequest): Promise<DizipalStreamInfo | null> {
  const siteReferer = `${kultfilmlerBaseUrl()}/`;
  const html = await fetchKultfilmlerEmbed(embedUrl);
  if (!html) return null;

  // A film under another IMDb id is another film (a remake, a namesake).
  // Episodes name the series or the episode, so only films are held to it.
  const imdbId = readFirePlayerImdbId(html);
  if (request.mediaType === "movie" && imdbId && request.imdbId && imdbId !== request.imdbId) {
    debugLog(`[WebPlayer:kultfilmler] ${embedUrl} is ${imdbId}, not ${request.imdbId}`);
    return null;
  }

  const stream = await resolveViaGetVideoApi(embedUrl, html, siteReferer);
  if (!stream) return null;
  return {
    ...stream,
    subtitles: stream.subtitles.map((subtitle) => ({ ...subtitle, lang: kultfilmlerSubtitleLang(subtitle.label) })),
  };
}

async function resolveKultfilmlerTitle(titleUrl: string, request: WebPlayerRequest): Promise<WebPlayerResult | null> {
  let watchUrl = titleUrl;
  if (request.mediaType !== "movie") {
    const series = await readKultfilmlerPage(titleUrl);
    if (!series.ok) return null;
    const episodeUrl = readKultfilmlerEpisodeUrl(series.body, request.seasonNumber ?? 0, request.episodeNumber ?? 0);
    if (!episodeUrl) return null;
    watchUrl = episodeUrl;
  }

  const page = await readKultfilmlerPage(watchUrl);
  if (!page.ok) return null;
  for (const source of readKultfilmlerSources(page.body)) {
    const stream = OKRU_EMBED_URL.test(source.embedUrl)
      ? await resolveKultfilmlerOkRu(source.embedUrl)
      : FIREPLAYER_EMBED_URL.test(source.embedUrl)
        ? await resolveKultfilmlerFirePlayer(source.embedUrl, request)
        : null;
    if (!stream) continue;
    debugLog(`[WebPlayer:kultfilmler] resolved ${request.title} via ${watchUrl} (${source.label})`);
    return {
      url: watchUrl,
      source: "direct",
      streamUrl: stream.streamUrl,
      streamType: stream.streamType,
      referer: stream.referer,
      subtitles: stream.subtitles,
      provider: "kultfilmler",
    };
  }
  return null;
}

async function resolveKultfilmlerStream(
  request: WebPlayerRequest,
  turkishTitle: Promise<string | null>
): Promise<WebPlayerResult | null> {
  if (request.mediaType !== "movie" && (!request.seasonNumber || !request.episodeNumber)) return null;
  const baseUrl = kultfilmlerBaseUrl();
  setKultfilmlerOrigin(baseUrl);

  // The search matches names as written, so a title with no Latin letters
  // (올드보이, 羅生門) is never one to send; the English one finds it.
  const searchable = (title: string | null | undefined): title is string => Boolean(title && /[A-Za-z]/.test(title));
  const titles = [request.title, request.originalTitle].filter(searchable);
  const asked = new Set<string>();
  const opened = new Set<string>();

  for (let index = 0; index <= titles.length; index++) {
    // The Turkish title last, and only when the others found nothing.
    if (index === titles.length) {
      const alt = await turkishTitle;
      if (!searchable(alt) || titles.includes(alt)) break;
      titles.push(alt);
    }
    const query = titles[index];
    if (asked.has(query.toLowerCase())) continue;
    asked.add(query.toLowerCase());

    const search = await readKultfilmlerPage(
      `${baseUrl}/wp-admin/admin-ajax.php?action=kf_live_search&q=${encodeURIComponent(query)}`
    );
    // No session (challenge failed, or no answer): the next query won't fare better.
    if (!search.ok) return null;
    let response: unknown = null;
    try {
      response = JSON.parse(search.body);
    } catch {
      continue;
    }

    const candidates = rankKultfilmlerResults(response, request, titles)
      .filter((candidate) => !opened.has(candidate.url))
      .slice(0, KULTFILMLER_MAX_CANDIDATES);
    for (const candidate of candidates) {
      opened.add(candidate.url);
      const result = await resolveKultfilmlerTitle(candidate.url, request);
      if (result) return result;
    }
  }
  return null;
}

export const __internal = {
  fetchDizipalStreamUrl,
  buildHdFilmResult,
  providerGet,
  isProviderSkipped,
  isSettledOutage: (provider: string) => isSettledOutage(providerSilence.get(provider)),
  isStreamRefused,
  resolveEmbedToM3u8,
  resetProviderSilence: () => {
    providerSilence.clear();
    lastDizipalConfig = null;
  },
  firstHitByPriority,
  noteDizipalConfigTime,
  isDizipalTooSlowToWaitFor,
  isCloudflareChallengeStatus,
  checkVideoAvailability,
  fetchHdFilmSearch,
  resolveHdFilmNativeFallback,
  readHdFilmSourceButtons,
  describeButtonlessHdFilmPage,
  decodeDizipalCfg,
  decryptDizipalEnc,
  decodeRapidrameByInterpretingDcBody,
  decodeRapidrameValueCandidates,
  extractDizibalPlayerBox,
  extractPilavyerPlayerConfig,
  extractSubtitlesFromPlayerJs,
  extractRapidrameSubtitles,
  extractH4Title,
  hdFilmRplayerUrl,
  extractDizipalCfg,
  extractDizipalPageYear,
  extractHdFilmEmbedUrl,
  extractRapidrameParts,
  extractRapidrameStreamUrl,
  generateSearchQueries,
  isYearIncompatible,
  shouldStopSearchingAfterEmptyQueries,
  tryUnpackInlinePackerJs,
  hasStrictTitleIdentity,
  inspectRapidramePlaylist,
  isAlternateTitleSafeForDizipal,
  isDizipalUrlTitleCompatible,
  toDizipalSearchQuery,
  probeDizipalDirectSlug,
  rankDizibalSuggestions,
  readDizibalPageNames,
  rankFilmizletvResults,
  extractFilmizletvCsrf,
  extractFilmizletvParts,
  decryptBePlayerConfig,
  readBePlayerStream,
  repairHlsMasterBandwidth,
  rankKultfilmlerResults,
  readKultfilmlerEpisodeUrl,
  readKultfilmlerSources,
  readFirePlayerImdbId,
  readOkRuHlsManifest,
  resolveKultfilmlerStream,
  resolveFilmizletvStream,
  scoreDizipalResult,
  scoreHdFilmResult,
  scoreStrictDizipalTitle,
  slugifyForDizipal,
};
