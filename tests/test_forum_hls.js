// Regression test — Reddit video posts via the new HLS player (2026-12-10).
//
// Bug: Reddit's new video player embeds a signed HLS playlist URL in the post
// HTML (the <video> element itself uses a blob: source), and yt-dlp's Reddit
// extractor now demands account auth on the post page. The old extraction
// only captured the bare v.redd.it/<id> link, so every video post reposted
// with media=0 (observed 2026-12-10 on the KotOR trailer post).
//
// This test drives the REAL extractJs template from forumHandler.js (the same
// template literal the browser evaluates) against mock DOMs and asserts:
//   1. a new-player post yields the decoded HLS playlist URL, with the bare
//      v.redd.it/<id> link for the same id dropped;
//   2. a legacy post (bare link only) keeps the old behaviour;
//   3. a mixed post keeps the bare link for the legacy video and the playlist
//      for the new-player one.
//
// Run: node tests/test_forum_hls.js

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// --- extract the real extractJs template from the handler source -----------
const handlerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'handlers', 'forumHandler.js'), 'utf8');
const marker = 'const extractJs = `';
const startIdx = handlerSrc.indexOf(marker);
assert.ok(startIdx !== -1, 'extractJs template not found in forumHandler.js');
const endMarker = '})()`;';
const endIdx = handlerSrc.indexOf(endMarker, startIdx);
assert.ok(endIdx !== -1, 'end of extractJs template not found');
// The closing backtick sits right after `})()` (4 chars).
const template = handlerSrc.slice(startIdx + marker.length, endIdx + 4);

// --- the variables the template interpolates (same values as the handler) --
const _WC = 'shreddit';
const _STATIC = 'redditstatic';
const _MEDIA = 'redditmedia.com';
const _V = 'v.redd.it';
const _I = 'i.redd.it';
const _PREV = 'preview.redd.it';
const wcTag = _WC, staticHost = _STATIC, mediaHost = _MEDIA, vHost = _V;
// eslint-disable-next-line no-eval
const generated = eval('`' + template + '`');

// --- mock DOM runner --------------------------------------------------------
function runExtraction(outerHtml, pathname) {
    const document = {
        outerHTML: outerHtml,
        body: { innerText: 'mock body text' },
        getAttribute: () => '',
        querySelectorAll: () => [],
        querySelector: () => null
    };
    const window = { location: { pathname: pathname } };
    // eslint-disable-next-line no-new-func
    const fn = new Function('document', 'window', 'return ' + generated);
    return JSON.parse(fn(document, window));
}

const HLS_QUERY = 'HLSPlaylist.m3u8?f=hd%2CsubsAll%2ChlsSpecOrder&amp;v=1&amp;a=1799487886%2CM2Zh%3D%3D';
const HLS_DECODED = 'HLSPlaylist.m3u8?f=hd%2CsubsAll%2ChlsSpecOrder&v=1&a=1799487886%2CM2Zh%3D%3D';

// --- case 1: new-player post (the KotOR trailer shape) ----------------------
const newPlayerHtml = `
<shreddit-post content-href="https://v.redd.it/8je94jx55o6i1">
  <div>KotOR remake trailer leaked on Xbox</div>
  <source type="application/vnd.apple.mpegurl" src="https://v.redd.it/8je94jx55o6i1/${HLS_QUERY}">
  <a href="https://v.redd.it/8je94jx55o6i1">embed</a>
</shreddit-post>`;
const case1 = runExtraction(newPlayerHtml, '/r/StarWars/comments/1yhb3qr/kotor_remake_trailer_leaked_on_xbox/');
assert.strictEqual(case1.subreddit, 'StarWars', 'case1: subreddit from pathname');
assert.deepStrictEqual(case1.videos, [
    'https://v.redd.it/8je94jx55o6i1/' + HLS_DECODED
], 'case1: HLS playlist captured, bare link dropped');

// --- case 2: legacy post (bare link only) -----------------------------------
const legacyHtml = `
<shreddit-post content-href="https://v.redd.it/LEGACY001">
  <video src="https://v.redd.it/LEGACY001/DASH_720.mp4"></video>
  <a href="https://v.redd.it/LEGACY001">embed</a>
</shreddit-post>`;
const case2 = runExtraction(legacyHtml, '/r/test/comments/legacy01/legacy/');
assert.deepStrictEqual(case2.videos, [
    'https://v.redd.it/LEGACY001'
], 'case2: legacy bare link behaviour unchanged');

// --- case 3: mixed post (legacy + new-player video) -------------------------
const mixedHtml = `
<shreddit-post content-href="">
  <a href="https://v.redd.it/OLD999">old embed</a>
  <source src="https://v.redd.it/NEW888/${HLS_QUERY}">
</shreddit-post>`;
const case3 = runExtraction(mixedHtml, '/r/test/comments/mixed01/mixed/');
assert.deepStrictEqual(case3.videos, [
    'https://v.redd.it/OLD999',
    'https://v.redd.it/NEW888/' + HLS_DECODED
], 'case3: bare kept for legacy video, playlist for new-player video');

// --- case 4: signed playlist whose query holds chars the old whitelist
// dropped (+ ~ : ! $ @ ( )) — owner 2026-12-15, librarian #11. The old
// charset truncated the URL at the first '~', so yt-dlp got a partial URL
// and the host 403ed. The negated-boundary charset keeps the whole query.
const SPECIAL_SIG = 'HLSPlaylist.m3u8?sig=abc~def+ghi:jkl!mno$pqr(stu)&v=1';
const specialHtml = `
<shreddit-post content-href="">
  <source src="https://v.redd.it/SIG001/${SPECIAL_SIG}">
</shreddit-post>`;
const case4 = runExtraction(specialHtml, '/r/test/comments/special01/special/');
assert.deepStrictEqual(case4.videos, [
    'https://v.redd.it/SIG001/' + SPECIAL_SIG
], 'case4: full signed query captured, not truncated at the first special char');

// --- downloadMedia candidate logic (same two lines as the handler) ----------
function candidatesFor(url, postUrl) {
    const bareVRedd = url.match(new RegExp('^https?:\\/\\/' + _V + '\\/([a-zA-Z0-9_-]+)/?$'));
    return bareVRedd
        ? [`https://${_V}/${bareVRedd[1]}/HLSPlaylist.m3u8`, ...(postUrl ? [postUrl] : [])]
        : [url];
}
const postUrl = 'https://www.reddit.com/r/StarWars/comments/1yhb3qr/kotor_remake_trailer_leaked_on_xbox/';
assert.deepStrictEqual(
    candidatesFor('https://v.redd.it/8je94jx55o6i1', postUrl),
    ['https://v.redd.it/8je94jx55o6i1/HLSPlaylist.m3u8', postUrl],
    'bare link: playlist first, post page as fallback'
);
assert.deepStrictEqual(
    candidatesFor('https://v.redd.it/8je94jx55o6i1/' + HLS_DECODED, postUrl),
    ['https://v.redd.it/8je94jx55o6i1/' + HLS_DECODED],
    'direct media URL: passed to yt-dlp as-is'
);

console.log('test_forum_hls: all assertions passed');