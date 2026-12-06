import assert from "node:assert/strict";
import test, { mock } from "node:test";

import axios from "axios";

import {
  __resetHdfilmChallengeForTests,
  hdfilmSession,
  isHdfilmLegallyBlocked,
} from "../src/services/hdfilmSession";
import {
  __resetKultfilmlerSessionForTests,
  attachKultfilmlerHost,
  isKultfilmlerSessionOpening,
  subscribeKultfilmlerSession,
} from "../src/services/kultfilmlerSession";
import { __internal, forgetProviderBackoff, resolveWebPlayerUrl } from "../src/services/WebPlayerService";

// Read only at call time, so setting it after the imports is enough.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

// ---------------------------------------------------------------------------
// What the diagnostics of 2026-11-23 showed three days later (2026-11-26):
//  - HDFilm answers 451 "Yasal Nedenlerle Erisime Kapali" to most viewers'
//    networks, search included, natively and in the WebView. That page passed
//    for a ready session, and each resolve spent eight requests (on an old
//    WebView the whole 20s) hearing it again.
//  - Dizipal came back on dizipal2161 with its player-config endpoint answering
//    Cloudflare's 520 for every title, in a real browser too.
//  - Two viewers' network drops Dizibal: every "Not available" cost its 5s
//    timeouts twice.
// ---------------------------------------------------------------------------

const LEGAL_PAGE =
  '<html><head><title>451 - Yasal Nedenlerle Erisime Kapali</title><style>b{}</style></head><body><h1>451</h1><p>Bu icerik yasal nedenlerle erisime kapatilmistir.</p><a href="https://example.org/bilgi">Bilgi</a></body></html>';

function notFound(): Error {
  return Object.assign(new Error("Request failed with status code 404"), { response: { status: 404, headers: {}, data: "" } });
}

function reset(): void {
  hdfilmSession.resetForTests();
  __resetHdfilmChallengeForTests();
  __internal.resetProviderSilence();
}

/** Run a session's page probe against a stand-in page; returns what it posts to the app. */
function runPageProbe(probe: string, title: string): { ready: boolean; blocked: boolean } {
  let posted = "";
  const window = { ReactNativeWebView: { postMessage: (message: string) => (posted = message) } };
  const document = {
    title,
    body: { innerText: "" },
    visibilityState: "visible",
    getElementById: () => null,
    querySelector: () => null,
  };
  const navigator = { userAgent: "Mozilla/5.0 (Linux; Android 14; wv) Chrome/157.0.0.0 Mobile Safari/537.36" };
  // The probe is the app's own constant script; the page objects are stand-ins.
  new Function("window", "document", "navigator", probe)(window, document, navigator);
  return JSON.parse(posted);
}

test("HDFilm's 451 page is a block page, not a ready session", () => {
  reset();
  const legal = runPageProbe(hdfilmSession.pageProbe, "451 - Yasal Nedenlerle Erisime Kapali");
  assert.equal(legal.blocked, true);
  const site = runPageProbe(hdfilmSession.pageProbe, "404 Hata - Sayfa Bulunamadı | Hdfilmcehennemi | Film izle");
  assert.equal(site.blocked, false);
  assert.equal(site.ready, true);

  // The session gives up on it at once, and HDFilm is set aside.
  hdfilmSession.subscribe((open) => {
    hdfilmSession.attachHost(open ? { evaluate: () => undefined, reload: () => undefined } : null);
  });
  hdfilmSession.warm();
  assert.equal(hdfilmSession.isOpening(), true);
  hdfilmSession.handleMessage(
    JSON.stringify({ kf: "page", ready: true, blocked: true, title: "451 - Yasal Nedenlerle Erisime Kapali" })
  );
  assert.equal(hdfilmSession.isOpening(), false);
  assert.equal(hdfilmSession.isReady(), false);
  assert.equal(isHdfilmLegallyBlocked(), true);
  reset();
});

test("a 451 from HDFilm sets it aside: one request, then none until Retry", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  let hdfilmRequests = 0;
  axios.get = (async (url: string) => {
    if (url.includes("hdfilmcehennemi")) {
      hdfilmRequests += 1;
      throw Object.assign(new Error("Request failed with status code 451"), {
        response: { status: 451, headers: {}, data: LEGAL_PAGE },
      });
    }
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  try {
    const first = await resolveWebPlayerUrl({ mediaType: "movie", title: "Legal Block 4410", year: "2031" });
    assert.equal(first.source, "not_found");
    assert.equal(hdfilmRequests, 1, "the first 451 is the last request: no second spelling, no Turkish title");
    assert.equal(isHdfilmLegallyBlocked(), true);
    assert.match(String(first.trace?.tiers), /^hd:legal\/\d+ /);
    assert.ok(String(first.trace?.hdReads).includes("search:native:451"));

    const second = await resolveWebPlayerUrl({ mediaType: "movie", title: "Legal Block 4411", year: "2031" });
    assert.equal(second.source, "not_found");
    assert.equal(hdfilmRequests, 1, "not asked again while the block is remembered");
    assert.match(String(second.trace?.tiers), /^hd:legal\/\d+ /);

    // The viewer may have changed network.
    forgetProviderBackoff();
    assert.equal(isHdfilmLegallyBlocked(), false);
    await resolveWebPlayerUrl({ mediaType: "movie", title: "Legal Block 4412", year: "2031" });
    assert.equal(hdfilmRequests, 2);
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

test("Dizipal's player endpoint down behind its edge: one render, then the tier is skipped", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  const pageUrl = "https://dizipal2161.com/film/dune";
  let renders = 0;
  let configPosts = 0;
  axios.get = (async (url: string) => {
    if (url.includes("/film/dune")) {
      renders += 1;
      return { status: 200, headers: {}, data: '<div id="videoContainer" data-cfg="25fc482468dbf7b34f2a3758554c5ed0"></div>' };
    }
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async (url: string) => {
    if (url.endsWith("/_pb")) return { status: 200, headers: {}, data: { ok: true } };
    configPosts += 1;
    throw Object.assign(new Error("Request failed with status code 520"), { response: { status: 520, headers: {}, data: "" } });
  }) as typeof axios.post;
  try {
    assert.equal(await __internal.fetchDizipalStreamUrl(pageUrl), null);
    assert.equal(renders, 1, "a second render would only meet the same 520");
    assert.equal(configPosts, 1);
    assert.equal(__internal.isProviderSkipped("Dizipal player"), false, "one 520 is not yet an outage");

    assert.equal(await __internal.fetchDizipalStreamUrl(pageUrl), null);
    assert.equal(__internal.isProviderSkipped("Dizipal player"), true);

    // The whole tier stands down: no search, no render.
    const before = renders;
    const result = await resolveWebPlayerUrl({ mediaType: "movie", title: "Dune", year: "2021" });
    assert.equal(result.source, "not_found");
    assert.equal(renders, before);
    assert.equal(result.trace?.passes, 1, "an outage at the edge is not a reason to run the resolve twice");
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

test("a host silent through a second opening stops costing a second pass", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  let dizibalRequests = 0;
  axios.get = (async (url: string) => {
    if (url.includes("dizibal")) {
      dizibalRequests += 1;
      throw Object.assign(new Error("timeout of 5000ms exceeded"), { code: "ECONNABORTED" });
    }
    if (url.includes("/search/")) return { status: 200, headers: {}, data: { results: [] }, config: { url } };
    if (url.endsWith("/ajax-search")) return { status: 200, headers: {}, data: { success: true, results: [] } };
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  const resolve = (n: number) => resolveWebPlayerUrl({ mediaType: "movie", title: `Unreachable Host ${n}`, year: "2031" });
  try {
    // Until the outage is settled, each miss asks the silent host again.
    let resolves = 0;
    while (!__internal.isSettledOutage("Dizibal") && resolves < 6) await resolve(7000 + resolves++);
    assert.equal(__internal.isSettledOutage("Dizibal"), true, "silent through two openings");
    assert.ok(dizibalRequests >= 4, `asked through both openings (${dizibalRequests})`);

    // Settled: skipped at once, and the skip no longer triggers a second pass.
    const asked = dizibalRequests;
    const result = await resolve(7100);
    assert.equal(result.source, "not_found");
    assert.equal(dizibalRequests, asked, "not asked inside its cooldown");
    assert.equal(result.trace?.passes, 1);

    // Retry asks everything again.
    forgetProviderBackoff();
    await resolve(7101);
    assert.ok(dizibalRequests > asked);
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

// 2026-11-29: on dizipal2162 the player refuses instead of failing. The beacon
// answers 403 {"ok":false} and the config POST 403 {"success":false}, for every
// title and for the site's own page in a real browser. Every play still ran the
// whole chain to hear it, and a stream Dizibal already had waited for it.
const DIZIPAL_PAGE = '<div id="videoContainer" data-cfg="25fc482468dbf7b34f2a3758554c5ed0"></div>';

test("Dizipal's player refusing its own beacon: two renders, then the tier is skipped", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  const pageUrl = "https://dizipal2162.com/film/dune";
  let renders = 0;
  let searches = 0;
  axios.get = (async (url: string) => {
    if (url.includes("/film/dune")) {
      renders += 1;
      return { status: 200, headers: {}, data: DIZIPAL_PAGE };
    }
    if (url.endsWith("/ajax-search")) searches += 1;
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async (url: string) =>
    url.endsWith("/_pb")
      ? { status: 403, headers: {}, data: { ok: false } }
      : { status: 403, headers: {}, data: { success: false } }) as typeof axios.post;
  try {
    assert.equal(await __internal.fetchDizipalStreamUrl(pageUrl), null);
    assert.equal(renders, 2, "the second render names its session outright before the player is given up on");
    assert.equal(__internal.isProviderSkipped("Dizipal player"), true);
    assert.equal(__internal.isSettledOutage("Dizipal player"), true);

    // The whole tier stands down: no search, no render, no second pass.
    const result = await resolveWebPlayerUrl({ mediaType: "movie", title: "Dune", year: "2021" });
    assert.equal(result.source, "not_found");
    assert.equal(renders, 2);
    assert.equal(searches, 0);
    assert.equal(result.trace?.passes, 1);

    // Retry asks again.
    forgetProviderBackoff();
    assert.equal(__internal.isProviderSkipped("Dizipal player"), false);
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

test("a config Dizipal rejects after accepting the beacon is that title's answer, not an outage", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  axios.get = (async (url: string) => {
    if (url.includes("/film/dune")) return { status: 200, headers: {}, data: DIZIPAL_PAGE };
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async (url: string) =>
    url.endsWith("/_pb")
      ? { status: 200, headers: {}, data: { ok: true } }
      : { status: 403, headers: {}, data: { success: false, message: "Invalid token" } }) as typeof axios.post;
  try {
    assert.equal(await __internal.fetchDizipalStreamUrl("https://dizipal2162.com/film/dune"), null);
    assert.equal(await __internal.fetchDizipalStreamUrl("https://dizipal2162.com/film/dune"), null);
    assert.equal(__internal.isProviderSkipped("Dizipal player"), false);
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

// 2026-11-27/28: fourteen "Not available" answers took the full 20s with every
// other tier finished in a second or two and Dizipal's still running.
test("a Dizipal lookup that never finishes stops holding the answer after its own limit", async () => {
  reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalGet = axios.get;
  const originalPost = axios.post;
  axios.get = ((url: string) => {
    if (url.includes("dizipal")) return new Promise(() => undefined);
    return Promise.reject(notFound());
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  const flush = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  try {
    let answer: Awaited<ReturnType<typeof resolveWebPlayerUrl>> | null = null;
    void resolveWebPlayerUrl({ mediaType: "movie", title: "Hanging Lookup 5150", year: "2031" }).then(
      (result) => (answer = result)
    );
    await flush();
    mock.timers.tick(11_999);
    await flush();
    assert.equal(answer, null, "still inside Dizipal's 12s");
    mock.timers.tick(1);
    await flush();
    assert.notEqual(answer, null, "answered at 12s, not at the 20s ceiling");
    assert.equal(answer!.source, "not_found");
    assert.match(String(answer!.trace?.tiers), / dp:miss\/\d+ /);
  } finally {
    mock.timers.reset();
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

// 2026-12-06: of 92 second passes since 11-23 one ended in a play (6.5s after a
// short first pass); the rest were misses averaging 12.5s, up to the 20s
// ceiling. They came after first passes spent waiting on a host that did not
// answer, or on Kült Filmler's challenge.
const flushTurns = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
};

function timedOut(): Error {
  return Object.assign(new Error("timeout of 5000ms exceeded"), { code: "ECONNABORTED" });
}

test("a first pass that ran long is answered as it stands, not run again", async () => {
  reset();
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const originalGet = axios.get;
  const originalPost = axios.post;
  axios.get = ((url: string) => {
    if (url.includes("dizipal")) return new Promise(() => undefined);
    // A request that got no answer: the reason a second pass exists.
    if (url.includes("dizibal")) return Promise.reject(timedOut());
    return Promise.reject(notFound());
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  try {
    let answer: Awaited<ReturnType<typeof resolveWebPlayerUrl>> | null = null;
    void resolveWebPlayerUrl({ mediaType: "movie", title: "Long First Pass 6120", year: "2031" }).then(
      (result) => (answer = result)
    );
    await flushTurns();
    mock.timers.tick(12_000);
    await flushTurns();
    assert.notEqual(answer, null, "answered when the first pass ended at 12s; a second pass held it to 20s");
    assert.equal(answer!.source, "not_found");
    assert.equal(answer!.trace?.passes, 1);
  } finally {
    mock.timers.reset();
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

test("a short first pass in which a request got no answer is still run again", async () => {
  reset();
  const originalGet = axios.get;
  const originalPost = axios.post;
  let dizibalRequests = 0;
  axios.get = (async (url: string) => {
    if (url.includes("dizibal")) {
      dizibalRequests += 1;
      if (dizibalRequests === 1) throw timedOut();
    }
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  try {
    const result = await resolveWebPlayerUrl({ mediaType: "movie", title: "Short First Pass 6121", year: "2031" });
    assert.equal(result.source, "not_found");
    assert.equal(result.trace?.passes, 2, "the viewer's second tap is taken for them");
    assert.ok(dizibalRequests >= 2);
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    reset();
  }
});

test("Kült Filmler still in its challenge holds the answer 10s, and asks for no second pass", async () => {
  reset();
  __resetKultfilmlerSessionForTests();
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const originalGet = axios.get;
  const originalPost = axios.post;
  axios.get = (async () => {
    throw notFound();
  }) as typeof axios.get;
  axios.post = (async () => {
    throw notFound();
  }) as typeof axios.post;
  // A mounted WebView whose page never gets past the challenge.
  subscribeKultfilmlerSession((open) => {
    attachKultfilmlerHost(open ? { evaluate: () => undefined, reload: () => undefined } : null);
  });
  try {
    let answer: Awaited<ReturnType<typeof resolveWebPlayerUrl>> | null = null;
    void resolveWebPlayerUrl({ mediaType: "movie", title: "Slow Challenge 6122", year: "2031" }).then(
      (result) => (answer = result)
    );
    await flushTurns();
    assert.equal(isKultfilmlerSessionOpening(), true);
    mock.timers.tick(9_999);
    await flushTurns();
    assert.equal(answer, null, "every other tier has answered; Kült Filmler gets its 10s");
    mock.timers.tick(1);
    await flushTurns();
    assert.notEqual(answer, null, "it used to be 14s, then a second pass to the 20s ceiling");
    assert.equal(answer!.source, "not_found");
    assert.equal(answer!.trace?.passes, 1);
    assert.match(String(answer!.trace?.tiers), / kf:miss\/\d+$/);
    assert.equal(isKultfilmlerSessionOpening(), true, "the session is left to finish for the next ask");
  } finally {
    mock.timers.reset();
    axios.get = originalGet;
    axios.post = originalPost;
    __resetKultfilmlerSessionForTests();
    reset();
  }
});
