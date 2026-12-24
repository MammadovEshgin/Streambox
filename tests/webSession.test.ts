import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { createWebSession } from "../src/services/webSession";

// Read only at call time, so setting it after the imports is enough.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

// ---------------------------------------------------------------------------
// The hidden-WebView session, on its own. HDFilm served two or three viewers a
// day for a week while every phone reported its session "ready" (2026-11-19 on),
// and a read that went unanswered inside a ready session held the whole 20s
// resolve. These are the session's guards against a page that does not answer.
// ---------------------------------------------------------------------------

type FakeHost = { scripts: string[]; reloads: number };

function openSession(extra: { maxFailureCooldownMs?: number; onSiteMoved?: (url: string) => string | null } = {}) {
  const session = createWebSession({
    ...extra,
    eventName: "test_web",
    initialOrigin: "https://site.example",
    sessionUrl: (origin) => `${origin}/hold`,
    readyExpression: "!challenge",
    challengeTimeoutMs: 12_000,
    requestTimeoutMs: 8_000,
    idleCloseMs: 180_000,
    failureCooldownMs: 180_000,
  });
  const host: FakeHost = { scripts: [], reloads: 0 };
  const generations: number[] = [];
  session.subscribe((open, generation) => {
    generations.push(generation);
    session.attachHost(
      open ? { evaluate: (script) => host.scripts.push(script), reload: () => (host.reloads += 1) } : null
    );
  });
  const send = (message: Record<string, unknown>) => session.handleMessage(JSON.stringify(message));
  const idOf = (script: string) => Number(script.match(/id: (\d+)/)?.[1]);
  return { session, host, generations, send, idOf, pageReady: () => send({ kf: "page", ready: true }) };
}

const URL_A = "https://site.example/a";

test("a read sent in a ready session gets a request's time, not the challenge's as well", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, host, send, idOf, pageReady } = openSession();
  try {
    const pending = session.fetchText(URL_A);
    pageReady();
    send({ kf: "ack", id: idOf(host.scripts[0]) });
    let settled: unknown = null;
    void pending.then((result) => (settled = result));

    mock.timers.tick(8_999);
    await Promise.resolve();
    assert.equal(settled, null, "still inside the 8s request budget (plus a second for the page's own abort)");
    mock.timers.tick(1);
    assert.deepEqual(await pending, { ok: false, reason: "timeout" }, "it used to wait 20s: the challenge budget too");
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("the page aborts a read that hangs, and says so", () => {
  const { session, host, pageReady } = openSession();
  try {
    void session.fetchText(URL_A);
    pageReady();
    const script = host.scripts[0];
    assert.ok(script.includes('post({ kf: "ack", id: 1 });'), "the page confirms the script started");
    assert.ok(script.includes("controller.abort(); }, 8000)"), "the fetch is aborted at the request budget");
    assert.ok(script.includes('fetch("https://site.example/a", { credentials: "same-origin", headers: {},'));
  } finally {
    session.resetForTests();
  }
});

test("a WebView that never starts the request is replaced once, and the request sent again", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, host, generations, send, idOf, pageReady } = openSession();
  try {
    const pending = session.fetchText(URL_A);
    pageReady();
    assert.equal(host.scripts.length, 1);
    assert.equal(generations.at(-1), 0);

    // No ack: the script never ran (the WebView's process was killed, say).
    mock.timers.tick(2_500);
    assert.equal(generations.at(-1), 1, "the bridge is told to mount a fresh WebView");
    assert.equal(session.isOpening(), true);

    pageReady();
    assert.equal(host.scripts.length, 2, "the same request goes out on the new page");
    assert.equal(idOf(host.scripts[1]), idOf(host.scripts[0]));
    send({ kf: "ack", id: idOf(host.scripts[1]) });
    send({ kf: "fetch", id: idOf(host.scripts[1]), status: 200, challenged: false, body: "<html>a</html>" });
    assert.deepEqual(await pending, { ok: true, body: "<html>a</html>" });
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a second silence after the replacement fails the request instead of looping", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, generations, pageReady } = openSession();
  try {
    const pending = session.fetchText(URL_A);
    pageReady();
    mock.timers.tick(2_500);
    pageReady();
    mock.timers.tick(2_500);
    assert.deepEqual(await pending, { ok: false, reason: "timeout" });
    assert.equal(generations.at(-1), 1, "replaced once, not again");
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a request the page acknowledged is left to finish", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, host, generations, send, idOf, pageReady } = openSession();
  try {
    void session.fetchText(URL_A);
    pageReady();
    send({ kf: "ack", id: idOf(host.scripts[0]) });
    mock.timers.tick(5_000);
    assert.equal(generations.at(-1), 0, "a slow site is not a dead WebView");
    assert.equal(session.isReady(), true);
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a killed renderer is replaced when something is waiting on it, and let go when nothing is", async () => {
  const { session, host, generations, send, idOf, pageReady } = openSession();
  try {
    const pending = session.fetchText(URL_A);
    pageReady();
    send({ kf: "ack", id: idOf(host.scripts[0]) });
    session.handleProcessGone();
    assert.equal(generations.at(-1), 1);
    pageReady();
    assert.equal(host.scripts.length, 2);
    send({ kf: "fetch", id: idOf(host.scripts[1]), status: 200, challenged: false, body: "ok" });
    assert.deepEqual(await pending, { ok: true, body: "ok" });

    session.handleProcessGone();
    assert.equal(session.isReady(), false, "idle: closed, and the next request opens a new one");
    assert.equal(session.isOpening(), false);
  } finally {
    session.resetForTests();
  }
});

test("the start of an error page comes back with its status", async () => {
  const { session, host, send, idOf, pageReady } = openSession();
  try {
    const pending = session.fetchText(URL_A);
    pageReady();
    send({ kf: "fetch", id: idOf(host.scripts[0]), status: 403, challenged: false, body: "x".repeat(5_000) });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, "http");
    assert.equal(!result.ok && result.status, 403);
    assert.equal(!result.ok && result.body?.length, 2_000, "enough to recognise a block page, not the whole page");
  } finally {
    session.resetForTests();
  }
});

test("a read can carry its own request headers", () => {
  const { session, host, pageReady } = openSession();
  try {
    void session.fetchText(URL_A, { headers: { "X-Requested-With": "fetch", Accept: "application/json" } });
    pageReady();
    assert.ok(host.scripts[0].includes('headers: {"X-Requested-With":"fetch","Accept":"application/json"},'));
  } finally {
    session.resetForTests();
  }
});

// 2026-11-27/28: two viewers' Kült Filmler sessions timed out 42 times in two
// days without one success, each a 20s run of a second WebView three minutes
// after the last.
test("challenges failed in a row rest the session longer each time, when it is told to", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, host, send, idOf, pageReady } = openSession({ maxFailureCooldownMs: 600_000 });
  const unavailable = { ok: false, reason: "unavailable" };
  const failChallenge = async () => {
    const read = session.fetchText(URL_A);
    assert.equal(session.isOpening(), true);
    mock.timers.tick(12_000);
    assert.deepEqual(await read, unavailable);
  };
  try {
    await failChallenge();
    mock.timers.tick(179_000);
    assert.deepEqual(await session.fetchText(URL_A), unavailable, "resting for the 3 minutes");
    mock.timers.tick(1_000);

    await failChallenge();
    mock.timers.tick(180_000);
    assert.deepEqual(await session.fetchText(URL_A), unavailable, "the second failure in a row rests 6 minutes");
    mock.timers.tick(180_000);

    await failChallenge();
    mock.timers.tick(599_000);
    assert.deepEqual(await session.fetchText(URL_A), unavailable, "the third would be 12, held to the 10-minute cap");
    mock.timers.tick(1_000);

    // A challenge passed starts the count over.
    const read = session.fetchText(URL_A);
    pageReady();
    const id = idOf(host.scripts.at(-1)!);
    send({ kf: "ack", id });
    send({ kf: "fetch", id, status: 200, challenged: false, body: "ok" });
    assert.deepEqual(await read, { ok: true, body: "ok" });
    session.handleProcessGone();
    await failChallenge();
    mock.timers.tick(180_000);
    void session.fetchText(URL_A);
    assert.equal(session.isOpening(), true, "back to the 3 minutes");
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a session not told to grow its rest keeps the same one", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session } = openSession();
  try {
    for (let round = 0; round < 3; round++) {
      const read = session.fetchText(URL_A);
      assert.equal(session.isOpening(), true, `asked again after 3 minutes (round ${round})`);
      mock.timers.tick(12_000);
      assert.deepEqual(await read, { ok: false, reason: "unavailable" });
      mock.timers.tick(180_000);
    }
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a page that would not load does not count as a failed challenge", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session } = openSession({ maxFailureCooldownMs: 600_000 });
  try {
    for (let round = 0; round < 3; round++) {
      const read = session.fetchText(URL_A);
      assert.equal(session.isOpening(), true, `asked again after 3 minutes (round ${round})`);
      session.handleLoadError("net::ERR_NAME_NOT_RESOLVED");
      assert.deepEqual(await read, { ok: false, reason: "unavailable" });
      mock.timers.tick(180_000);
    }
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

// 2026-12-14: HDFilm's player sits behind a redirect (/__hdc/… → /rplayer/{id}/),
// and the page it lands on is the one the stream belongs to.
test("a read says where its answer came from after a redirect, on the session's own origin only", async () => {
  const { session, host, send, idOf, pageReady } = openSession();
  try {
    const followed = session.fetchText("https://site.example/gate/abc/");
    pageReady();
    let id = idOf(host.scripts.at(-1)!);
    assert.ok(host.scripts.at(-1)!.includes("url: String(response.url"), "the page reports the fetch's final URL");
    send({ kf: "ack", id });
    send({ kf: "fetch", id, status: 200, challenged: false, body: "player", url: "https://site.example/player/7/?t=1" });
    assert.deepEqual(await followed, { ok: true, body: "player", url: "https://site.example/player/7/?t=1" });

    const elsewhere = session.fetchText(URL_A);
    id = idOf(host.scripts.at(-1)!);
    send({ kf: "ack", id });
    send({ kf: "fetch", id, status: 200, challenged: false, body: "a", url: "https://other.example/a" });
    assert.deepEqual(await elsewhere, { ok: true, body: "a" }, "an address on another origin is not passed on");

    const silent = session.fetchText(URL_A);
    id = idOf(host.scripts.at(-1)!);
    send({ kf: "ack", id });
    send({ kf: "fetch", id, status: 200, challenged: false, body: "a" });
    assert.deepEqual(await silent, { ok: true, body: "a" });
  } finally {
    session.resetForTests();
  }
});

// 2026-12-18: HDFilm's address began redirecting to a new one. The WebView may
// not follow a redirect off the session's origin, so it sat on a blank page,
// and a blank page has a body and no challenge: every phone reported "ready".
test("a blank page is not a ready session", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { session, send } = openSession();
  try {
    const read = session.fetchText(URL_A);
    send({ kf: "page", ready: true, href: "about:blank", title: "" });
    assert.equal(session.isOpening(), true, "still waiting for the site's own page");
    assert.equal(session.isReady(), false);
    send({ kf: "page", ready: true, href: "https://site.example/hold", title: "Site" });
    assert.equal(session.isReady(), true);
    void read;
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a session page redirected to the site's new address moves the session there", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const asked: string[] = [];
  const { session, generations, pageReady } = openSession({
    onSiteMoved: (url) => {
      asked.push(url);
      return new URL(url).hostname === "site.example.org" ? new URL(url).origin : null;
    },
  });
  try {
    const read = session.fetchText(URL_A);
    assert.equal(session.isOpening(), true);

    // Somewhere else entirely: refused, and the session stays where it is.
    assert.equal(session.isNavigationAllowed("https://ads.example.net/landing"), false);
    mock.timers.tick(0);
    assert.equal(session.getOrigin(), "https://site.example");

    // The site's new address: still not loaded in this WebView, but followed.
    assert.equal(session.isNavigationAllowed("https://site.example.org/hold"), false);
    assert.deepEqual(asked, ["https://ads.example.net/landing", "https://site.example.org/hold"]);
    mock.timers.tick(0);
    assert.equal(session.getOrigin(), "https://site.example.org");
    assert.equal(session.sessionUrl(), "https://site.example.org/hold");
    assert.equal(session.isOpening(), true, "reopened at once on the new address");
    assert.equal(generations.at(-1), 1, "in a fresh WebView");
    assert.deepEqual(await read, { ok: false, reason: "timeout" }, "what asked the old address is worth asking again");

    pageReady();
    assert.equal(session.isReady(), true);
    assert.equal(session.isNavigationAllowed("https://site.example.org/next"), true);
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});

test("a WebView that followed the redirect by itself is moved the same way, and a loop stops", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let hop = 0;
  const { session, send } = openSession({ onSiteMoved: (url) => new URL(url).origin });
  try {
    session.warm();
    for (const next of ["https://b.example", "https://c.example", "https://d.example"]) {
      send({ kf: "page", ready: true, href: `${next}/hold`, title: "Site" });
      mock.timers.tick(0);
      hop += 1;
      assert.equal(session.isReady(), false, "a page on another origin is never the ready session");
    }
    assert.equal(hop, 3);
    assert.equal(session.getOrigin(), "https://c.example", "two moves, then it stops following");
  } finally {
    mock.timers.reset();
    session.resetForTests();
  }
});
