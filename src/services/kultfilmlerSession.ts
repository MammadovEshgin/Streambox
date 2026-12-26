/**
 * kultfilmlerSession
 *
 * Kült Filmler (kultfilmler.net) answers every path, its JSON search included,
 * with a Cloudflare managed challenge, so the site is read through a hidden
 * WebView session (see webSession). The WebView holds the empty search URL,
 * which is a tiny JSON document once the challenge is behind it.
 *
 * The video itself is not behind the challenge: the embeds (FirePlayer on
 * vidpapi.xyz) and the HLS they hand out are fetched natively as usual.
 */

import { createWebSession, type WebSessionFetchResult, type WebSessionHost } from "./webSession";

export type KultfilmlerHost = WebSessionHost;
export type KultfilmlerFetchResult = WebSessionFetchResult;

/**
 * How long a detail page must stay open before it warms the session. The
 * challenge is seconds of script in a second WebView; started the moment a
 * detail page opens, it competed with that page's own entrance and scrolling,
 * and ran for every page skimmed past on the way to another.
 */
export const KULTFILMLER_WARM_DELAY_MS = 1_500;

/**
 * How long after the app's shell mounts the session is warmed. Warming only
 * from a detail page left too little time: a phone passes the challenge in a
 * median 10.5s and a quarter take over 15s (239 cold sessions, three weeks to
 * 2026-12-26), while Watch is tapped a few seconds into the page and the
 * resolver gives this provider 10s. A film only Kült Filmler has answered "Not
 * available" on the first tap and played on the second. Started here, the
 * challenge is behind the viewer by the time a title is open; with the
 * clearance cookie still valid it is one small request. Late enough that the
 * home screen has drawn.
 */
export const KULTFILMLER_LAUNCH_WARM_DELAY_MS = 5_000;

export const kultfilmlerSession = createWebSession({
  eventName: "kultfilmler_session",
  initialOrigin: "https://kultfilmler.net",
  /** The empty search, `{"success":true,"data":[]}`. */
  sessionUrl: (origin) => `${origin}/wp-admin/admin-ajax.php?action=kf_live_search&q=`,
  readyExpression: "JSON.parse(text).success === true",
  /**
   * A desktop browser clears the challenge in ~5s; a phone's WebView takes
   * several times that. It was 20s, which cut phones off mid-challenge: passes
   * kept arriving right up to the limit (24 of 239 in its last two seconds),
   * 134 sessions timed out still on the challenge page, and each timeout then
   * rested the provider for 3-30 minutes. The session is opened ahead of need
   * (at launch and from a detail page), so the longer wait is not the viewer's.
   */
  challengeTimeoutMs: 30_000,
  /** One request inside a cleared session (search JSON, a 50-150 KB page). */
  requestTimeoutMs: 8_000,
  /**
   * Keep the WebView alive between plays. Not much longer: an open WebView costs
   * memory, and a reopened one keeps its clearance cookie, so it is ready again
   * in about a second (`ms` ≈ 600-1500 in telemetry) without a new challenge.
   */
  idleCloseMs: 3 * 60_000,
  /**
   * A device whose WebView cannot pass the challenge (an interactive one, say)
   * must not pay for trying on every play. Short, because a stalled challenge is
   * more often a bad moment on the network than a device that can never pass.
   */
  failureCooldownMs: 3 * 60_000,
  /**
   * A device that can never pass exists too: two viewers' sessions timed out 42
   * times in two days (2026-11-27/28) without one success, 20s of a second
   * WebView each, and a "Not available" that waited 14s for it. Each failure in
   * a row doubles the rest (3, 6, 12, 24, 30 min); Retry still asks at once.
   */
  maxFailureCooldownMs: 30 * 60_000,
});

export const KULTFILMLER_PAGE_PROBE = kultfilmlerSession.pageProbe;
export const kultfilmlerSessionUrl = kultfilmlerSession.sessionUrl;
export const setKultfilmlerOrigin = kultfilmlerSession.setOrigin;
export const getKultfilmlerOrigin = kultfilmlerSession.getOrigin;
export const subscribeKultfilmlerSession = kultfilmlerSession.subscribe;
export const attachKultfilmlerHost = kultfilmlerSession.attachHost;
export const liftKultfilmlerCooldown = kultfilmlerSession.liftCooldown;
export const isKultfilmlerSessionOpening = kultfilmlerSession.isOpening;
export const fetchKultfilmlerText = kultfilmlerSession.fetchText;
export const handleKultfilmlerMessage = kultfilmlerSession.handleMessage;
export const handleKultfilmlerLoadError = kultfilmlerSession.handleLoadError;
export const isKultfilmlerNavigationAllowed = kultfilmlerSession.isNavigationAllowed;
export const __resetKultfilmlerSessionForTests = kultfilmlerSession.resetForTests;

/**
 * Start passing the challenge ahead of need — from a detail page, where the
 * viewer usually spends longer than the challenge takes before tapping Watch.
 */
export const warmKultfilmlerSession = kultfilmlerSession.warm;

/** Warm once the page has been open `KULTFILMLER_WARM_DELAY_MS`. Returns the cancel. */
export function scheduleKultfilmlerWarm(): () => void {
  return kultfilmlerSession.scheduleWarm(KULTFILMLER_WARM_DELAY_MS);
}
