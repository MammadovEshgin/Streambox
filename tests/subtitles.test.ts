import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeSubtitleText,
  extractTimestampFromEndPart,
  normalizeSubtitleUrl,
  parseSubRip,
  parseSubtitleDocument,
  parseVttTimestamp,
  parseWebVtt,
  subtitleTextAt
} from "../src/utils/subtitles";

test("parseVttTimestamp accepts HH:MM:SS.mmm and MM:SS.mmm", () => {
  assert.equal(parseVttTimestamp("01:02:03.500"), 3723.5);
  assert.equal(parseVttTimestamp("02:30.250"), 150.25);
});

test("parseVttTimestamp accepts SRT comma separators", () => {
  assert.equal(parseVttTimestamp("00:00:10,000"), 10);
});

test("parseVttTimestamp rejects malformed input", () => {
  assert.equal(parseVttTimestamp("not-a-time"), null);
  assert.equal(parseVttTimestamp("01:two:03"), null);
});

test("extractTimestampFromEndPart trims cue settings after the timestamp", () => {
  // Real-world VTT bug: end raw includes leading space and cue settings.
  assert.equal(extractTimestampFromEndPart(" 00:13.083 align:start"), "00:13.083");
  assert.equal(extractTimestampFromEndPart("00:13.083"), "00:13.083");
});

test("decodeSubtitleText decodes common HTML entities and br tags", () => {
  assert.equal(decodeSubtitleText("a<br/>b"), "a\nb");
  assert.equal(decodeSubtitleText("&amp;&lt;&gt;&quot;&#39;&nbsp;"), "&<>\"' ");
  assert.equal(decodeSubtitleText("<i>hello</i>"), "hello");
});

test("parseWebVtt parses a standard WEBVTT file with double-newline separators", () => {
  const vtt = [
    "WEBVTT",
    "",
    "1",
    "00:00:01.000 --> 00:00:03.000",
    "Hello",
    "",
    "2",
    "00:00:04.000 --> 00:00:06.000 align:center",
    "World <i>line</i>"
  ].join("\n");

  const cues = parseWebVtt(vtt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { start: 1, end: 3, text: "Hello" });
  assert.equal(cues[1].text, "World line");
  assert.equal(cues[1].end, 6); // cue setting "align:center" stripped
});

test("parseWebVtt handles single-newline-separated cues via line-by-line fallback", () => {
  const vtt = [
    "WEBVTT",
    "00:00:01.000 --> 00:00:03.000",
    "Hello",
    "00:00:04.000 --> 00:00:06.000",
    "World"
  ].join("\n");

  const cues = parseWebVtt(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "Hello");
  assert.equal(cues[1].text, "World");
});

test("parseSubRip parses an .srt file", () => {
  const srt = [
    "1",
    "00:00:01,000 --> 00:00:03,000",
    "Hello",
    "",
    "2",
    "00:00:04,500 --> 00:00:06,750",
    "World"
  ].join("\n");

  const cues = parseSubRip(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1);
  assert.equal(cues[1].end, 6.75);
});

test("parseSubtitleDocument prefers VTT and falls back to SRT", () => {
  const srt = "1\n00:00:01,000 --> 00:00:02,000\nHi\n";
  const cues = parseSubtitleDocument(srt);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "Hi");
});

test("normalizeSubtitleUrl returns absolute URLs unchanged", () => {
  assert.equal(
    normalizeSubtitleUrl("https://cdn.example.com/sub.vtt"),
    "https://cdn.example.com/sub.vtt"
  );
});

test("normalizeSubtitleUrl resolves relative URLs against the first usable base", () => {
  const out = normalizeSubtitleUrl(
    "/sub.vtt",
    null,
    undefined,
    "https://cdn.example.com/embed/abc"
  );
  assert.equal(out, "https://cdn.example.com/sub.vtt");
});

test("normalizeSubtitleUrl returns the trimmed input if no base resolves", () => {
  assert.equal(normalizeSubtitleUrl("  /sub.vtt  ", null, undefined), "/sub.vtt");
});

test("normalizeSubtitleUrl returns empty string for blank input", () => {
  assert.equal(normalizeSubtitleUrl(""), "");
  assert.equal(normalizeSubtitleUrl("   "), "");
});

// 2027-01-02: "subtitles cut sometimes". The files themselves read whole (five
// Dizibal files, every timing line a cue), so these are the ways the app could
// still drop part of a line.
test("decodeSubtitleText strips markup, not the words between a stray < and >", () => {
  assert.equal(decodeSubtitleText("5 < 6 and 7 > 6"), "5 < 6 and 7 > 6");
  assert.equal(decodeSubtitleText("<v Walter>Say my name.</v>"), "Say my name.");
  assert.equal(decodeSubtitleText("<c.yellow>Jesse</c> <00:01:02.500>now"), "Jesse now");
  assert.equal(decodeSubtitleText("{\\an8}KING'S CROSS"), "KING'S CROSS");
  assert.equal(decodeSubtitleText("Tom &amp;amp; Jerry &amp;lt;3 it&apos;s"), "Tom &amp; Jerry &lt;3 it's");
});

test("a first cue written straight under the WEBVTT header is kept", () => {
  const vtt = "WEBVTT\n00:01.000 --> 00:03.000\nFirst\n\n00:04.000 --> 00:06.000\nSecond\n\n00:07.000 --> 00:09.000\nThird";
  assert.deepEqual(parseWebVtt(vtt).map((cue) => cue.text), ["First", "Second", "Third"]);
});

test("a line of digits inside a cue is dialogue, not the next cue's number", () => {
  const vtt = ["WEBVTT", "1", "00:01.000 --> 00:03.000", "The year was", "1984", "and it rained.", "2", "00:04.000 --> 00:06.000", "Next"].join("\n");
  const cues = parseWebVtt(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "The year was\n1984\nand it rained.");
  assert.equal(cues[1].text, "Next");
});

test("subtitleTextAt shows every cue running at that moment", () => {
  const cues = [
    { start: 10, end: 14, text: "- Where are you going?" },
    { start: 12, end: 13, text: "PLATFORM 9 3/4" },
    { start: 14, end: 16, text: "- Home." },
    { start: 20, end: 22, text: "Echo" },
    { start: 21, end: 23, text: "Echo" }
  ];
  assert.equal(subtitleTextAt(cues, 9.9), null);
  assert.equal(subtitleTextAt(cues, 11), "- Where are you going?");
  assert.equal(subtitleTextAt(cues, 12.5), "- Where are you going?\nPLATFORM 9 3/4");
  // A cue ends where the next begins: never both at the boundary.
  assert.equal(subtitleTextAt(cues, 14), "- Home.");
  assert.equal(subtitleTextAt(cues, 21.5), "Echo");
  assert.equal(subtitleTextAt(cues, 16), null);
  assert.equal(subtitleTextAt([], 5), null);
});
