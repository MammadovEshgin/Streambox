import { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as ScreenOrientation from "expo-screen-orientation";
import { Feather, MaterialIcons } from "@expo/vector-icons";
import axios from "axios";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Animated,
  BackHandler,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions
} from "react-native";
import { useVideoPlayer, VideoView, type AudioTrack, type ContentType, type SubtitleTrack } from "expo-video";
import YoutubeIframe from "react-native-youtube-iframe";
import { WebView } from "react-native-webview";
import type { WebViewMessageEvent, WebViewNavigation } from "react-native-webview";

import { MovieLoader } from "../components/common/MovieLoader";
import { ContinueWatchingModal } from "../components/common/ContinueWatchingModal";
import { QualityWarningModal } from "../components/common/QualityWarningModal";
import { WatchRoomLayer } from "../components/watchTogether/WatchRoomLayer";
import { WatchRoomBoundary } from "../components/watchTogether/WatchRoomBoundary";
import { useAutoMarkWatched } from "../hooks/useAutoMarkWatched";
import { useContinueWatching } from "../hooks/useContinueWatching";
import { useNextEpisode } from "../hooks/useNextEpisode";
import { useWatchedEpisodes } from "../hooks/useWatchedEpisodes";
import { EpisodePickerSheet } from "../components/player/EpisodePickerSheet";
import { NextEpisodePill } from "../components/player/NextEpisodePill";
import { useRecentlyWatched } from "../hooks/useRecentlyWatched";

import { HomeStackParamList } from "../navigation/types";
import { useTheme } from "styled-components/native";
import Reanimated, {
  FadeIn
} from "react-native-reanimated";
import {
  forgetProviderBackoff,
  forgetResolvedStream,
  isNativeResult,
  resolveDirectWebPlayerFallback,
  resolveHdFilmRuntimeStream,
  resolveNativeAlternativeToHdFilm,
  resolveWebPlayerUrl,
  streamRequestHeaders,
  type WebPlayerRequest,
  type WebPlayerResult
} from "../services/WebPlayerService";
import { setPlayerActive } from "../services/playerActivityFlag";
import { trackEvent, trackPerformance } from "../services/telemetryService";
import {
  hideSystemNavigationBar,
  showSystemNavigationBar,
} from "../utils/systemNavigationBar";
import { getProviderConfig } from "../services/providerConfigService";
import {
  DEFAULT_AUDIO_PREFERENCE,
  getAudioTrackLabel,
  pickPreferredAudioTrack,
  resolveAudioTrackLanguage,
  type AudioPreference,
} from "../utils/audioTracks";
import { loadAudioPreference, saveAudioPreference } from "../services/audioPreferenceStorage";
import {
  normalizeSubtitleUrl,
  parseSubtitleDocument,
  subtitleTextAt,
  type ParsedSubtitleCue
} from "../utils/subtitles";
import { HlsWebPlayer, type HlsWebPlayerEvent } from "./player/HlsWebPlayer";
import {
  STREAM_HEALTH_SAMPLE_MS,
  classifyStreamFailure,
  isStreamLinkExpired,
  nextStallWatch,
  planStreamRecovery,
  reloadDelayMs,
  type RecoveryState,
  type StallWatch,
} from "./player/streamHealth";
import {
  shouldAcceptDiscoveredHdFilmStream,
  shouldAllowPlayerWebViewRequest,
} from "./player/playerWebViewPolicy";
import {
  PLAYER_STOP_MEDIA_SCRIPT,
  PLAYER_WEBVIEW_USER_AGENT,
  getEmbedInjectAfter,
  getEmbedInjectBefore,
  getInjectAfter,
  getInjectBefore,
  type WebViewProviderSource,
} from "./player/webviewInjection";

function debugLog(...args: unknown[]) {
  if (__DEV__) {
    console.log(...args);
  }
}

// How many times a single stream may be re-opened in place before the player
// gives up and shows the retryable error. Three covers the transient cases
// (segment 5xx, token refresh, seek past the buffered edge) without spinning on
// a stream that is genuinely dead.
const MAX_STREAM_RECOVERY_ATTEMPTS = 3;

// Recoveries reported per player mount; enough to see a pattern, not a flood.
const MAX_STREAM_RECOVERY_REPORTS = 8;

// How long a native stream may take to reach readyToPlay before the stall
// watchdog walks the fallback ladder. It was 8s when ExoPlayer started on 1s
// of buffered media; `minBufferForPlayback: 4` (2026-09-15) made readyToPlay
// wait for 4s, and Dizipal's imagestoo streams put every 2s segment on a
// different, never-seen hostname (a fresh DNS + TLS each), so a cold start on
// mobile data routinely outran 8s. The watchdog then tore down a stream that
// was about to play — and the viewer's second tap, on warm DNS, played it.
const NATIVE_STALL_TIMEOUT_MS = 15_000;

function isImagestooStream(url?: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "imagestoo.com" || host.endsWith(".imagestoo.com");
  } catch {
    return false;
  }
}


type PlayerScreenProps = NativeStackScreenProps<HomeStackParamList, "Player">;

type DirectSubtitleOption = {
  url: string;
  label: string;
  lang: string;
};

// An HLS master with LANGUAGE="" makes ExoPlayer parse the next attribute as
// the language code (`",name=` on imagestoo streams); never print one.
function isReadableTrackText(value?: string | null): value is string {
  return Boolean(value?.trim()) && !/["=,;<>{}]/.test(value ?? "");
}

function getSubtitleTrackLabel(track: SubtitleTrack): string {
  if (isReadableTrackText(track.label)) return track.label.trim();
  if (isReadableTrackText(track.language)) return track.language.trim().toUpperCase();
  return "Subtitle";
}

// Subtitle parsing helpers moved to src/utils/subtitles.ts.


// ---------------------------------------------------------------------------
// Loading overlay
// ---------------------------------------------------------------------------
const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000"
  },
  webView: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "#000000"
  },
  nativePlayer: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "#000000"
  },
  loaderOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#000000",
    zIndex: 10,
    paddingHorizontal: 36
  },
  loaderContent: {
    alignItems: "center"
  },
  loaderTitle: {
    marginTop: 16,
    color: "rgba(255,255,255,0.45)",
    fontSize: 14,
    fontWeight: "500",
    letterSpacing: 0.2,
    textAlign: "center"
  },
  loaderText: {
    marginTop: 14,
    color: "rgba(255,255,255,0.7)",
    fontSize: 14,
    letterSpacing: 0.2
  },
  closeButton: {
    position: "absolute",
    top: 14,
    right: 16,
    zIndex: 100,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center"
  },
  scalingButton: {
    position: "absolute",
    top: 14,
    right: 62,
    zIndex: 100,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center"
  },
  ccButton: {
    position: "absolute",
    top: 14,
    right: 108,
    zIndex: 100,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center"
  },
  closeButtonInner: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center"
  },
  controlButtonDisabled: {
    opacity: 0.45
  },
  subtitleMenuBackdrop: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 90,
    backgroundColor: "rgba(0,0,0,0.28)"
  },
  subtitleMenu: {
    position: "absolute",
    right: 14,
    top: 58,
    zIndex: 110,
    minWidth: 180,
    maxWidth: 240,
    borderRadius: 16,
    paddingVertical: 8,
    backgroundColor: "rgba(14,14,18,0.96)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255,255,255,0.12)"
  },
  subtitleMenuHeader: {
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 8,
    color: "rgba(255,255,255,0.72)",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.5,
    textTransform: "uppercase"
  },
  subtitleMenuItem: {
    minHeight: 42,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  subtitleMenuItemActive: {
    backgroundColor: "rgba(255,255,255,0.08)"
  },
  subtitleMenuItemLabel: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
    paddingRight: 10
  },
  subtitleMenuItemMeta: {
    color: "rgba(255,255,255,0.45)",
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase"
  },
  subtitleMenuItemTrailing: {
    flexDirection: "row",
    alignItems: "center"
  },
  subtitleMenuCheck: {
    marginLeft: 10
  },
  subtitleOverlay: {
    position: "absolute",
    left: 18,
    right: 18,
    bottom: 28,
    zIndex: 95
  },
  // The text fills the overlay's width and centres inside it. It used to sit in
  // a box sized to its own widest line: where Android draws that line a pixel
  // wider than it measured it (the density rounds, or the system font is bold
  // or replaced), its last word wraps, and the cue's last line falls outside a
  // box that was measured one line short. A full-width box has room to spare.
  subtitleOverlayText: {
    alignSelf: "stretch",
    paddingHorizontal: 32,
    paddingVertical: 8,
    color: "#FFFFFF",
    fontSize: 16,
    lineHeight: 22,
    textAlign: "center",
    fontWeight: "600",
    textShadowColor: "rgba(0,0,0,0.9)",
    textShadowOffset: { width: 1, height: 1 },
    textShadowRadius: 3
  },
  errorOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#000000",
    zIndex: 100
  },
  errorIcon: {
    marginBottom: 16
  },
  errorTitle: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "700",
    marginBottom: 8
  },
  errorText: {
    color: "rgba(255,255,255,0.65)",
    fontSize: 13,
    textAlign: "center",
    paddingHorizontal: 32
  },
  retryButton: {
    marginTop: 18,
    paddingHorizontal: 28,
    paddingVertical: 11,
    backgroundColor: "#22C55E",
    borderRadius: 8
  },
  retryText: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "700"
  },
  notAvailableOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#08090C",
    zIndex: 20,
    paddingHorizontal: 44
  },
  notAvailableBadge: {
    width: 104,
    height: 104,
    borderRadius: 52,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 26,
    backgroundColor: "rgba(255,255,255,0.04)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)"
  },
  notAvailableBadgeInner: {
    width: 74,
    height: 74,
    borderRadius: 37,
    alignItems: "center",
    justifyContent: "center"
  },
  notAvailableTitle: {
    color: "#FFFFFF",
    fontFamily: "Outfit_700Bold",
    fontSize: 23,
    letterSpacing: -0.3,
    marginBottom: 10,
    textAlign: "center"
  },
  notAvailableSubtitle: {
    color: "rgba(255,255,255,0.82)",
    fontFamily: "Outfit_500Medium",
    fontSize: 15,
    textAlign: "center",
    lineHeight: 22,
    marginBottom: 6
  },
  notAvailableHint: {
    color: "rgba(255,255,255,0.42)",
    fontFamily: "Outfit_400Regular",
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
    marginBottom: 30
  },
  goBackButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 30,
    paddingVertical: 13,
    backgroundColor: "#22C55E",
    borderRadius: 999,
    shadowColor: "#22C55E",
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 8
  },
  goBackText: {
    color: "#FFFFFF",
    fontFamily: "Outfit_700Bold",
    fontSize: 15,
    letterSpacing: 0.2
  },
  tryAgainButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 14,
    paddingHorizontal: 16,
    paddingVertical: 10
  },
  tryAgainText: {
    color: "rgba(255,255,255,0.7)",
    fontFamily: "Outfit_700Bold",
    fontSize: 14,
    letterSpacing: 0.2
  }
});

function PlayerLoadingOverlay({
  title,
  seasonNumber,
  episodeNumber
}: {
  title: string;
  seasonNumber?: number;
  episodeNumber?: number
}) {
  return (
    <View style={styles.loaderOverlay}>
      <View style={styles.loaderContent}>
        <MovieLoader size={44} />
        <Reanimated.View entering={FadeIn.duration(400)}>
          <Text style={styles.loaderTitle}>
            {title}{seasonNumber != null && episodeNumber != null ? ` S${seasonNumber} E${episodeNumber}` : ""}
          </Text>
        </Reanimated.View>
      </View>
    </View>
  );
}


// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------
export function PlayerScreen({ route, navigation }: PlayerScreenProps) {
  const theme = useTheme();
  const { t } = useTranslation();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const webViewRef = useRef<WebView>(null);
  const [playerResult, setPlayerResult] = useState<WebPlayerResult | null>(null);
  const [isResolving, setIsResolving] = useState(true);
  const [qualityWarning, setQualityWarning] = useState<{ label: string; result: WebPlayerResult } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isPlaybackReady, setIsPlaybackReady] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [videoFit, setVideoFit] = useState<'contain' | 'cover'>('contain');
  const [availableSubtitleTracks, setAvailableSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [selectedSubtitleTrack, setSelectedSubtitleTrack] = useState<SubtitleTrack | null>(null);
  const [isSubtitleMenuOpen, setIsSubtitleMenuOpen] = useState(false);
  const [selectedExternalSubtitle, setSelectedExternalSubtitle] = useState<DirectSubtitleOption | null>(null);
  const [externalSubtitleCues, setExternalSubtitleCues] = useState<ParsedSubtitleCue[]>([]);
  const [activeSubtitleText, setActiveSubtitleText] = useState<string | null>(null);

  const [currentStreamUrl, setCurrentStreamUrl] = useState<string | null>(null);
  const [isQualityMenuOpen, setIsQualityMenuOpen] = useState(false);

  // ── Audio renditions (dual-audio provider streams) ──
  // Turkish providers ship DUAL masters where the dub is flagged DEFAULT=YES,
  // so an untouched ExoPlayer dubs every film. We re-pick per the stored
  // preference (original audio unless the viewer says otherwise).
  const [availableAudioTracks, setAvailableAudioTracks] = useState<AudioTrack[]>([]);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<AudioTrack | null>(null);
  const [isAudioMenuOpen, setIsAudioMenuOpen] = useState(false);
  const [audioPreference, setAudioPreference] = useState<AudioPreference>(DEFAULT_AUDIO_PREFERENCE);
  // Auto-selection runs once per loaded source; after that the viewer's manual
  // pick wins even if the track list is re-emitted mid-playback.
  const audioAutoAppliedRef = useRef(false);
  // Subtitles are off until the viewer opens the CC menu and asks for one.
  // Until they do, a provider's DEFAULT=YES subtitle rendition gets cleared
  // every time ExoPlayer republishes the track list.
  const subtitleChosenByViewerRef = useRef(false);

  // â”€â”€ Track recent playback entry only â”€â”€
  const { addToRecentlyWatched } = useRecentlyWatched();
  const hasTrackedRef = useRef(false);
  const hdfilmNativeFallbackTriggeredRef = useRef(false);
  const hdfilmRuntimeDiscoveryKeysRef = useRef(new Set<string>());
  const playerResultRef = useRef<WebPlayerResult | null>(null);
  const directFallbackPromiseRef = useRef<Promise<WebPlayerResult> | null>(null);
  const dizipalRecoveryTriggeredRef = useRef(false);
  const hdfilmRecoveryTriggeredRef = useRef(false);
  // Bumped by the Retry buttons to run the whole resolve again.
  const [resolveNonce, setResolveNonce] = useState(0);
  // In-place reloads and fresh links spent on the current title (see streamHealth).
  const streamRecoveryStateRef = useRef<RecoveryState>({ attempts: 0, lastRecoveryAt: 0, lastRefreshAt: 0 });
  // Where playback resumes once a freshly resolved link has loaded.
  const pendingResumeSecondsRef = useRef<number | null>(null);
  const streamRefreshInFlightRef = useRef(false);
  const streamRecoveryReportsRef = useRef(0);
  // True once the current native source has produced frames.
  const nativePlaybackStartedRef = useRef(false);
  // The last position seen advancing, for a player that reports 0 after an error.
  const lastPlaybackPositionRef = useRef(0);
  // A reload held back because the CDN is rate-limiting (see reloadDelayMs).
  const streamReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (streamReloadTimerRef.current) clearTimeout(streamReloadTimerRef.current);
    },
    []
  );
  // Re-opens the current source even when a re-resolve hands back the same URL
  // (HDFilm's decoded stream is cached per page, so the URL often is the same).
  const [sourceGeneration, setSourceGeneration] = useState(0);
  // One silent re-resolve per resolve before any error card (see failPlayableTitle).
  const silentRetryUsedRef = useRef(false);
  const isPlaybackReadyRef = useRef(false);
  isPlaybackReadyRef.current = isPlaybackReady;

  const buildWebPlayerRequest = useCallback((): WebPlayerRequest => ({
    mediaType: route.params.mediaType,
    title: route.params.title,
    originalTitle: route.params.originalTitle,
    tmdbId: route.params.tmdbId,
    imdbId: route.params.imdbId,
    year: route.params.year,
    seasonNumber: route.params.seasonNumber,
    episodeNumber: route.params.episodeNumber,
    castNames: route.params.castNames,
    videoId: route.params.videoId
  }), [route.params]);

  /**
   * The title WAS found — its stream just would not start. That is never "Not
   * available yet" (which means no provider has the title), and it is usually
   * not final either: a cold connection is the common cause, and a fresh
   * resolve over the now-warm one is exactly what the viewer's own Retry kept
   * fixing. So resolve once more, silently, behind the loader; only if that
   * also fails show the retryable error.
   */
  const failPlayableTitle = useCallback((reason: string, cause?: string) => {
    if (silentRetryUsedRef.current) {
      setLoadError(t("player.errorStream"));
      return;
    }
    silentRetryUsedRef.current = true;
    const failed = playerResultRef.current;
    const startedAt = Date.now();
    debugLog("[Player] Stream would not start; resolving once more before erroring:", reason);
    setLoadError(null);
    setIsPlaybackReady(false);
    setIsResolving(true);
    // The link that just failed must not be the one this resolve hands back.
    forgetResolvedStream(failed);

    void resolveWebPlayerUrl(buildWebPlayerRequest())
      .then((result) => {
        trackPerformance("player_silent_retry", Date.now() - startedAt, {
          reason,
          source: result.source,
          // What the player actually reported, when the reason is only the step that followed it.
          ...(cause ? { cause: cause.slice(0, 160) } : {}),
        });
        // The viewer moved on, or the original stream came up after all.
        if (playerResultRef.current !== failed || isPlaybackReadyRef.current) return;
        if (!isNativeResult(result)) {
          setLoadError(t("player.errorStream"));
          return;
        }
        // A fresh source gets a fresh fallback ladder.
        dizipalRecoveryTriggeredRef.current = false;
        hdfilmRecoveryTriggeredRef.current = false;
        directFallbackPromiseRef.current = null;
        setPlayerResult(result);
        setCurrentStreamUrl(result.streamUrl ?? null);
        setSourceGeneration((generation) => generation + 1);
      })
      .catch(() => {
        if (playerResultRef.current === failed && !isPlaybackReadyRef.current) {
          setLoadError(t("player.errorStream"));
        }
      })
      .finally(() => {
        setIsResolving(false);
      });
  }, [buildWebPlayerRequest, t]);

  const recoverFromDizipalFailure = useCallback((reason: string) => {
    if (dizipalRecoveryTriggeredRef.current) return;
    dizipalRecoveryTriggeredRef.current = true;
    debugLog("[Player] Dizipal CDN failed; trying direct providers:", reason);
    setIsResolving(true);

    const startedAt = Date.now();
    const pending = directFallbackPromiseRef.current
      ?? resolveDirectWebPlayerFallback(buildWebPlayerRequest());
    directFallbackPromiseRef.current = pending;

    void pending.then((fallback) => {
      const elapsed = Date.now() - startedAt;
      debugLog(`[Player] Direct fallback resolved in ${elapsed}ms — source:${fallback.source} streamUrl:${fallback.streamUrl ?? "none"} referer:${fallback.referer ?? "none"}`);

      const current = playerResultRef.current;
      if (current?.source !== "dizipal_direct" && current?.source !== "dizipal_html5") {
        debugLog("[Player] Direct fallback ignored — playerResult moved on:", current?.source);
        return;
      }
      // The Dizipal stream came up while the fallback was resolving: keep it.
      if (isPlaybackReadyRef.current) return;

      // Dizipal HAD the title. No other provider having it too does not make
      // it "not in our catalog" — that card sent viewers away from titles a
      // second tap played.
      if (fallback.source === "not_found" || !fallback.streamUrl) {
        failPlayableTitle("dizipal_fallback_empty");
        return;
      }

      setLoadError(null);
      setIsPlaybackReady(false);
      setPlayerResult(fallback);
      setCurrentStreamUrl(fallback.streamUrl ?? null);
    }).catch((error) => {
      debugLog("[Player] Direct fallback threw:", error?.message ?? String(error));
      if (!isPlaybackReadyRef.current) failPlayableTitle("dizipal_fallback_threw");
    }).finally(() => {
      setIsResolving(false);
    });
  }, [buildWebPlayerRequest, failPlayableTitle]);

  // An HDFilm stream that resolved but will not play here. The provider's own
  // page player is never an option, so ask the other providers for a native
  // stream of the same title; if none has one, say so with a working Retry.
  //
  // Returns false when the other providers were already asked for this source:
  // the caller must then fail the title itself. Returning silently left the
  // loader up for ever with nothing behind it.
  const recoverFromHdFilmFailure = useCallback((reason: string): boolean => {
    if (hdfilmRecoveryTriggeredRef.current) return false;
    hdfilmRecoveryTriggeredRef.current = true;
    debugLog("[Player] HDFilm stream failed; trying the other providers:", reason);
    const failed = playerResultRef.current;
    setLoadError(null);
    setIsPlaybackReady(false);
    setIsResolving(true);

    void resolveNativeAlternativeToHdFilm(buildWebPlayerRequest())
      .then((alternative) => {
        if (playerResultRef.current !== failed) return;
        // The HDFilm stream came up while the others were being asked: keep it.
        if (isPlaybackReadyRef.current) return;
        if (alternative.source === "not_found" || !alternative.streamUrl) {
          failPlayableTitle("hdfilm_no_alternative", reason);
          return;
        }
        setPlayerResult(alternative);
        setCurrentStreamUrl(alternative.streamUrl);
      })
      .catch(() => {
        if (playerResultRef.current === failed && !isPlaybackReadyRef.current) {
          failPlayableTitle("hdfilm_alternative_threw", reason);
        }
      })
      .finally(() => {
        setIsResolving(false);
      });
    return true;
  }, [buildWebPlayerRequest, failPlayableTitle]);

  useEffect(() => {
    playerResultRef.current = playerResult;
  }, [playerResult]);

  // Block silent OTA reload while this screen is mounted — otherwise the user
  // returning to the app after a brief lock-screen would lose their playback
  // position to a forced JS reload.
  useEffect(() => {
    setPlayerActive(true);
    return () => setPlayerActive(false);
  }, []);

  useEffect(() => {
    return () => {
      const currentWebView = webViewRef.current as unknown as {
        injectJavaScript?: (script: string) => void;
        stopLoading?: () => void;
        clearCache?: (includeDiskFiles: boolean) => void;
        clearHistory?: () => void;
      } | null;

      currentWebView?.injectJavaScript?.(PLAYER_STOP_MEDIA_SCRIPT);
      currentWebView?.stopLoading?.();
      currentWebView?.clearHistory?.();
      currentWebView?.clearCache?.(true);
    };
  }, []);

  useEffect(() => {
    if (!hasTrackedRef.current && !route.params.trailerUrl && route.params.playbackSource !== "youtube") {
      hasTrackedRef.current = true;
      void addToRecentlyWatched(Number(route.params.tmdbId), route.params.mediaType, {
        title: route.params.title,
        imdbId: route.params.imdbId ?? null,
      });
    }
  }, [addToRecentlyWatched, route.params.tmdbId, route.params.mediaType, route.params.trailerUrl, route.params.playbackSource]);

  // â”€â”€ Auto-hide overlay controls â”€â”€
  const [controlsVisible, setControlsVisible] = useState(true);
  const controlsOpacity = useRef(new Animated.Value(1)).current;
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlsVisibleRef = useRef(true);
  const AUTO_HIDE_MS = 5000;

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const hideControlsNow = useCallback(() => {
    clearHideTimer();
    controlsVisibleRef.current = false;
    controlsOpacity.stopAnimation();
    Animated.timing(controlsOpacity, {
      toValue: 0,
      duration: 300,
      useNativeDriver: true
    }).start(() => {
      if (!controlsVisibleRef.current) {
        setControlsVisible(false);
      }
    });
  }, [controlsOpacity, clearHideTimer]);

  const scheduleHideControls = useCallback(() => {
    clearHideTimer();
    hideTimerRef.current = setTimeout(hideControlsNow, AUTO_HIDE_MS);
  }, [clearHideTimer, hideControlsNow]);

  const showControls = useCallback(() => {
    clearHideTimer();
    controlsVisibleRef.current = true;
    controlsOpacity.stopAnimation();
    setControlsVisible(true);
    controlsOpacity.setValue(1);
    scheduleHideControls();
  }, [controlsOpacity, clearHideTimer, scheduleHideControls]);

  const toggleControls = useCallback(() => {
    if (isSubtitleMenuOpen || isQualityMenuOpen || isAudioMenuOpen) return;
    if (controlsVisibleRef.current) {
      hideControlsNow();
    } else {
      showControls();
    }
  }, [isSubtitleMenuOpen, isQualityMenuOpen, isAudioMenuOpen, showControls, hideControlsNow]);

  // Legacy alias so the WebView path keeps working without renaming everything
  const showCloseBtn = controlsVisible;
  const closeBtnOpacity = controlsOpacity;
  const scheduleHideClose = scheduleHideControls;

  const toggleVideoFit = useCallback(() => {
    const nextFit = videoFit === 'contain' ? 'cover' : 'contain';
    setVideoFit(nextFit);

    // Safe approach: only touch inline styles on <video> elements and
    // add/update a small dedicated override <style>. Never replace textContent
    // on existing style sheets — that triggers a full CSS reparse which kills
    // JWPlayer's internal state and freezes the video.
    const js = `
      (function() {
        try {
          // 1. Set inline style on every video element (safest, no reflow)
          document.querySelectorAll('video').forEach(function(v) {
            v.style.setProperty('object-fit', '${nextFit}', 'important');
          });

          // 2. Add/update a tiny dedicated override style
          var overrideId = 'sb-fit-override';
          var existing = document.getElementById(overrideId);
          if (!existing) {
            existing = document.createElement('style');
            existing.id = overrideId;
            (document.head || document.documentElement).appendChild(existing);
          }
          existing.textContent = 'video { object-fit: ${nextFit} !important; }';

          // 3. Do the same inside iframes we can access
          document.querySelectorAll('iframe').forEach(function(frame) {
            try {
              var fd = frame.contentDocument || (frame.contentWindow ? frame.contentWindow.document : null);
              if (!fd) return;
              fd.querySelectorAll('video').forEach(function(v) {
                v.style.setProperty('object-fit', '${nextFit}', 'important');
              });
              var fExisting = fd.getElementById(overrideId);
              if (!fExisting) {
                fExisting = fd.createElement('style');
                fExisting.id = overrideId;
                (fd.head || fd.documentElement).appendChild(fExisting);
              }
              fExisting.textContent = 'video { object-fit: ${nextFit} !important; }';
            } catch(e) {}
          });
        } catch(e) {}
      })();
      true;
    `;
    webViewRef.current?.injectJavaScript(js);
    showControls();
  }, [videoFit, showControls]);

  const toggleCloseBtn = toggleControls;

  // Start the auto-hide timer when the player finishes loading
  useEffect(() => {
    if (!isResolving && isPlaybackReady && playerResult?.source !== "not_found") {
      scheduleHideClose();
    }
    return clearHideTimer;
  }, [isPlaybackReady, isResolving, playerResult, scheduleHideClose, clearHideTimer]);

  // Pause auto-hide while a menu is open; resume when closed
  useEffect(() => {
    if (isSubtitleMenuOpen || isQualityMenuOpen || isAudioMenuOpen) {
      clearHideTimer();
    } else if (controlsVisibleRef.current) {
      scheduleHideControls();
    }
  }, [isSubtitleMenuOpen, isQualityMenuOpen, isAudioMenuOpen, clearHideTimer, scheduleHideControls]);

  // Step 1: Resolve the movie page URL (or use trailer)
  useEffect(() => {
    let cancelled = false;

    setLoadError(null);
    setIsPlaybackReady(false);
    setAvailableSubtitleTracks([]);
    setSelectedSubtitleTrack(null);
    setIsSubtitleMenuOpen(false);
    setSelectedExternalSubtitle(null);
    setExternalSubtitleCues([]);
    setActiveSubtitleText(null);
    setAvailableAudioTracks([]);
    setSelectedAudioTrack(null);
    setIsAudioMenuOpen(false);
    audioAutoAppliedRef.current = false;
    subtitleChosenByViewerRef.current = false;
    hdfilmNativeFallbackTriggeredRef.current = false;
    hdfilmRuntimeDiscoveryKeysRef.current.clear();
    dizipalRecoveryTriggeredRef.current = false;
    hdfilmRecoveryTriggeredRef.current = false;
    directFallbackPromiseRef.current = null;
    silentRetryUsedRef.current = false;

    if (route.params.playbackSource === "youtube" && route.params.videoId) {
      // Azerbaijani Classics: play straight through the in-app YouTube player,
      // no provider resolution (these titles aren't on the scraper providers).
      setIsResolving(false);
      setPlayerResult({ url: route.params.videoId, source: "youtube_embed" });
      setCurrentStreamUrl(null);
      return;
    }

    if (route.params.trailerUrl) {
      // Show trailer directly
      setIsResolving(false);
      const match = route.params.trailerUrl.match(/[?&]v=([^&]+)/);
      const videoId = match ? match[1] : null;

      if (videoId) {
        setPlayerResult({
          url: videoId,
          source: "youtube_embed"
        });
      } else {
        setPlayerResult({ url: route.params.trailerUrl, source: "hdfilm" });
      }
      setCurrentStreamUrl(null);
      return;
    }

    setIsResolving(true);
    const resolveStartedAt = Date.now();
    resolveWebPlayerUrl(buildWebPlayerRequest())
      .then((result) => {
        if (cancelled) return;
        debugLog("[Player] URL:", result.url, "source:", result.source, "streamUrl:", result.streamUrl ?? "none", "streamType:", result.streamType ?? "none");

        // The ONLY vantage point that can see provider health.
        //
        // No automated monitor can reach HDFilm: it WAF-blocks datacenter IPs,
        // so both Cloudflare Worker egress and GitHub runners get a 403
        // challenge (see workers/provider-monitor and decoder-recovery.md).
        // When its decoder changed shape in Sep 2026, tier 1 was dead for every
        // user and every dashboard stayed green — the breakage surfaced only
        // because a viewer noticed a series had "disappeared".
        //
        // These devices run on residential IPs and are the one place the truth
        // is observable. A sustained shift in `source` away from hdfilm/direct,
        // or a jump in `not_found`, is the tier-1 outage signal.
        trackPerformance("player_resolve", Date.now() - resolveStartedAt, {
          source: result.source,
          // `direct` is shared by HDFilm, Dizibal and Kült Filmler; HDFilm
          // carries its page, Kült Filmler names itself.
          provider: result.provider ?? (result.source === "dizipal_direct"
            ? "dizipal"
            : result.source === "direct"
              ? (result.webViewFallbackUrl ? "hdfilm" : "dizibal")
              : null),
          mediaType: route.params.mediaType,
          isEpisode: route.params.episodeNumber != null,
          isRetry: resolveNonce > 0,
          // Which tier answered what, and which HDFilm step failed.
          ...(result.trace ?? {}),
        });

        if (result.qualityWarning && result.source !== "not_found") {
          setIsResolving(false);
          setQualityWarning({ label: result.qualityWarning, result });
        } else {
          setPlayerResult(result);
          setCurrentStreamUrl(result.streamUrl ?? null);
          setIsResolving(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          trackPerformance("player_resolve", Date.now() - resolveStartedAt, {
            source: "not_found",
            provider: null,
            mediaType: route.params.mediaType,
            isEpisode: route.params.episodeNumber != null,
            isRetry: resolveNonce > 0,
            threw: true,
          });
          setPlayerResult({ url: "", source: "not_found" });
          setIsResolving(false);
        }
      });

    return () => { cancelled = true; };
  }, [route.params, buildWebPlayerRequest, resolveNonce]);

  // Prepare a provider-independent alternative without delaying native playback.
  useEffect(() => {
    if (
      playerResult?.source !== "dizipal_direct"
      || !isImagestooStream(playerResult.streamUrl)
      || directFallbackPromiseRef.current
    ) {
      return;
    }

    directFallbackPromiseRef.current = resolveDirectWebPlayerFallback(buildWebPlayerRequest());
    void directFallbackPromiseRef.current.catch(() => undefined);
  }, [playerResult?.source, playerResult?.streamUrl, buildWebPlayerRequest]);

  // Landscape lock â€” only when movie is actually available
  useEffect(() => {
    if (!playerResult || playerResult.source === "not_found") return;

    StatusBar.setHidden(true, "fade");
    // Hide the Android system navigation bar too (immersive). Without this the
    // button-style nav bar stays painted over the bottom of the video on phones
    // configured for 3-button navigation; gesture-nav devices benefit as well.
    // Fully guarded — a no-op on builds/platforms without the native module.
    void hideSystemNavigationBar();

    if (playerResult.source !== "youtube_embed") {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE);
    } else {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    }

    return () => {
      StatusBar.setHidden(false, "fade");
      void showSystemNavigationBar();
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    };
  }, [playerResult]);

  // Safety net: bound how long the loader can sit on top of a WebView. The
  // injected JS posts `player_ready` once JWPlayer initialises — but if the
  // provider's Cloudflare challenge stalls or JWPlayer never starts, that
  // message never arrives and the loader sits indefinitely over a
  // page-loaded WebView. After this many ms with no player_ready, hide the
  // loader anyway; the WebView is already rendered behind it so the user
  // sees the provider's own UI immediately.
  useEffect(() => {
    if (!playerResult) return;
    const source = playerResult.source;
    const isWebViewPlayback = source === "hdfilm" || source === "dizipal" || source === "dizipal_embed";
    if (!isWebViewPlayback) return;
    if (isPlaybackReady) return;
    const timer = setTimeout(() => {
      setIsPlaybackReady(true);
    }, 12_000);
    return () => clearTimeout(timer);
  }, [playerResult, isPlaybackReady]);

  // Native-stream stall escape hatch.
  //
  // Some provider CDNs accept the media request but never return response
  // headers — most often imagestoo.com, which now serves 404 HTML for many
  // titles' deleted media files. After 8s with no readyToPlay, route to the
  // appropriate fallback:
  //
  //   • direct + webViewFallbackUrl  → HDFilm stream: ask Dizipal/Dizibal for a
  //                                     native one (never the provider's page)
  //   • dizipal_direct + imagestoo   → SKIP dizipal_html5 entirely. The media
  //                                     file is gone; the WebView fallback
  //                                     would just stall another 18s before
  //                                     the watchdog routes us here anyway.
  //                                     Go straight to direct providers.
  //   • dizipal_direct + other host  → dizipal_html5 clean WebView fallback
  //   • direct (Dizibal)             → "Failed to load" with Retry
  useEffect(() => {
    if (!playerResult) return;
    const source = playerResult.source;
    const isNativeStream = source === "dizipal_direct" || source === "direct";
    if (!isNativeStream) return;
    if (isPlaybackReady) return;
    const timer = setTimeout(() => {
      debugLog(`[Player] Native stream stalled (${source}) — switching to fallback player`);
      const prev = playerResultRef.current;

      if (prev?.source === "direct" && prev.webViewFallbackUrl && recoverFromHdFilmFailure("native_stall")) {
        return;
      }

      if (prev?.source === "dizipal_direct" && prev.streamUrl) {
        if (isImagestooStream(prev.streamUrl)) {
          // Imagestoo's deleted-media case. The prefetch started when this
          // playerResult was set (see useEffect at the directFallbackPromiseRef
          // block), so the addon call is already in-flight or done.
          debugLog("[Player] Imagestoo stream — skipping HTML5 WebView, going straight to direct providers");
          recoverFromDizipalFailure("native_stall_imagestoo");
          return;
        }
        setLoadError(null);
        setPlayerResult({ ...prev, source: "dizipal_html5" });
        return;
      }

      // The title WAS found — the stream just will not start. "Isn't in our
      // catalog" would send the viewer away from something Retry usually fixes.
      failPlayableTitle("native_stall");
    }, NATIVE_STALL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [playerResult, isPlaybackReady, recoverFromDizipalFailure, recoverFromHdFilmFailure, failPlayableTitle]);

  useEffect(() => {
    if (playerResult?.source !== "dizipal_html5") return;
    if (isPlaybackReady) return;
    const timer = setTimeout(() => {
      recoverFromDizipalFailure("webview_watchdog");
    }, 18_000);
    return () => clearTimeout(timer);
  }, [playerResult?.source, isPlaybackReady, recoverFromDizipalFailure]);

  const handleFullScreenChange = useCallback((isFullScreen: boolean) => {
    if (isFullScreen) {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE);
    } else {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    }
  }, []);

  // Android back
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (canGoBack && webViewRef.current) { webViewRef.current.goBack(); return true; }
      handleClose();
      return true;
    });
    return () => sub.remove();
  }, [canGoBack]);

  const handleClose = useCallback(() => {
    webViewRef.current?.injectJavaScript(PLAYER_STOP_MEDIA_SCRIPT);
    webViewRef.current?.stopLoading();
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    navigation.goBack();
  }, [navigation]);

  const handleHlsWebPlayerEvent = useCallback((event: HlsWebPlayerEvent) => {
    switch (event.type) {
      case "ready":
      case "playing":
        setIsPlaybackReady(true);
        break;
      case "error":
        debugLog("[Player] HLS WebView reported error:", event.message);
        recoverFromDizipalFailure(event.message);
        break;
      case "ended":
        handleClose();
        break;
      default:
        break;
    }
  }, [handleClose, recoverFromDizipalFailure]);

  const handleNavChange = useCallback((s: WebViewNavigation) => {
    setCanGoBack(s.canGoBack);

    if (playerResult?.url && s.url && !shouldAllowPlayerWebViewRequest({ url: s.url, isTopFrame: true }, playerResult.url)) {
      webViewRef.current?.injectJavaScript(PLAYER_STOP_MEDIA_SCRIPT);
      webViewRef.current?.stopLoading();
    }
  }, [playerResult?.url]);
  const handlePlaybackReady = useCallback(() => {
    setIsPlaybackReady(true);
  }, []);

  const switchToHdFilmNativeFallback = useCallback((reason: string) => {
    setPlayerResult((current) => {
      if (
        !current ||
        current.source !== "hdfilm" ||
        !current.streamUrl ||
        hdfilmNativeFallbackTriggeredRef.current
      ) {
        return current;
      }

      hdfilmNativeFallbackTriggeredRef.current = true;
      debugLog("[Player] Switching HDFilm to native fallback:", reason, current.streamUrl);
      webViewRef.current?.injectJavaScript(PLAYER_STOP_MEDIA_SCRIPT);
      webViewRef.current?.stopLoading();
      setLoadError(null);
      setIsPlaybackReady(false);
      setCurrentStreamUrl(current.streamUrl);
      setSelectedSubtitleTrack(null);
      setSelectedExternalSubtitle(null);
      setExternalSubtitleCues([]);
      setActiveSubtitleText(null);

      return {
        ...current,
        url: current.streamUrl,
        source: "direct",
        streamUrl: current.streamUrl,
        streamType: current.streamType ?? "m3u8",
        referer: current.referer || current.embedUrl || current.url,
        embedUrl: current.embedUrl || current.referer || current.url
      };
    });
  }, []);

  const switchToDiscoveredHdFilmStream = useCallback((result: WebPlayerResult, reason: string) => {
    setPlayerResult((current) => {
      if (
        !current ||
        current.source !== "hdfilm" ||
        !result.streamUrl ||
        hdfilmNativeFallbackTriggeredRef.current
      ) {
        return current;
      }

      hdfilmNativeFallbackTriggeredRef.current = true;
      debugLog("[Player] Switching HDFilm runtime stream to native:", reason, result.streamUrl);
      webViewRef.current?.injectJavaScript(PLAYER_STOP_MEDIA_SCRIPT);
      webViewRef.current?.stopLoading();
      setLoadError(null);
      setIsPlaybackReady(false);
      setCurrentStreamUrl(result.streamUrl);
      setSelectedSubtitleTrack(null);
      setSelectedExternalSubtitle(null);
      setExternalSubtitleCues([]);
      setActiveSubtitleText(null);

      return {
        ...current,
        ...result,
        url: result.streamUrl,
        source: "direct",
        streamUrl: result.streamUrl,
        streamType: result.streamType ?? (result.streamUrl.toLowerCase().includes(".m3u8") ? "m3u8" : "mp4"),
        referer: result.referer || result.embedUrl || current.url,
        embedUrl: result.embedUrl || result.referer || current.url,
        subtitles: result.subtitles ?? []
      };
    });
  }, []);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const payload = JSON.parse(event.nativeEvent.data);
      if (payload?.type === "hdfilm_stream_discovered") {
        if (playerResultRef.current?.source !== "hdfilm") return;

        const streamUrl = typeof payload.streamUrl === "string" ? payload.streamUrl : "";
        if (!streamUrl) return;
        const referer =
          typeof payload.referer === "string"
            ? payload.referer
            : playerResultRef.current?.url ?? "";
        const embedUrl =
          typeof payload.embedUrl === "string"
            ? payload.embedUrl
            : referer || (playerResultRef.current?.url ?? "");

        if (!shouldAcceptDiscoveredHdFilmStream(streamUrl, referer, embedUrl)) {
          return;
        }

        const key = `stream:${streamUrl}`;
        if (hdfilmRuntimeDiscoveryKeysRef.current.has(key)) return;
        hdfilmRuntimeDiscoveryKeysRef.current.add(key);

        switchToDiscoveredHdFilmStream({
          url: streamUrl,
          source: "direct",
          streamUrl,
          streamType:
            typeof payload.streamType === "string"
              ? payload.streamType
              : streamUrl.toLowerCase().includes(".m3u8")
                ? "m3u8"
                : "mp4",
          referer,
          embedUrl,
          subtitles: []
        }, String(payload.source ?? "runtime-stream"));
        return;
      }

      if (payload?.type === "hdfilm_embed_discovered") {
        if (playerResultRef.current?.source !== "hdfilm") return;

        const embedUrl = typeof payload.embedUrl === "string" ? payload.embedUrl : "";
        if (!embedUrl) return;

        const key = `embed:${embedUrl}`;
        if (hdfilmRuntimeDiscoveryKeysRef.current.has(key)) return;
        hdfilmRuntimeDiscoveryKeysRef.current.add(key);

        const currentPageUrl =
          playerResultRef.current?.url ??
          (typeof payload.pageUrl === "string" ? payload.pageUrl : "");

        void resolveHdFilmRuntimeStream(embedUrl, currentPageUrl)
          .then((result) => {
            if (
              result?.streamUrl &&
              shouldAcceptDiscoveredHdFilmStream(result.streamUrl, result.referer, result.embedUrl)
            ) {
              switchToDiscoveredHdFilmStream(result, String(payload.source ?? "runtime-embed"));
            }
          })
          .catch(() => {
            // Runtime discovery is best-effort; keep the provider player alive if embed resolution fails.
          });
        return;
      }

      if (payload?.type === "player_ready") {
        setLoadError(null);
        setIsPlaybackReady(true);
        return;
      }
      if (payload?.type === "player_tap") {
        showControls();
        return;
      }
      if (payload?.type === "player_black_screen_suspected") {
        switchToHdFilmNativeFallback(String(payload.reason ?? "visual-frame-timeout"));
        return;
      }
      if (payload?.type === "player_controls_hidden") return;
      if (payload?.type === "player_not_found") {
        setLoadError(null);
        setIsPlaybackReady(false);
        setPlayerResult({ url: "", source: "not_found" });
      }
    } catch {
      // Ignore unrelated WebView messages.
    }
  }, [showControls, switchToDiscoveredHdFilmStream, switchToHdFilmNativeFallback]);
  const handleError = useCallback(() => {
    setIsPlaybackReady(false);
    setLoadError(t("player.errorNetwork"));
  }, [t]);

  // Native video player for direct streams
  const directStreamUrl = (playerResult?.source === "dizipal_direct" || playerResult?.source === "direct") 
    ? (currentStreamUrl || playerResult.streamUrl || null) 
    : null;
  const videoPlayer = useVideoPlayer(null as string | null, (player: any) => {
    player.loop = false;
    // expo-video's Android defaults resume a stalled stream once just 2s is
    // buffered (1s for the first frame). When a provider CDN dips below the
    // stream's bitrate that plays two seconds and stalls again — the stop-start
    // "pause for a couple of seconds" in the middle of films and episodes.
    // ExoPlayer's own default waits for 5s; 4s keeps starts quick on HLS, where
    // the first segment alone is usually longer, while giving every resume
    // enough runway to ride out a slow segment. The larger forward buffer keeps
    // more cushion in hand before a bad patch of network arrives.
    player.bufferOptions = {
      preferredForwardBufferDuration: 60,
      minBufferForPlayback: 4,
    };
  });

  useEffect(() => {
    const sourceIsDirect = playerResult?.source === "dizipal_direct" || playerResult?.source === "direct";
    if (sourceIsDirect) return;
    try {
      videoPlayer?.pause?.();
    } catch {
      /* expo-video already torn down */
    }
  }, [videoPlayer, playerResult?.source]);

  // ── Continue watching (native player only) ──
  const isNativeStreamSource = playerResult?.source === "dizipal_direct" || playerResult?.source === "direct";
  const {
    promptPositionSeconds: resumePromptPosition,
    chooseResume: handleResumeChoice,
    chooseStartOver: handleStartOverChoice,
    handlePlaybackReady: handleContinueWatchingReady,
  } = useContinueWatching({
    player: videoPlayer,
    enabled: isNativeStreamSource && !route.params.trailerUrl && !route.params.watchRoomCode,
    mediaType: route.params.mediaType,
    tmdbId: Number(route.params.tmdbId),
    title: route.params.title,
    seasonNumber: route.params.seasonNumber,
    episodeNumber: route.params.episodeNumber,
    originalTitle: route.params.originalTitle,
    imdbId: route.params.imdbId,
    year: route.params.year,
    castNames: route.params.castNames,
    resumeAtSeconds: route.params.resumeAtSeconds,
  });

  // Auto-mark watched at 95% + 2min engaged (movies + episodes + watch rooms;
  // trailers/YouTube excluded). Shares the timeUpdate ticks; fires once/session.
  useAutoMarkWatched({
    player: videoPlayer,
    enabled: isNativeStreamSource && !route.params.trailerUrl,
    mediaType: route.params.mediaType,
    tmdbId: Number(route.params.tmdbId),
    seasonNumber: route.params.seasonNumber,
    episodeNumber: route.params.episodeNumber,
    title: route.params.title,
    year: route.params.year,
  });

  // Next episode + in-player episode picker (native series path; excluded in
  // watch rooms to avoid desyncing partners). Switching REPLACES this route with
  // a fresh Player mount — identical to closing the player and tapping the next
  // episode — so none of the per-mount resolver state (fallback promise refs,
  // recovery guards, WebView caches) can leak into the new episode's resolve.
  const [episodePickerOpen, setEpisodePickerOpen] = useState(false);
  const { isEpisodeWatched } = useWatchedEpisodes();
  const switchToEpisode = useCallback(
    (season: number, episode: number) => {
      setEpisodePickerOpen(false);
      navigation.replace("Player", {
        ...route.params,
        seasonNumber: season,
        episodeNumber: episode,
        resumeAtSeconds: undefined,
      });
    },
    [navigation, route.params]
  );
  const isSeriesNativePath =
    isNativeStreamSource && !route.params.trailerUrl && !route.params.watchRoomCode && route.params.mediaType === "tv";
  const nextEpisode = useNextEpisode({
    player: videoPlayer,
    enabled: isSeriesNativePath,
    seriesId: Number(route.params.tmdbId),
    seasonNumber: route.params.seasonNumber,
    episodeNumber: route.params.episodeNumber,
    onSwitchEpisode: switchToEpisode,
  });

  // Load the source when directStreamUrl becomes available
  const streamReferer = (playerResult?.source === "dizipal_direct" || playerResult?.source === "direct") ? playerResult.referer ?? "" : "";
  const directStreamType = (playerResult?.source === "dizipal_direct" || playerResult?.source === "direct") ? playerResult.streamType ?? "" : "";
  const directEmbedUrl = (playerResult?.source === "dizipal_direct" || playerResult?.source === "direct") ? playerResult.embedUrl ?? "" : "";
  // Memoized so the default-subtitle effect below can depend on it without
  // re-running (and re-selecting) on every render.
  const directSubtitleOptions = useMemo(
    () =>
      (playerResult?.source === "dizipal_direct" || playerResult?.source === "direct")
        ? (playerResult.subtitles ?? [])
            .filter(s => !s.url.includes(".m3u8")) // Skip HLS subtitle playlists for external side-loading
            .map((subtitle) => ({
              ...subtitle,
              url: normalizeSubtitleUrl(
                subtitle.url,
                directEmbedUrl,
                playerResult.url,
                streamReferer,
                directStreamUrl
              )
            }))
        : [],
    [playerResult, directEmbedUrl, streamReferer, directStreamUrl]
  );
  useEffect(() => {
    if (!videoPlayer || !directStreamUrl) return;

    debugLog("[Player] Loading direct stream:", directStreamUrl, "referer:", streamReferer);
    const contentType: ContentType | undefined = directStreamType === "m3u8" ? "hls" : undefined;
    const source = {
      uri: directStreamUrl,
      headers: streamRequestHeaders(streamReferer),
      contentType
    };
    // A new source means a new track list; let the preference re-apply once.
    audioAutoAppliedRef.current = false;
    subtitleChosenByViewerRef.current = false;
    setAvailableAudioTracks([]);
    setSelectedAudioTrack(null);
    // A fresh source gets a fresh reload budget (how recently a fresh link was
    // asked for is kept, so a title cannot be re-resolved in a tight loop).
    streamRecoveryStateRef.current = { ...streamRecoveryStateRef.current, attempts: 0 };
    nativePlaybackStartedRef.current = false;
    void videoPlayer.replaceAsync(source);
    // Don't call play() here â€” wait for readyToPlay status so play() doesn't silently fail
  }, [videoPlayer, directStreamUrl, streamReferer, directStreamType, sourceGeneration]);

  /** One line of telemetry per recovery: which step, why, on which host, how far in. */
  const reportStreamRecovery = useCallback(
    (step: "reload" | "refresh", reason: string | undefined, positionSeconds: number) => {
      if (streamRecoveryReportsRef.current >= MAX_STREAM_RECOVERY_REPORTS) return;
      streamRecoveryReportsRef.current += 1;
      let host: string | null = null;
      try {
        host = directStreamUrl ? new URL(directStreamUrl).hostname : null;
      } catch {
        /* not a URL */
      }
      trackEvent(
        "player_stream_recovery",
        "performance",
        {
          step,
          reason: (reason ?? "unknown").slice(0, 160),
          source: playerResultRef.current?.source ?? null,
          host,
          positionMinutes: Math.round(positionSeconds / 60),
          mediaType: route.params.mediaType,
        },
        "warning"
      );
    },
    [directStreamUrl, route.params.mediaType]
  );

  /**
   * Resolve the title again for a fresh link and carry on from `resumeAt`.
   * The loader covers the swap. If no provider answers, the viewer gets the
   * retryable error — and Retry resumes at the same position.
   */
  const refreshStreamAtPosition = useCallback(
    (resumeAt: number) => {
      if (streamRefreshInFlightRef.current) return;
      streamRefreshInFlightRef.current = true;
      const failed = playerResultRef.current;
      if (resumeAt > 1) pendingResumeSecondsRef.current = resumeAt;
      debugLog(`[Player] Asking for a fresh link to resume at ${resumeAt}s`);
      setLoadError(null);
      setIsPlaybackReady(false);
      // The link being replaced must not be the one this resolve hands back.
      forgetResolvedStream(failed);

      void resolveWebPlayerUrl(buildWebPlayerRequest())
        .then((result) => {
          // The viewer moved on (closed, switched source) while it resolved.
          if (playerResultRef.current !== failed) return;
          if (!isNativeResult(result)) {
            setLoadError(t("player.errorStream"));
            return;
          }
          // A fresh source gets a fresh fallback ladder.
          dizipalRecoveryTriggeredRef.current = false;
          hdfilmRecoveryTriggeredRef.current = false;
          directFallbackPromiseRef.current = null;
          setPlayerResult(result);
          setCurrentStreamUrl(result.streamUrl ?? null);
          setSourceGeneration((generation) => generation + 1);
        })
        .catch(() => {
          if (playerResultRef.current === failed) setLoadError(t("player.errorStream"));
        })
        .finally(() => {
          streamRefreshInFlightRef.current = false;
        });
    },
    [buildWebPlayerRequest, t]
  );

  /**
   * Re-open the CURRENT stream at the position it died on.
   *
   * ExoPlayer reports `status === "error"` for plenty of recoverable things —
   * a seek past the buffered edge, a 5xx on one segment, an expired CDN token,
   * a track switch racing the initial buffer. Those used to tear the screen
   * down and, for `direct` sources, land on the "Not available yet" card, so
   * the viewer saw "this title isn't in our catalog" for a title that was
   * playing a second earlier — and had to back out and re-enter to watch on.
   *
   * Re-issuing the same source is enough to clear all of those: the provider
   * URL is still valid and the position is preserved, so recovery is invisible
   * apart from a short re-buffer. The attempt budget stops a genuinely dead
   * stream from looping forever, and refills after two trouble-free minutes.
   *
   * When the budget is spent, or the link itself has expired, reloading it can
   * only fail the same way: the title is resolved again for a fresh link and
   * playback resumes where it stopped (`refreshStreamAtPosition`). Returns
   * false only when neither is possible right now.
   */
  const recoverCurrentStream = useCallback(
    (reason?: string): boolean => {
      if (!videoPlayer || !directStreamUrl) return false;
      // A fresh link, or a held-back reload, is already on its way.
      if (streamRefreshInFlightRef.current || streamReloadTimerRef.current) return true;

      let resumeAt = 0;
      try {
        resumeAt = videoPlayer.currentTime ?? 0;
      } catch {
        /* expo-video already torn down */
      }
      // A player that just errored can report 0; the last position seen playing is the truth.
      if (resumeAt < 1) resumeAt = lastPlaybackPositionRef.current;

      // A link the CDN refuses outright (410, 403…) is as dead as an expired
      // one: reloading it answers the same, so go straight to a fresh link.
      const failure = classifyStreamFailure(reason);
      const plan = planStreamRecovery(streamRecoveryStateRef.current, {
        linkExpired: isStreamLinkExpired(directStreamUrl) || failure === "gone",
        maxAttempts: MAX_STREAM_RECOVERY_ATTEMPTS,
        now: Date.now(),
      });
      streamRecoveryStateRef.current = plan.state;
      if (plan.step === "none") return false;

      reportStreamRecovery(plan.step, reason, resumeAt);
      if (plan.step === "refresh") {
        refreshStreamAtPosition(resumeAt);
        return true;
      }

      debugLog(
        `[Player] Recovering stream in place (attempt ${plan.state.attempts}/${MAX_STREAM_RECOVERY_ATTEMPTS}) at ${resumeAt}s — ${reason ?? "unknown error"}`
      );

      const reloading = playerResultRef.current;
      const reload = () => {
        streamReloadTimerRef.current = null;
        // The viewer moved on (closed, another source) while the reload was held back.
        if (playerResultRef.current !== reloading) return;
        void videoPlayer
          .replaceAsync({
            uri: directStreamUrl,
            headers: streamRequestHeaders(streamReferer),
            contentType: directStreamType === "m3u8" ? ("hls" as ContentType) : undefined
          })
          .then(() => {
            try {
              if (resumeAt > 0) videoPlayer.currentTime = resumeAt;
              videoPlayer.play();
            } catch {
              /* expo-video already torn down */
            }
          })
          .catch((error: unknown) => {
            debugLog("[Player] In-place recovery failed:", (error as Error)?.message ?? String(error));
            setLoadError(t("player.errorStream"));
          });
      };
      // A rate-limited CDN needs a pause, not another burst of requests.
      const delay = reloadDelayMs(failure, plan.state.attempts);
      if (delay > 0) streamReloadTimerRef.current = setTimeout(reload, delay);
      else reload();

      return true;
    },
    [videoPlayer, directStreamUrl, streamReferer, directStreamType, t, reportStreamRecovery, refreshStreamAtPosition]
  );

  // Freeze watchdog (see streamHealth). A provider CDN can go quiet mid-film
  // without an error: the player buffers for ever and nothing above runs,
  // because nothing was reported. Sample the position; if it has not moved for
  // 20s while it should have, recover exactly as for an error. Never an error
  // card from here: when nothing can be done yet the stream is left buffering
  // and looked at again. Watch rooms drive playback themselves and are left alone.
  useEffect(() => {
    if (!videoPlayer || !isNativeStreamSource || route.params.watchRoomCode) return;
    let watch: StallWatch | null = null;
    const timer = setInterval(() => {
      if (!nativePlaybackStartedRef.current) {
        watch = null;
        return;
      }
      let position = 0;
      let expectingProgress = false;
      try {
        position = videoPlayer.currentTime ?? 0;
        expectingProgress = videoPlayer.status === "loading" || videoPlayer.playing === true;
      } catch {
        return; // expo-video already torn down
      }
      const next = nextStallWatch(watch, { position, expectingProgress, now: Date.now() });
      // Moving again (or first seen): this is a position worth returning to.
      if (next.watch && next.watch !== watch && position > 1) lastPlaybackPositionRef.current = position;
      watch = next.watch;
      if (!next.frozen) return;
      watch = null; // whatever is tried next gets its own 20s
      debugLog(`[Player] Stream frozen at ${position}s — recovering`);
      recoverCurrentStream("freeze");
    }, STREAM_HEALTH_SAMPLE_MS);
    return () => clearInterval(timer);
  }, [videoPlayer, isNativeStreamSource, route.params.watchRoomCode, recoverCurrentStream]);

  // Restore the viewer's remembered soundtrack choice before the first stream
  // reports its tracks, so the very first auto-pick already honours it.
  useEffect(() => {
    let cancelled = false;
    void loadAudioPreference().then((preference) => {
      if (!cancelled) setAudioPreference(preference);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const audioPreferenceRef = useRef(audioPreference);
  audioPreferenceRef.current = audioPreference;

  /**
   * Keep subtitles off until the viewer asks for them.
   *
   * The player used to auto-enable a subtitle whenever the soundtrack wasn't in
   * the viewer's language. That put text over every foreign-language film the
   * viewer had deliberately chosen to watch in its original audio, and clearing
   * it meant opening the CC menu on every single title.
   *
   * Simply not selecting one is not enough: provider masters flag a rendition
   * DEFAULT=YES (the same trick that dubs the audio), and ExoPlayer honours it
   * whenever it publishes a track list. So clear it on every republish until a
   * manual pick sets `subtitleChosenByViewerRef`.
   */
  const enforceSubtitlesOff = useCallback(() => {
    if (subtitleChosenByViewerRef.current) return;

    try {
      if (videoPlayer.subtitleTrack) {
        debugLog("[Player] Clearing provider-default subtitle track");
        videoPlayer.subtitleTrack = null;
      }
    } catch {
      /* expo-video already torn down */
    }
    setSelectedSubtitleTrack(null);
  }, [videoPlayer]);

  /**
   * Adopt a freshly published track list and, once per source, override the
   * provider's DEFAULT rendition with the preferred one. Skipping the override
   * when the pick already matches avoids a needless mid-playback audio switch.
   */
  const applyAudioTracks = useCallback(
    (tracks: AudioTrack[]) => {
      setAvailableAudioTracks(tracks);
      try {
        setSelectedAudioTrack(videoPlayer.audioTrack ?? null);
      } catch {
        /* expo-video already torn down */
      }

      if (audioAutoAppliedRef.current || tracks.length < 2) return;

      const preferred = pickPreferredAudioTrack(tracks, audioPreferenceRef.current);
      audioAutoAppliedRef.current = true;
      if (!preferred) return;

      try {
        if (videoPlayer.audioTrack?.id === preferred.id) return;
        debugLog("[Player] Selecting preferred audio track:", preferred.label, preferred.language);
        videoPlayer.audioTrack = preferred;
        setSelectedAudioTrack(preferred);
      } catch {
        /* expo-video already torn down */
      }
    },
    [videoPlayer]
  );

  useEffect(() => {
    if (!videoPlayer) return;

    let hasStarted = false;

    const statusSub = videoPlayer.addListener("statusChange", (ev: any) => {
      if (ev.status === "readyToPlay" && !hasStarted) {
        hasStarted = true;
        debugLog("[Player] Ready - starting playback");
        debugLog("[Player] Available subtitle tracks:", JSON.stringify(videoPlayer.availableSubtitleTracks));
        setAvailableSubtitleTracks(videoPlayer.availableSubtitleTracks);
        enforceSubtitlesOff();
        applyAudioTracks(videoPlayer.availableAudioTracks ?? []);
        const resumeAt = pendingResumeSecondsRef.current;
        pendingResumeSecondsRef.current = null;
        if (resumeAt !== null) {
          // A fresh link for a film already under way: carry on where it stopped.
          try {
            videoPlayer.currentTime = resumeAt;
          } catch {
            /* expo-video already torn down */
          }
          videoPlayer.play();
        } else if (!handleContinueWatchingReady()) {
          // Continue-watching may hold playback for the resume prompt, or seek
          // to the saved position and start itself.
          videoPlayer.play();
        }
        setIsPlaybackReady(true);
      } else if (ev.status === "readyToPlay" && pendingResumeSecondsRef.current !== null) {
        // The fresh link came back as the very same URL, so these listeners were
        // not re-attached and the branch above did not run.
        const resumeAt = pendingResumeSecondsRef.current;
        pendingResumeSecondsRef.current = null;
        try {
          videoPlayer.currentTime = resumeAt;
        } catch {
          /* expo-video already torn down */
        }
        videoPlayer.play();
      }
      if (ev.status === "error") {
        debugLog("[Player] Video error:", ev.error?.message);

        // A stream that has already produced frames IS the right stream. An
        // error after that point is a hiccup (seek past the buffer, one bad
        // segment, an expired token, a track switch racing the load), so
        // recover in place and leave `playerResult` — and the whole screen —
        // alone. Only a stream that never started is evidence the SOURCE is
        // wrong, and only then is it worth walking the fallback ladder.
        // (`hasStarted` belongs to this subscription and starts over whenever
        // the listeners are re-attached; the ref remembers across that.)
        if ((hasStarted || nativePlaybackStartedRef.current) && recoverCurrentStream(ev.error?.message)) return;

        setIsPlaybackReady(false);
        // An HDFilm stream that will not start: ask the other providers for a
        // native stream of the same title. Never the provider's page player.
        // If they were already asked for this source, fall through and fail the
        // title — returning here left the loader up with nothing behind it.
        const failed = playerResultRef.current;
        if (
          failed?.source === "direct" &&
          failed.webViewFallbackUrl &&
          recoverFromHdFilmFailure(ev.error?.message ?? "native_error")
        ) {
          return;
        }
        if (failed?.source === "dizipal_direct" && failed.streamUrl) {
          setLoadError(null);
          setPlayerResult({ ...failed, source: "dizipal_html5" });
          return;
        }
        // NOT `not_found`. We resolved this title on a provider — the stream
        // just won't play. Claiming "isn't in our catalog yet" sends the
        // viewer away from a title that a retry usually fixes.
        failPlayableTitle(ev.error?.message ?? "native_error");
      }
    });

    const playingSub = videoPlayer.addListener("playingChange", (ev: any) => {
      if (!ev.isPlaying) return;
      hasStarted = true;
      nativePlaybackStartedRef.current = true;
      // Unconditionally, not just on the first play: a recovered error left
      // `isPlaybackReady` false, and nothing else flips it back — which is the
      // "I can hear it but the screen stays black" case, the black screen being
      // the loading overlay still painted over a playing video.
      setIsPlaybackReady(true);
      setLoadError(null);
    });

    const subtitleSub = videoPlayer.addListener("availableSubtitleTracksChange", (ev: any) => {
      debugLog("[Player] Subtitle tracks available:", JSON.stringify(ev.availableSubtitleTracks));
      setAvailableSubtitleTracks(ev.availableSubtitleTracks);
      // A republished list is where a DEFAULT=YES rendition sneaks back in.
      enforceSubtitlesOff();
    });

    const subtitleTrackSub = videoPlayer.addListener("subtitleTrackChange", (ev: any) => {
      if (ev.subtitleTrack && !subtitleChosenByViewerRef.current) {
        enforceSubtitlesOff();
        return;
      }
      setSelectedSubtitleTrack(ev.subtitleTrack ?? null);
    });

    // HLS audio renditions often arrive after readyToPlay (ExoPlayer publishes
    // them once the master playlist's alternate groups are parsed), so the
    // auto-pick has to run from this event too — not just from statusChange.
    const audioSub = videoPlayer.addListener("availableAudioTracksChange", (ev: any) => {
      applyAudioTracks(ev.availableAudioTracks ?? []);
    });

    const audioTrackSub = videoPlayer.addListener("audioTrackChange", (ev: any) => {
      setSelectedAudioTrack(ev.audioTrack ?? null);
    });

    return () => {
      statusSub.remove();
      playingSub.remove();
      subtitleSub.remove();
      subtitleTrackSub.remove();
      audioSub.remove();
      audioTrackSub.remove();
    };
  }, [videoPlayer, handleContinueWatchingReady, applyAudioTracks, enforceSubtitlesOff, recoverCurrentStream, recoverFromHdFilmFailure, failPlayableTitle]);

  useEffect(() => {
    if (!selectedExternalSubtitle || selectedExternalSubtitle.url.includes(".m3u8")) {
      setExternalSubtitleCues([]);
      setActiveSubtitleText(null);
      return;
    }

    let cancelled = false;

    const subtitleReferer = directEmbedUrl || streamReferer;
    const subtitleOrigin = subtitleReferer
      ? (() => {
          try {
            return new URL(subtitleReferer).origin;
          } catch {
            return undefined;
          }
        })()
      : undefined;

    const headers = {
      Accept: "text/vtt,text/plain,application/x-subrip,*/*",
      "User-Agent": PLAYER_WEBVIEW_USER_AGENT,
      ...(subtitleReferer ? { Referer: subtitleReferer } : {}),
      ...(subtitleOrigin ? { Origin: subtitleOrigin } : {})
    };

    axios
      .get<string>(selectedExternalSubtitle.url, {
        timeout: 10000,
        responseType: "text",
        headers,
        transformResponse: [(data) => (typeof data === "string" ? data : String(data ?? ""))]
      })
      .then((response) => {
        if (cancelled) return;
        debugLog(
          "[Player] Subtitle response preview:",
          response.data.slice(0, 200).replace(/\s+/g, " ")
        );
        const cues = parseSubtitleDocument(response.data);
        debugLog("[Player] Parsed external subtitles:", selectedExternalSubtitle.label, cues.length);
        if (cues.length === 0) {
          // Log raw bytes to debug encoding issues
          const rawChars = response.data.slice(0, 60);
          debugLog("[Player] Subtitle raw char codes:", Array.from(rawChars).map((c: string) => c.charCodeAt(0)).join(","));
        }
        setExternalSubtitleCues(cues);
      })
      .catch((error) => {
        if (cancelled) return;
        debugLog("[Player] Failed to load external subtitles:", selectedExternalSubtitle.url, error?.message ?? String(error));
        setExternalSubtitleCues([]);
        setActiveSubtitleText(null);
      });

    return () => {
      cancelled = true;
    };
  }, [directEmbedUrl, selectedExternalSubtitle, streamReferer]);

  useEffect(() => {
    if (!videoPlayer || !selectedExternalSubtitle) {
      setActiveSubtitleText(null);
      return;
    }

    const syncSubtitle = (currentTime: number) => {
      if (externalSubtitleCues.length === 0) {
        setActiveSubtitleText(null);
        return;
      }

      setActiveSubtitleText(subtitleTextAt(externalSubtitleCues, currentTime));
    };

    syncSubtitle(videoPlayer.currentTime ?? 0);
    const intervalId = setInterval(() => {
      syncSubtitle(videoPlayer.currentTime ?? 0);
    }, 250);

    return () => {
      clearInterval(intervalId);
      setActiveSubtitleText(null);
    };
  }, [videoPlayer, selectedExternalSubtitle, externalSubtitleCues]);

  useEffect(() => {
    if (playerResult?.source !== "dizipal_direct" && playerResult?.source !== "direct") {
      setIsSubtitleMenuOpen(false);
      setIsQualityMenuOpen(false);
      setIsAudioMenuOpen(false);
    }
  }, [playerResult?.source]);

  const toggleQualityMenu = useCallback(() => {
    if (!playerResult?.qualityOptions?.length) return;
    setIsQualityMenuOpen((curr) => {
      if (!curr) {
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      } else {
        scheduleHideClose();
      }
      return !curr;
    });
    setIsSubtitleMenuOpen(false);
  }, [playerResult?.qualityOptions, scheduleHideClose]);

  const selectQuality = useCallback((url: string) => {
    if (url === currentStreamUrl) return;
    const currentTime = videoPlayer.currentTime;
    setCurrentStreamUrl(url);
    setIsQualityMenuOpen(false);
    scheduleHideClose();
    videoPlayer.replaceAsync({
      uri: url,
      headers: streamRequestHeaders(streamReferer),
      contentType: directStreamType === "m3u8" ? "hls" : undefined
    }).then(() => {
      videoPlayer.currentTime = currentTime;
      videoPlayer.play();
    }).catch((error: unknown) => {
      // Without this the rejection was unhandled and the viewer sat on a frozen
      // frame with no error and no way back to the quality that was working.
      debugLog("[Player] Quality switch failed:", (error as Error)?.message ?? String(error));
      setLoadError("Couldn't switch quality. Please try again.");
    });
  }, [videoPlayer, currentStreamUrl, streamReferer, directStreamType]);

  const toggleDirectSubtitleMenu = useCallback(() => {
    if (directSubtitleOptions.length === 0 && availableSubtitleTracks.length === 0) return;
    setIsSubtitleMenuOpen((current) => {
      if (!current) {
        // Opening menu — pause auto-hide
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      } else {
        // Closing menu — restart auto-hide
        scheduleHideClose();
      }
      return !current;
    });
    setIsQualityMenuOpen(false);
  }, [directSubtitleOptions.length, availableSubtitleTracks.length, scheduleHideClose]);

  const selectSubtitleTrack = useCallback((track: SubtitleTrack | null) => {
    subtitleChosenByViewerRef.current = true;
    videoPlayer.subtitleTrack = track;
    setSelectedSubtitleTrack(track);
    setSelectedExternalSubtitle(null);
    setExternalSubtitleCues([]);
    setActiveSubtitleText(null);
    setIsSubtitleMenuOpen(false);
    scheduleHideClose();
  }, [videoPlayer, scheduleHideClose]);

  const selectExternalSubtitle = useCallback((subtitle: DirectSubtitleOption | null) => {
    subtitleChosenByViewerRef.current = true;
    videoPlayer.subtitleTrack = null;
    setSelectedSubtitleTrack(null);
    setSelectedExternalSubtitle(subtitle);
    setExternalSubtitleCues([]);
    setActiveSubtitleText(null);
    setIsSubtitleMenuOpen(false);
    scheduleHideClose();
  }, [videoPlayer, scheduleHideClose]);

  const toggleAudioMenu = useCallback(() => {
    if (availableAudioTracks.length < 2) return;
    setIsAudioMenuOpen((current) => {
      if (!current) {
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      } else {
        scheduleHideClose();
      }
      return !current;
    });
    setIsSubtitleMenuOpen(false);
    setIsQualityMenuOpen(false);
  }, [availableAudioTracks.length, scheduleHideClose]);

  const selectAudioTrack = useCallback(
    (track: AudioTrack) => {
      // Remember the CHOICE, not the track object: ids are per-stream, so the
      // next title needs a language (or "original") to re-derive the pick from.
      const language = resolveAudioTrackLanguage(track);
      const nextPreference: AudioPreference = language
        ? { kind: "language", language }
        : DEFAULT_AUDIO_PREFERENCE;

      setAudioPreference(nextPreference);
      void saveAudioPreference(nextPreference);

      try {
        const currentTime = videoPlayer.currentTime;
        videoPlayer.audioTrack = track;
        // ExoPlayer can restart the rendition at the segment boundary; pinning
        // the position keeps the switch seamless instead of jumping back.
        videoPlayer.currentTime = currentTime;
      } catch {
        /* expo-video already torn down */
      }

      setSelectedAudioTrack(track);
      audioAutoAppliedRef.current = true;
      setIsAudioMenuOpen(false);
      scheduleHideClose();
    },
    [videoPlayer, scheduleHideClose]
  );

  // The top-right control strip is laid out on a fixed 46px pitch starting at
  // right:16. Deriving each optional button's slot (instead of hardcoding its
  // offset) keeps the strip gap-free whichever combination is present.
  const CONTROL_SLOT_PITCH = 46;
  const FIRST_OPTIONAL_SLOT_RIGHT = 154; // after close / fit / CC
  const hasMultipleAudioTracks = availableAudioTracks.length > 1;
  const hasQualityOptions = (playerResult?.qualityOptions?.length ?? 0) > 1;
  const slotRight = (index: number) => FIRST_OPTIONAL_SLOT_RIGHT + index * CONTROL_SLOT_PITCH;
  const audioButtonRight = slotRight(0);
  const qualityButtonRight = slotRight(hasMultipleAudioTracks ? 1 : 0);
  const episodeButtonRight = slotRight((hasMultipleAudioTracks ? 1 : 0) + (hasQualityOptions ? 1 : 0));

  // Retry. A provider WebView (only trailer pages now) reloads in place; a
  // native stream or "Not available" re-runs the whole resolve — reloading a
  // WebView that is not there did nothing.
  const retryPlayback = () => {
    setLoadError(null);
    setIsPlaybackReady(false);
    const source = playerResult?.source;
    if (source === "hdfilm" || source === "dizipal" || source === "dizipal_embed") {
      webViewRef.current?.reload();
      return;
    }
    forgetProviderBackoff();
    // Retry must not be answered with the remembered link that just failed.
    forgetResolvedStream(playerResult);
    setPlayerResult(null);
    setCurrentStreamUrl(null);
    setResolveNonce((nonce) => nonce + 1);
  };

  // A load error ends the loading state — otherwise the error card (which only
  // renders when not loading) sat forever behind the spinner.
  const isLoading = isResolving || (!isPlaybackReady && !loadError && playerResult?.source !== "not_found");
  const isNotAvailable = playerResult?.source === "not_found";

  const isDirectStream = playerResult?.source === "dizipal_direct" || playerResult?.source === "direct";
  const isHlsWebViewStream = playerResult?.source === "dizipal_html5";

  if (isHlsWebViewStream && playerResult?.streamUrl) {
    return (
      <View style={styles.root}>
        <HlsWebPlayer
          streamUrl={playerResult.streamUrl}
          embedUrl={playerResult.embedUrl ?? null}
          pageUrl={playerResult.url}
          referer={playerResult.referer ?? null}
          subtitles={playerResult.subtitles ?? []}
          onEvent={handleHlsWebPlayerEvent}
        />
        {isLoading && (
          <PlayerLoadingOverlay
            title={route.params.title}
            seasonNumber={route.params.seasonNumber}
            episodeNumber={route.params.episodeNumber}
          />
        )}
        <Animated.View style={[styles.closeButton, { zIndex: 20 }]}>
          <TouchableOpacity onPress={handleClose} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.close")}>
            <Feather name="x" size={18} color="#FFFFFF" />
          </TouchableOpacity>
        </Animated.View>
      </View>
    );
  }

  // Direct stream: completely isolated render tree
  if (isDirectStream && directStreamUrl) {
    return (
      <View style={styles.root}>
        <VideoView
          player={videoPlayer}
          style={styles.nativePlayer}
          contentFit={videoFit}
          nativeControls
          // SurfaceView, not TextureView: many provider streams are HDR
          // (PQ/BT.2020 — The Mandalorian among them), and Android's TextureView
          // does not tone-map HDR to an SDR display, so PQ video renders dark
          // and dim. SurfaceView goes through the display compositor's HDR path,
          // and expo-video recommends it for all but overlapping-video cases.
          // A Watch Together room is that case: its face-cam RTCView tiles only
          // compose above the video when the video is a TextureView, so the
          // room keeps it (its streams are the same whichever device hosts).
          surfaceType={route.params.watchRoomCode ? "textureView" : "surfaceView"}
          onTouchEnd={toggleCloseBtn}
        />
        {route.params.watchRoomCode && route.params.watchRoomNickname ? (
          <WatchRoomBoundary onExit={handleClose}>
            <WatchRoomLayer
              player={videoPlayer}
              code={route.params.watchRoomCode}
              nickname={route.params.watchRoomNickname}
              onExit={handleClose}
            />
          </WatchRoomBoundary>
        ) : null}
        {isLoading && (
          <PlayerLoadingOverlay
            title={route.params.title}
            seasonNumber={route.params.seasonNumber}
            episodeNumber={route.params.episodeNumber}
          />
        )}
        {/* Always-visible close button during loading, so a stuck stream
            can still be backed out of without resorting to the system
            back gesture. zIndex above the loader (loaderOverlay is 10). */}
        {isLoading && (
          <Animated.View style={[styles.closeButton, { zIndex: 20 }]}>
            <TouchableOpacity onPress={handleClose} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.close")}>
              <Feather name="x" size={18} color="#FFFFFF" />
            </TouchableOpacity>
          </Animated.View>
        )}
        {!isLoading && (isSubtitleMenuOpen || isAudioMenuOpen) && (
          <Pressable
            style={styles.subtitleMenuBackdrop}
            onPress={() => {
              setIsSubtitleMenuOpen(false);
              setIsAudioMenuOpen(false);
            }}
          />
        )}
        {!isLoading && showCloseBtn && (
          <>
            <Animated.View style={[styles.closeButton, { opacity: closeBtnOpacity }]}>
              <TouchableOpacity onPress={handleClose} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.close")}>
                <Feather name="x" size={18} color="#FFFFFF" />
              </TouchableOpacity>
            </Animated.View>

            <Animated.View style={[styles.scalingButton, { opacity: closeBtnOpacity }]}>
              <TouchableOpacity onPress={toggleVideoFit} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.toggleFit")}>
                <Feather name={videoFit === "contain" ? "maximize" : "minimize"} size={18} color="#FFFFFF" />
              </TouchableOpacity>
            </Animated.View>

            <Animated.View style={[styles.ccButton, { opacity: closeBtnOpacity }]}>
              <TouchableOpacity
                onPress={toggleDirectSubtitleMenu}
                activeOpacity={directSubtitleOptions.length > 0 || availableSubtitleTracks.length > 0 ? 0.8 : 1}
                accessibilityRole="button"
                accessibilityLabel={t("player.a11y.subtitles")}
                accessibilityState={{ disabled: directSubtitleOptions.length === 0 && availableSubtitleTracks.length === 0 }}
                style={[
                  styles.closeButtonInner,
                  directSubtitleOptions.length === 0 &&
                  availableSubtitleTracks.length === 0 &&
                  styles.controlButtonDisabled
                ]}
              >
                <MaterialIcons name="closed-caption" size={20} color="#FFFFFF" />
              </TouchableOpacity>
            </Animated.View>

            {hasMultipleAudioTracks && (
              <Animated.View style={[styles.ccButton, { right: audioButtonRight, opacity: closeBtnOpacity }]}>
                <TouchableOpacity
                  onPress={toggleAudioMenu}
                  activeOpacity={0.8}
                  style={styles.closeButtonInner}
                  accessibilityRole="button"
                  accessibilityLabel={t("player.a11y.audio")}
                >
                  <MaterialIcons name="multitrack-audio" size={20} color="#FFFFFF" />
                </TouchableOpacity>
              </Animated.View>
            )}

            {hasQualityOptions && (
              <Animated.View style={[styles.ccButton, { right: qualityButtonRight, opacity: closeBtnOpacity }]}>
                <TouchableOpacity
                  onPress={toggleQualityMenu}
                  activeOpacity={0.8}
                  style={styles.closeButtonInner}
                  accessibilityRole="button"
                  accessibilityLabel={t("player.a11y.quality")}
                >
                  <MaterialIcons name="settings" size={20} color="#FFFFFF" />
                </TouchableOpacity>
              </Animated.View>
            )}

            {isSeriesNativePath && nextEpisode.seasons.length > 0 && (
              <Animated.View style={[styles.ccButton, { right: episodeButtonRight, opacity: closeBtnOpacity }]}>
                <TouchableOpacity
                  onPress={() => setEpisodePickerOpen(true)}
                  activeOpacity={0.8}
                  style={styles.closeButtonInner}
                  accessibilityRole="button"
                  accessibilityLabel={t("playerAutonomy.episodes")}
                >
                  <MaterialIcons name="playlist-play" size={22} color="#FFFFFF" />
                </TouchableOpacity>
              </Animated.View>
            )}

            {(isSubtitleMenuOpen || isQualityMenuOpen || isAudioMenuOpen) && (
              <View style={styles.subtitleMenu}>
                {isSubtitleMenuOpen && (
                  <>
                    <Text style={styles.subtitleMenuHeader}>Subtitles</Text>
                    <TouchableOpacity
                      activeOpacity={0.8}
                      style={[
                        styles.subtitleMenuItem,
                        selectedExternalSubtitle == null && selectedSubtitleTrack == null && styles.subtitleMenuItemActive
                      ]}
                      onPress={() => {
                        if (directSubtitleOptions.length > 0) {
                          selectExternalSubtitle(null);
                        } else {
                          selectSubtitleTrack(null);
                        }
                      }}
                    >
                      <Text style={styles.subtitleMenuItemLabel}>Off</Text>
                      {selectedExternalSubtitle == null && selectedSubtitleTrack == null && (
                        <Feather name="check" size={15} color="#FFFFFF" />
                      )}
                    </TouchableOpacity>
                    {directSubtitleOptions.length > 0
                      ? directSubtitleOptions.map((subtitle) => {
                          const isActive = selectedExternalSubtitle?.url === subtitle.url;

                          return (
                            <TouchableOpacity
                              key={subtitle.url}
                              activeOpacity={0.8}
                              style={[styles.subtitleMenuItem, isActive && styles.subtitleMenuItemActive]}
                              onPress={() => selectExternalSubtitle(subtitle)}
                            >
                              <Text style={styles.subtitleMenuItemLabel}>{subtitle.label}</Text>
                              <View style={styles.subtitleMenuItemTrailing}>
                                <Text style={styles.subtitleMenuItemMeta}>{subtitle.lang || "SUB"}</Text>
                                {isActive && (
                                  <Feather name="check" size={15} color="#FFFFFF" style={styles.subtitleMenuCheck} />
                                )}
                              </View>
                            </TouchableOpacity>
                          );
                        })
                      : availableSubtitleTracks.map((track) => {
                          const isActive = selectedSubtitleTrack?.id === track.id;

                          return (
                            <TouchableOpacity
                              key={track.id}
                              activeOpacity={0.8}
                              style={[styles.subtitleMenuItem, isActive && styles.subtitleMenuItemActive]}
                              onPress={() => selectSubtitleTrack(track)}
                            >
                              <Text style={styles.subtitleMenuItemLabel}>{getSubtitleTrackLabel(track)}</Text>
                              <View style={styles.subtitleMenuItemTrailing}>
                                <Text style={styles.subtitleMenuItemMeta}>{track.language || "SUB"}</Text>
                                {isActive && (
                                  <Feather name="check" size={15} color="#FFFFFF" style={styles.subtitleMenuCheck} />
                                )}
                              </View>
                            </TouchableOpacity>
                          );
                        })}
                  </>
                )}

                {isAudioMenuOpen && (
                  <>
                    <Text style={styles.subtitleMenuHeader}>{t("player.audio")}</Text>
                    {availableAudioTracks.map((track, index) => {
                      const isActive = selectedAudioTrack?.id === track.id;
                      const language = resolveAudioTrackLanguage(track);

                      return (
                        <TouchableOpacity
                          key={track.id}
                          activeOpacity={0.8}
                          style={[styles.subtitleMenuItem, isActive && styles.subtitleMenuItemActive]}
                          onPress={() => selectAudioTrack(track)}
                        >
                          <Text style={styles.subtitleMenuItemLabel}>{getAudioTrackLabel(track, index)}</Text>
                          <View style={styles.subtitleMenuItemTrailing}>
                            {language ? (
                              <Text style={styles.subtitleMenuItemMeta}>{language.toUpperCase()}</Text>
                            ) : null}
                            {isActive && (
                              <Feather name="check" size={15} color="#FFFFFF" style={styles.subtitleMenuCheck} />
                            )}
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </>
                )}

                {isQualityMenuOpen && playerResult?.qualityOptions && (
                  <>
                    <Text style={styles.subtitleMenuHeader}>Quality</Text>
                    {playerResult.qualityOptions.map((option) => {
                      const isActive = option.url === currentStreamUrl;
                      return (
                        <TouchableOpacity
                          key={option.url}
                          activeOpacity={0.8}
                          style={[styles.subtitleMenuItem, isActive && styles.subtitleMenuItemActive]}
                          onPress={() => selectQuality(option.url)}
                        >
                          <Text style={styles.subtitleMenuItemLabel}>{option.label}</Text>
                          {isActive && (
                            <Feather name="check" size={15} color="#FFFFFF" />
                          )}
                        </TouchableOpacity>
                      );
                    })}
                  </>
                )}
              </View>
            )}

          </>
        )}
        {!isLoading && activeSubtitleText && (
          <View pointerEvents="none" style={styles.subtitleOverlay}>
            <Text style={styles.subtitleOverlayText}>{activeSubtitleText}</Text>
          </View>
        )}
        <ContinueWatchingModal
          visible={resumePromptPosition != null}
          positionSeconds={resumePromptPosition ?? 0}
          onResume={handleResumeChoice}
          onStartOver={handleStartOverChoice}
        />
        {!isLoading && isSeriesNativePath && nextEpisode.nextEpisode && (
          <NextEpisodePill
            countdown={nextEpisode.countdown}
            nextEpisode={nextEpisode.nextEpisode}
            onPlayNext={nextEpisode.playNext}
            onCancel={nextEpisode.cancelCountdown}
            onDismiss={nextEpisode.dismissNextEpisode}
          />
        )}
        {isSeriesNativePath && (
          <EpisodePickerSheet
            visible={episodePickerOpen}
            onClose={() => setEpisodePickerOpen(false)}
            seriesId={Number(route.params.tmdbId)}
            seasons={nextEpisode.seasons}
            currentSeason={route.params.seasonNumber ?? 1}
            currentEpisode={route.params.episodeNumber ?? 1}
            autoPlayEnabled={nextEpisode.autoPlayEnabled}
            onToggleAutoPlay={nextEpisode.toggleAutoPlay}
            isEpisodeWatched={isEpisodeWatched}
            onSelectEpisode={switchToEpisode}
          />
        )}
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {/* Close â€” auto-hides after 3s, tap screen to toggle */}
      {showCloseBtn && (
        <>
          <Animated.View style={[styles.closeButton, { opacity: closeBtnOpacity }]}>
            <TouchableOpacity onPress={handleClose} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.close")}>
              <Feather name="x" size={18} color="#FFFFFF" />
            </TouchableOpacity>
          </Animated.View>

          {(playerResult?.source === 'hdfilm' || playerResult?.source === 'dizipal' || playerResult?.source === 'dizipal_embed') && (
            <Animated.View style={[styles.scalingButton, { opacity: closeBtnOpacity }]}>
              <TouchableOpacity onPress={toggleVideoFit} activeOpacity={0.8} style={styles.closeButtonInner} accessibilityRole="button" accessibilityLabel={t("player.a11y.toggleFit")}>
                <Feather name={videoFit === 'contain' ? 'maximize' : 'minimize'} size={18} color="#FFFFFF" />
              </TouchableOpacity>
            </Animated.View>
          )}
        </>
      )}

      {/* Loading overlay */}
      {isLoading && (
        <PlayerLoadingOverlay
          title={route.params.title}
          seasonNumber={route.params.seasonNumber}
          episodeNumber={route.params.episodeNumber}
        />
      )}

      {/* Error */}
      {loadError && !isLoading && (
        <View style={styles.loaderOverlay}>
          <Text style={styles.errorTitle}>{t("player.errorTitle")}</Text>
          <Text style={styles.errorText}>{loadError}</Text>
          <TouchableOpacity style={[styles.retryButton, { backgroundColor: theme.colors.primary }]} accessibilityRole="button" accessibilityLabel={t("player.a11y.retry")} onPress={retryPlayback}>
            <Text style={styles.retryText}>{t("common.retry")}</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Not Available */}
      {isNotAvailable && !isResolving && (
        <Reanimated.View entering={FadeIn.duration(320)} style={styles.notAvailableOverlay}>
          <View style={styles.notAvailableBadge}>
            <View style={[styles.notAvailableBadgeInner, { backgroundColor: theme.colors.primary + "22" }]}>
              <Feather name="film" size={34} color={theme.colors.primary} />
            </View>
          </View>
          <Text style={styles.notAvailableTitle}>{t("player.notAvailableTitle")}</Text>
          <Text style={styles.notAvailableSubtitle} numberOfLines={2}>
            {t("player.notAvailableBody", { title: route.params.title })}
          </Text>
          <Text style={styles.notAvailableHint}>{t("player.notAvailableHint")}</Text>
          <TouchableOpacity style={[styles.goBackButton, { backgroundColor: theme.colors.primary, shadowColor: theme.colors.primary }]} onPress={handleClose} activeOpacity={0.85} accessibilityRole="button" accessibilityLabel={t("common.goBack")}>
            <Feather name="arrow-left" size={16} color="#FFFFFF" />
            <Text style={styles.goBackText}>{t("common.goBack")}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.tryAgainButton} onPress={retryPlayback} activeOpacity={0.7} accessibilityRole="button" accessibilityLabel={t("player.a11y.retry")}>
            <Feather name="refresh-cw" size={14} color="rgba(255,255,255,0.7)" />
            <Text style={styles.tryAgainText}>{t("player.tryAgain")}</Text>
          </TouchableOpacity>
        </Reanimated.View>
      )}

      {/* YouTube Native Player for trailers */}
      {playerResult && playerResult.source === "youtube_embed" && (
        <View style={[styles.webView, { justifyContent: "center" }]}>
          <YoutubeIframe
            height={windowHeight > windowWidth ? windowWidth * (9 / 16) : windowHeight}
            width={windowWidth}
            videoId={playerResult.url}
            play={true}
            onReady={handlePlaybackReady}
            onError={handleError}
            onFullScreenChange={handleFullScreenChange}
            initialPlayerParams={{
              preventFullScreen: false,
              controls: true,
              modestbranding: true,
              rel: false
            }}
          />
        </View>
      )}

      {/* WebView for Dizipal embed (direct embed URL â€” full JWPlayer with subs/audio) */}
      {playerResult?.source === "dizipal_embed" && (
        <WebView
          ref={webViewRef}
          source={{ uri: playerResult.url, headers: { Referer: getProviderConfig("dizipal").referer } }}
          style={styles.webView}
          injectedJavaScriptBeforeContentLoaded={getEmbedInjectBefore(videoFit)}
          injectedJavaScript={getEmbedInjectAfter(videoFit)}
          injectedJavaScriptForMainFrameOnly={false}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          allowsFullscreenVideo
          scalesPageToFit={false}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled
          cacheEnabled={false}
          mixedContentMode="always"
          originWhitelist={["*"]}
          userAgent={PLAYER_WEBVIEW_USER_AGENT}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          onMessage={handleMessage}
          onError={handleError}
          onNavigationStateChange={handleNavChange}
          onShouldStartLoadWithRequest={(req) => shouldAllowPlayerWebViewRequest(req, playerResult.url)}
        />
      )}

      {/* WebView for HDFilm/Dizipal page sources */}
      {playerResult && (playerResult.source === "hdfilm" || playerResult.source === "dizipal") && (
        <WebView
          ref={webViewRef}
          source={{ uri: playerResult.url }}
          style={styles.webView}
          injectedJavaScriptBeforeContentLoaded={
            playerResult.source?.includes('embed')
              ? getEmbedInjectBefore(videoFit)
              : getInjectBefore(playerResult?.source as WebViewProviderSource, videoFit)
          }
          injectedJavaScript={getInjectAfter(
            playerResult?.source as WebViewProviderSource,
            route.params.mediaType,
            videoFit,
            route.params.seasonNumber,
            route.params.episodeNumber
          )}
          injectedJavaScriptForMainFrameOnly={false}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          allowsFullscreenVideo
          scalesPageToFit={false}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled
          cacheEnabled={false}
          mixedContentMode="always"
          originWhitelist={["*"]}
          userAgent={PLAYER_WEBVIEW_USER_AGENT}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          onMessage={handleMessage}
          onError={handleError}
          onNavigationStateChange={handleNavChange}
          onShouldStartLoadWithRequest={(req) => shouldAllowPlayerWebViewRequest(req, playerResult.url)}
        />
      )}
      <QualityWarningModal
        visible={qualityWarning !== null}
        qualityLabel={qualityWarning?.label ?? ""}
        onGoBack={() => {
          setQualityWarning(null);
          void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
          navigation.goBack();
        }}
        onContinue={() => {
          if (qualityWarning) {
            setPlayerResult(qualityWarning.result);
            setCurrentStreamUrl(qualityWarning.result.streamUrl ?? null);
          }
          setQualityWarning(null);
        }}
      />
    </View>
  );
}
