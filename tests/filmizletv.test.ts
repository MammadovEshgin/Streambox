import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import axios from "axios";

import { __internal, isNativeResult, type WebPlayerRequest } from "../src/services/WebPlayerService";
import { evpBytesToKey, md5 } from "../src/services/opensslAes";

// WebPlayerService.debugLog reads the Metro-injected __DEV__ global.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

const { rankFilmizletvResults, extractFilmizletvCsrf, extractFilmizletvParts, decryptBePlayerConfig, readBePlayerStream } =
  __internal;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── opensslAes: MD5 + EVP_BytesToKey ───────────────────────────────

test("md5 matches the RFC 1321 test vectors", () => {
  const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  assert.equal(hex(md5(enc(""))), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(hex(md5(enc("abc"))), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(
    hex(md5(enc("The quick brown fox jumps over the lazy dog"))),
    "9e107d9d372bb6826bd81d3542a419d6"
  );
  // A message that crosses the 64-byte block boundary (56-byte padding edge).
  assert.equal(
    hex(md5(enc("12345678901234567890123456789012345678901234567890123456789012345678901234567890"))),
    "57edf4a22be3c955ac49da2e2107b67a"
  );
});

test("evpBytesToKey derives the OpenSSL key+iv (passphrase + salt, MD5)", () => {
  // openssl enc -aes-256-cbc -P -pass pass:password -S 0011223344556677 -md md5
  const pass = Uint8Array.from("password", (c) => c.charCodeAt(0));
  const salt = Uint8Array.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77]);
  const { key, iv } = evpBytesToKey(pass, salt, 32, 16);
  assert.equal(hex(key), "e75f4d3d32b0165fea20eff507fce9f4bb572c0fa4b3cc5247515c8b69bfd055");
  assert.equal(hex(iv), "46f183aa55a882b5cd25980fbd714baf");
});

// ─── The "bePlayer" embed decryption (captured from vidmixi) ─────────

const embedFixture = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "tests", "fixtures", "filmizletv-embed.json"), "utf8")
) as {
  passphrase: string;
  payload: string;
  expectedVideoLocationPrefix: string;
  expectedSubtitleLangs: string[];
};

test("decryptBePlayerConfig decrypts a captured embed to its player setparams", () => {
  const html = `<script>jwplayer.key="x";</script><script>$(document).ready(function(){bePlayer('${embedFixture.passphrase}', '${embedFixture.payload}');});</script>`;
  const config = decryptBePlayerConfig(html);
  assert.ok(config, "the config must decrypt");
  assert.equal(typeof config!.video_location, "string");
  assert.ok(
    String(config!.video_location).startsWith(embedFixture.expectedVideoLocationPrefix),
    `video_location should start with ${embedFixture.expectedVideoLocationPrefix}`
  );

  const stream = readBePlayerStream(config!, "https://vidmixi.com/embed/abc123");
  assert.ok(stream, "a stream must be read");
  assert.ok(stream!.streamUrl.startsWith("https://vidmixi.com/list/"));
  assert.equal(stream!.referer, "https://vidmixi.com/");
  assert.deepEqual(
    stream!.subtitles.map((s) => s.lang),
    embedFixture.expectedSubtitleLangs
  );
  // A relative subtitle path is resolved against the embed origin.
  for (const sub of stream!.subtitles) assert.ok(sub.url.startsWith("https://vidmixi.com/"));
});

test("decryptBePlayerConfig returns null when no bePlayer call is present", () => {
  assert.equal(decryptBePlayerConfig("<html><body>no player here</body></html>"), null);
  assert.equal(decryptBePlayerConfig("bePlayer('key','not json')"), null);
});

test("readBePlayerStream keeps an already-absolute stream URL and drops a blank one", () => {
  assert.equal(
    readBePlayerStream({ video_location: "https://cdn.example/x.m3u8" }, "https://vidmixi.com/embed/a")?.streamUrl,
    "https://cdn.example/x.m3u8"
  );
  assert.equal(readBePlayerStream({ video_location: "" }, "https://vidmixi.com/embed/a"), null);
  assert.equal(readBePlayerStream({}, "https://vidmixi.com/embed/a"), null);
});

// ─── Search result parsing + ranking ────────────────────────────────

// Cards in FilmizleTV's /arama grid: <a class="tv-afis" href="/film|dizi/{slug}">
// with the Turkish title (span.ad), the English name (span.orj) and the year in
// the poster alt. Structure captured live 2027-01-02.
const card = (kind: "film" | "dizi", slug: string, ad: string, orj: string, year: string) =>
  `<a href="https://filmizletv.to/${kind}/${slug}" class="tv-afis" title="${ad} izle">` +
  `<img src="x.webp" alt="${ad} (${year}) izle" width="190" height="285">` +
  `<span class="kalite">HD</span><span class="dil">Altyazılı</span>` +
  `<span class="bilgi"><span class="ad">${ad}</span><span class="orj">${orj}</span></span></a>`;

const SEARCH_HTML =
  `<div class="tv-izgara">` +
  card("film", "the-batman", "The Batman", "", "2022") +
  card("film", "batman-basliyor-izle", "Batman Başlıyor", "Batman Begins", "2005") +
  card("dizi", "batman-pelerinli-savasci", "Batman Pelerinli Savaşçı", "Batman: Caped Crusader", "2024") +
  `</div>`;

const req = (over: Partial<WebPlayerRequest>): WebPlayerRequest => ({
  mediaType: "movie",
  title: "The Batman",
  ...over,
});

test("rankFilmizletvResults picks the right film and ignores series for a movie", () => {
  const ranked = rankFilmizletvResults(SEARCH_HTML, req({ title: "The Batman", year: "2022" }));
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].url, "https://filmizletv.to/film/the-batman");
  assert.ok(ranked.every((c) => c.kind === "film"), "a movie request must not return dizi cards");
});

test("rankFilmizletvResults matches on the original (English) name via span.orj", () => {
  const ranked = rankFilmizletvResults(SEARCH_HTML, req({ title: "Batman Begins", year: "2005" }));
  assert.equal(ranked[0].url, "https://filmizletv.to/film/batman-basliyor-izle");
});

test("rankFilmizletvResults returns only dizi cards for a tv request", () => {
  const ranked = rankFilmizletvResults(
    SEARCH_HTML,
    req({ mediaType: "tv", title: "Batman: Caped Crusader", year: "2024" })
  );
  assert.ok(ranked.length >= 1);
  assert.ok(ranked.every((c) => c.kind === "dizi"));
  assert.equal(ranked[0].url, "https://filmizletv.to/dizi/batman-pelerinli-savasci");
});

test("rankFilmizletvResults drops a same-named film from an incompatible year", () => {
  const ranked = rankFilmizletvResults(SEARCH_HTML, req({ title: "The Batman", year: "2015" }));
  assert.ok(
    !ranked.some((c) => c.url.endsWith("/film/the-batman")),
    "a 2022 listing must not satisfy a 2015 request"
  );
});

// ─── Watch-page token extraction ────────────────────────────────────

test("extractFilmizletvCsrf reads the meta token", () => {
  assert.equal(
    extractFilmizletvCsrf('<meta name="csrf-token" content="NMR9uw8z41EmzCaslmhaVeb1">'),
    "NMR9uw8z41EmzCaslmhaVeb1"
  );
  assert.equal(extractFilmizletvCsrf("<meta name=viewport>"), null);
});

test("extractFilmizletvParts parses the bx(JSON.parse(...)) source list", () => {
  // The page writes the JSON's double quotes as the literal escape \u0022.
  const page =
    `<div x-data="bx(JSON.parse('[{\\u0022i\\u0022:7620,\\u0022s\\u0022:\\u0022249843.abc\\u0022},` +
    `{\\u0022i\\u0022:7621,\\u0022s\\u0022:\\u0022249844.def\\u0022}]'))">`;
  const parts = extractFilmizletvParts(page);
  assert.deepEqual(parts, [
    { i: 7620, s: "249843.abc" },
    { i: 7621, s: "249844.def" },
  ]);
});

test("extractFilmizletvParts returns [] for a trailer-only page with no bx(...)", () => {
  assert.deepEqual(extractFilmizletvParts("<div class='tv-player'><iframe src='youtube'></iframe></div>"), []);
});

// ─── The whole tier, against a fake site ────────────────────────────

const PARTS_PAGE =
  '<meta name="csrf-token" content="TOKEN">' +
  `<div x-data="bx(JSON.parse('[{\\u0022i\\u0022:1,\\u0022s\\u0022:\\u0022sig\\u0022}]'))">`;

/** Searches match the listing literally, the way the live site's do. */
async function resolveAgainstFakeSite(request: WebPlayerRequest, searchStatus = 200, master = "#EXTM3U") {
  __internal.resetProviderSilence();
  const original = { get: axios.get, post: axios.post };
  const listings: Array<[string, string, string]> = [
    ["harry-potter-7-izle", "Harry Potter and the Deathly Hallows - Part 1", "2010"],
    ["harry-potter-8-full-izle", "Harry Potter and the Deathly Hallows - Part 2", "2011"],
  ];
  const searches: string[] = [];
  const pages: string[] = [];
  axios.get = (async (url: string, config?: { params?: { q: string } }) => {
    const reply = (data: string) => ({ status: 200, data, headers: {}, config: { url } });
    if (url.endsWith("/arama")) {
      const q = config!.params!.q;
      searches.push(q);
      if (searchStatus !== 200) throw Object.assign(new Error("refused"), { response: { status: searchStatus, headers: {} } });
      const hits = listings.filter(([, name]) => name.toLowerCase().includes(q.toLowerCase()));
      return reply(hits.map(([slug, name, year]) => card("film", slug, "Türkçe Ad", name, year)).join(""));
    }
    if (url.includes("/embed/")) {
      return reply(`bePlayer('${embedFixture.passphrase}', '${embedFixture.payload}')`);
    }
    if (!url.startsWith("https://filmizletv.to/")) return reply(master);
    pages.push(url);
    return reply(PARTS_PAGE);
  }) as typeof axios.get;
  axios.post = (async () => ({ status: 200, data: { u: "https://vidmixi.com/embed/abc" } })) as unknown as typeof axios.post;
  try {
    const result = await __internal.resolveFilmizletvStream(request, Promise.resolve(null));
    return { result, searches, pages };
  } finally {
    Object.assign(axios, original);
    __internal.resetProviderSilence();
  }
}

test("a FilmizleTV stream is one the player plays natively", async () => {
  // It shipped as source "filmizletv", which PlayerScreen does not know: every
  // hit beat the lower tiers and then never played (2027-01-02).
  const { result } = await resolveAgainstFakeSite(req({ title: "Harry Potter and the Deathly Hallows - Part 2", year: "2011" }));
  assert.ok(result);
  assert.equal(isNativeResult(result), true);
  assert.equal(result.source, "direct");
  assert.equal(result.provider, "filmizletv");
});

test("a listing punctuated differently is still found, and the right part picked", async () => {
  const { pages } = await resolveAgainstFakeSite(
    req({ title: "Harry Potter and the Deathly Hallows: Part 1", year: "2010" })
  );
  assert.deepEqual(pages, ["https://filmizletv.to/film/harry-potter-7-izle"]);
});

test("a rate-limited search ends the sweep", async () => {
  const { result, searches } = await resolveAgainstFakeSite(
    req({ title: "Harry Potter and the Deathly Hallows: Part 1", year: "2010" }),
    429
  );
  assert.equal(result, null);
  assert.equal(searches.length, 1);
});

// Dune: Part Two and Inception, 2027-01-02: the phone refused the playlist with
// "NumberFormatException: For input string: \"2542739000\"".
const OVERSIZED_MASTER = [
  "#EXTM3U",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="tur",NAME="Türkçe",URI="/m3u/tur"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2542739000,RESOLUTION=1920x804,AUDIO="audio"',
  "https://vidmixi.com/m3u/video",
].join("\n");

test("a master whose bandwidth overflows the player's int is repaired", async () => {
  const { result } = await resolveAgainstFakeSite(
    req({ title: "Harry Potter and the Deathly Hallows - Part 2", year: "2011" }),
    200,
    OVERSIZED_MASTER
  );
  const [prefix, payload, ...rest] = result!.streamUrl!.split(",");
  assert.equal(prefix, "data:application/x-mpegURL;base64");
  assert.equal(rest.length, 0);
  assert.equal(isNativeResult(result!), true);
  const played = Buffer.from(payload, "base64").toString("utf8");
  assert.match(played, /BANDWIDTH=2542739,RESOLUTION=1920x804/);
  assert.match(played, /NAME="Türkçe",URI="https:\/\/[^/"]+\/m3u\/tur"/);
  assert.match(played, /\nhttps:\/\/vidmixi\.com\/m3u\/video$/);
});

test("a master the player can already read is left at its own address", () => {
  const fine = OVERSIZED_MASTER.replace("2542739000", "4096000");
  assert.equal(__internal.repairHlsMasterBandwidth(fine, "https://vidmixi.com/m3u/x"), null);
});
