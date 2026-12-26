import assert from "node:assert/strict";
import test from "node:test";

import axios from "axios";

import { __resetHdfilmChallengeForTests, hdfilmSession } from "../src/services/hdfilmSession";
import { __internal } from "../src/services/WebPlayerService";

// Read only at call time, so setting it after the imports is enough.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

// ---------------------------------------------------------------------------
// Since 2026-12-07 an HDFilm film or episode page no longer names its player.
// The iframe is `data-src="about:blank"`, the sources are buttons, and the
// page's script asks `/video/{id}/` for an address under `/__hdc/`, which
// redirects to the player. The app found no player on any page and answered
// `hd:no_stream` for a week, for every viewer HDFilm accepts. The pages below
// are cut down from captures of 2026-12-14.
// ---------------------------------------------------------------------------

const BASE = "https://www.hdfilmcehennemi.is";
const STREAM = "https://s231.rapidrame.com/hls2/01/00015/3ucbctb9h6zt_,l,n,.urlset/master.m3u8?t=abc&s=1";
const RPLAYER = `${BASE}/rplayer/3ucbctb9h6zt/`;
const RPLAYER_GATE = `${BASE}/__hdc/r/9cdeabb67dafdf35358e88b803957c2cc5a26404/`;
const CLOSE_GATE = `${BASE}/__hdc/c/46120b2880aeb581fba78e57e894cb8b85935fbf9ed8cb40d27c833bdbd5b475/`;

function filmPage(buttons: string): string {
  return [
    '<nav><div class="alternative-links" data-active="1" data-lang="dual">',
    buttons,
    "</div></nav>",
    '<div class="video-container" aria-label="Player" hidden>',
    '<iframe data-v="155144" data-src="about:blank" scrolling="no" allowfullscreen="true"></iframe></div>',
  ].join("\n");
}

const CLOSE_BUTTON = '<button class="alternative-link" data-active="1" data-video="155144"> Close </button>';
const RAPIDRAME_BUTTON = '<button class="alternative-link" data-active="" data-video="122909"> Rapidrame </button>';
const DECOY_BUTTON =
  '<button class="alternative-link n849ot" data-active="" data-video="969727" aria-hidden="true" tabindex="-1" inert> Close </button>';

function sourceAnswer(kind: "rapidrame" | "close", gate: string): string {
  return JSON.stringify({
    success: true,
    data: { html: `<iframe class="${kind}" data-src="${gate}" scrolling="no" allowfullscreen="true"></iframe>` },
  });
}

/** The player page: the inline source of 2026-11, guarded on a hidden element. */
function playerPage(): string {
  const pieces = Buffer.from(STREAM, "latin1").toString("base64").match(/.{1,7}/g) ?? [];
  return [
    '<div id="player"></div> <div id="pk" data-v="euawsK" style="display:none" aria-hidden="true"></div><script>',
    "function w7a4g(p){var s=p.join('');return atob(s)}",
    "var configs = {",
    " //sources: [{file:atob(file_link)}],",
    " sources: [{file:(function(){ try{ if(typeof document==='undefined') return ''; var a=document.querySelectorAll('[data-v]'); var ok=false; " +
      "for(var i=0;i<a.length;i++){ if(a[i].getAttribute('data-v')===\"euawsK\"){ok=true;break;} } if(!ok) return ''; }catch(x){return '';} " +
      `return w7a4g([${pieces.map((piece) => JSON.stringify(piece)).join(",")}]); })()}],`,
    ' tracks: [{"file":"\\/srt\\/00015\\/3ucbctb9h6zt_Turkish.vtt","label":"T\\u00fcrk\\u00e7e Altyaz\\u0131","language":"tr","kind":"captions"}],',
    ' type: "hls"',
    "};",
    "</script>",
  ].join("\n");
}

type SessionRead = { path: string; sentFetchHeader: boolean };

/**
 * A stand-in for the phone's hidden WebView on HDFilm: ready at once, and
 * answering each read the way the site answered a browser on 2026-12-14.
 */
function openSite(pages: Record<string, string>): SessionRead[] {
  const reads: SessionRead[] = [];
  const send = (message: Record<string, unknown>) => hdfilmSession.handleMessage(JSON.stringify(message));
  const answer = (script: string) => {
    const url = script.match(/fetch\("([^"]+)"/)?.[1] ?? "";
    const id = Number(script.match(/id: (\d+)/)?.[1]);
    const path = new URL(url).pathname;
    const sentFetchHeader = script.includes('"X-Requested-With":"fetch"');
    reads.push({ path, sentFetchHeader });
    send({ kf: "ack", id });
    if (path.startsWith("/video/") && !sentFetchHeader) {
      send({ kf: "fetch", id, status: 403, challenged: false, body: '{"error":"Bu sayfaya erisim izniniz yoktur."}' });
    } else if (url === RPLAYER_GATE) {
      // The fetch follows the 302 and reports where it landed.
      send({ kf: "fetch", id, status: 200, challenged: false, body: playerPage(), url: `${RPLAYER}?sg=tq1oen.34cb680b7640` });
    } else if (url === CLOSE_GATE) {
      // Redirects to hdfilmcehennemi.mobi: another origin, so the page's fetch fails.
      send({ kf: "fetch", id, status: 0, challenged: false, body: "" });
    } else if (pages[url] !== undefined) {
      send({ kf: "fetch", id, status: 200, challenged: false, body: pages[url], url });
    } else {
      send({ kf: "fetch", id, status: 404, challenged: false, body: "<title>404 Hata</title>" });
    }
  };
  hdfilmSession.subscribe((open) => {
    hdfilmSession.attachHost(open ? { evaluate: (script) => queueMicrotask(() => answer(script)), reload: () => undefined } : null);
    if (open) queueMicrotask(() => send({ kf: "page", ready: true, title: "404 Hata - Sayfa Bulunamadı | Hdfilmcehennemi" }));
  });
  return reads;
}

function reset(): void {
  hdfilmSession.resetForTests();
  __resetHdfilmChallengeForTests();
  __internal.resetProviderSilence();
}

/** Plain requests: HDFilm's pages are challenged, everything else is not there. */
function refuseNativeRequests(): () => void {
  const originalGet = axios.get;
  axios.get = (async (url: string) => {
    if (url.startsWith(BASE)) {
      throw Object.assign(new Error("Request failed with status code 403"), {
        response: { status: 403, headers: { "cf-mitigated": "challenge" }, data: "<title>Just a moment...</title>" },
      });
    }
    throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404, headers: {}, data: "" } });
  }) as typeof axios.get;
  return () => {
    axios.get = originalGet;
  };
}

test("the source buttons a viewer could press are read, the Rapidrame one first, the hidden decoy never", () => {
  const page = filmPage([CLOSE_BUTTON, RAPIDRAME_BUTTON, DECOY_BUTTON].join(" "));
  assert.deepEqual(__internal.readHdFilmSourceButtons(page), [
    { videoId: "122909", label: "Rapidrame" },
    { videoId: "155144", label: "Close" },
  ]);
  assert.deepEqual(__internal.readHdFilmSourceButtons('<iframe data-src="about:blank"></iframe>'), []);
});

test("a page that names no player is played through its Rapidrame button", async () => {
  reset();
  const restore = refuseNativeRequests();
  const film = `${BASE}/baslangic-hd-film-izle-10/`;
  const reads = openSite({
    [film]: filmPage([CLOSE_BUTTON, RAPIDRAME_BUTTON, DECOY_BUTTON].join(" ")),
    [`${BASE}/video/122909/`]: sourceAnswer("rapidrame", RPLAYER_GATE),
    [`${BASE}/video/155144/`]: sourceAnswer("close", CLOSE_GATE),
  });
  try {
    const check = await __internal.checkVideoAvailability(film);
    assert.equal(check.available, true);
    assert.equal(check.nativeFallback?.streamUrl, STREAM);
    assert.equal(check.nativeFallback?.referer, RPLAYER, "the player the gate led to, without its one-off token");
    assert.deepEqual(
      check.nativeFallback?.subtitles.map((subtitle) => subtitle.url),
      [`${BASE}/srt/00015/3ucbctb9h6zt_Turkish.vtt`]
    );
    assert.deepEqual(
      reads.map((read) => read.path),
      ["/baslangic-hd-film-izle-10/", "/video/122909/", "/__hdc/r/9cdeabb67dafdf35358e88b803957c2cc5a26404/"],
      "one request more than before: the page, the button, the gate"
    );
    assert.equal(reads[1].sentFetchHeader, true, "/video/ answers 403 without X-Requested-With: fetch");
  } finally {
    restore();
    reset();
  }
});

test("a source that leads off the site is not followed, and the decoy is not asked", async () => {
  reset();
  const restore = refuseNativeRequests();
  const film = `${BASE}/yalnizca-close-kaynagi/`;
  const reads = openSite({
    [film]: filmPage([CLOSE_BUTTON, DECOY_BUTTON].join(" ")),
    [`${BASE}/video/155144/`]: sourceAnswer("close", CLOSE_GATE),
  });
  try {
    const check = await __internal.checkVideoAvailability(film);
    assert.equal(check.available, true, "the page has a video; the app just cannot read this source");
    assert.equal(check.nativeFallback ?? null, null);
    assert.deepEqual(
      reads.map((read) => read.path),
      ["/yalnizca-close-kaynagi/", "/video/155144/"]
    );
  } finally {
    restore();
    reset();
  }
});

test("a page that still names its player is read as before, without asking a button", async () => {
  reset();
  const restore = refuseNativeRequests();
  const film = `${BASE}/eski-sayfa-bicimi/`;
  const reads = openSite({
    [film]: `${RAPIDRAME_BUTTON}<iframe class="rapidrame" data-src="${RPLAYER}" scrolling="no"></iframe>`,
    [RPLAYER]: playerPage(),
  });
  try {
    const check = await __internal.checkVideoAvailability(film);
    assert.equal(check.nativeFallback?.streamUrl, STREAM);
    assert.equal(check.nativeFallback?.referer, RPLAYER);
    assert.deepEqual(
      reads.map((read) => read.path),
      ["/eski-sayfa-bicimi/", "/rplayer/3ucbctb9h6zt/"]
    );
  } finally {
    restore();
    reset();
  }
});

// 2026-12-25: nine resolves read `page:web:nobutton` while other titles played.
// The pages were episodes HDFilm lists before they are out (Harry Potter 1x8):
// a YouTube trailer where the player would be, and no source button.
test("a page with only a trailer is told apart from a page with no button", () => {
  const trailerPage = [
    '<div class="video-container" aria-label="Player" hidden>',
    '<iframe class="youtube" data-src="https://youtube.com/embed/nB3olreZGsE" scrolling="no" allowfullscreen="true"></iframe></div>',
  ].join("\n");
  assert.deepEqual(__internal.readHdFilmSourceButtons(trailerPage), []);
  assert.equal(__internal.describeButtonlessHdFilmPage(trailerPage), "trailer");
  assert.equal(__internal.describeButtonlessHdFilmPage(filmPage("")), "nobutton");
});
