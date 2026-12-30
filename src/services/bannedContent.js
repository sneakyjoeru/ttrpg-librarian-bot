// bannedContent.js — returning-spammer rule (owner spec 2026-12-30).
//
// "Same content that got people banned must ban new members too." A banned
// spammer came back on a second account and posted the same image once; the
// duplicate rules in antispam.js need repeats, so nothing happened. This module
// remembers WHAT got people banned; antispam.js bans a member who joined less
// than ANTISPAM_NEWBIE_DAYS ago for posting it even once.
//
// Three fingerprint kinds:
//   link  — a Discord-hosted file link ("<channel id>/<attachment id>"). The
//           signature part of the URL changes, the two ids never do.
//   image — a 256-bit difference hash of the picture (first frame of a GIF), so
//           a re-upload, resize or re-encode still matches. Images are read
//           from attachments and from Discord-hosted file links.
//   text  — the message text without mentions. Long texts match when almost all
//           words are the same, short ones only when identical.
// Ordinary links (YouTube, shops, news...) are deliberately NOT fingerprints:
// sharing the same link as a banned person is not an offence.
//
// Learned from: bans made by this bot, and bans made by a human moderator (the
// banned member's last 24 h of tracked messages). Bans made by OTHER bots are
// never learned: their automod can be wrong. An unban by a human forgets
// everything that was learned from that member.
//
// State: ./data/banned-content.json
//   { entries: [ { kind, v, exact?, userId, tag, at } ] }

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const { AuditLogEvent } = require('discord.js');
const { BANNED_CONTENT_STATE_PATH, MODLOG_CHANNEL_ID, SERVER_ID } = require('../config');

const STATE_PATH = path.resolve(process.cwd(), BANNED_CONTENT_STATE_PATH);
const MAX_ENTRIES = 500;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const LEARN_WINDOW_MS = 24 * 60 * 60 * 1000;

const HASH_BITS = 256;
const IMAGE_MAX_DISTANCE = 20;      // of 256 bits; unrelated pictures sit around 128
const IMAGE_MIN_STDDEV = 10;        // near-blank pictures all hash alike: never fingerprint them
const LONG_TEXT_CHARS = 60;
const LONG_TEXT_WORDS = 10;
const TEXT_MIN_SIMILARITY = 0.85;
const SHORT_TEXT_CHARS = 20;
const SHORT_TEXT_WORDS = 4;

const CDN_LINK_RE = /https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/(\d+)\/(\d+)\/[^\s<>)\]]+/gi;

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

/** Lower-case, no mentions, no links, single spaces. */
function normText(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/@(?:everyone|here)\b/g, ' ')
        .replace(/<[@#][!&]?\d+>/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const _words = (text) => text.split(' ').filter(Boolean);

function _isLongText(text) {
    return text.length >= LONG_TEXT_CHARS && _words(text).length >= LONG_TEXT_WORDS;
}

/** Word-set overlap in [0,1]. */
function _similarity(a, b) {
    const wa = new Set(_words(a));
    const wb = new Set(_words(b));
    if (!wa.size || !wb.size) return 0;
    let inter = 0;
    for (const w of wa) if (wb.has(w)) inter++;
    return inter / (wa.size + wb.size - inter);
}

/** Discord-hosted file links in a text: [{ url, key }]. */
function findCdnLinks(text) {
    return Array.from(String(text || '').matchAll(CDN_LINK_RE), m => ({ url: m[0], key: `${m[1]}/${m[2]}` }));
}

/** 17x16 greyscale pixels -> 64 hex digits, or null for a near-blank picture. */
function hashPixels(px) {
    if (!px || px.length < 17 * 16) return null;
    const n = 17 * 16;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += px[i];
    const mean = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) sq += (px[i] - mean) ** 2;
    if (Math.sqrt(sq / n) < IMAGE_MIN_STDDEV) return null;
    let bits = 0n;
    for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
            bits = (bits << 1n) | (px[y * 17 + x] < px[y * 17 + x + 1] ? 1n : 0n);
        }
    }
    return bits.toString(16).padStart(HASH_BITS / 4, '0');
}

function hashDistance(a, b) {
    let x = BigInt('0x' + a) ^ BigInt('0x' + b);
    let d = 0;
    while (x) { d += Number(x & 1n); x >>= 1n; }
    return d;
}

/** Decode an image buffer (any format ffmpeg reads) and hash its first frame. */
function hashImage(buffer) {
    return new Promise((resolve) => {
        const ff = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
            '-vf', 'scale=17:16:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'], timeout: FETCH_TIMEOUT_MS });
        const out = [];
        ff.stdout.on('data', d => out.push(d));
        ff.on('error', () => resolve(null));
        ff.on('close', () => resolve(hashPixels(Buffer.concat(out))));
        ff.stdin.on('error', () => { /* ffmpeg closed early: it has its frame */ });
        ff.stdin.end(buffer);
    });
}

let _downloadFn = async (url) => {
    const resp = await axios.get(url, {
        responseType: 'arraybuffer', timeout: FETCH_TIMEOUT_MS, maxContentLength: MAX_IMAGE_BYTES,
    });
    return Buffer.from(resp.data);
};
let _hashFn = hashImage;
function _setImageFnsForTests({ download, hash }) {
    if (download) _downloadFn = download;
    if (hash) _hashFn = hash;
}

function _attachmentList(message) {
    const atts = message.attachments;
    if (!atts) return [];
    if (Array.isArray(atts)) return atts;
    return typeof atts.values === 'function' ? Array.from(atts.values()) : [];
}

/** Links posted in chat carry expired signatures; Discord re-signs them for bots. */
async function _refreshUrls(client, urls) {
    if (!urls.length || !client?.rest) return [];
    try {
        const res = await client.rest.post('/attachments/refresh-urls', { body: { attachment_urls: urls } });
        return (res?.refreshed_urls || []).map(r => r.refreshed).filter(Boolean);
    } catch (err) {
        console.warn('[BannedContent] Could not refresh file links:', err.message);
        return [];
    }
}

/** Fingerprints of a message: { text, links: [key], images: [hash] }. Never throws. */
async function fingerprint(client, message) {
    const cdn = findCdnLinks(message.content);
    const fp = { text: normText(message.content), links: cdn.map(l => l.key), images: [] };
    try {
        const urls = _attachmentList(message)
            .filter(a => a.url && /^image\//i.test(a.contentType || '') && (a.size || 0) <= MAX_IMAGE_BYTES)
            .map(a => a.url);
        for (const a of _attachmentList(message)) {
            fp.links.push(...findCdnLinks(a.url).map(l => l.key));
        }
        const imageLinks = cdn.filter(l => /\.(?:png|jpe?g|gif|webp|bmp)(?:$|\?)/i.test(l.url)).map(l => l.url);
        urls.push(...await _refreshUrls(client, imageLinks.slice(0, MAX_IMAGES_PER_MESSAGE)));
        const hashes = await Promise.all(urls.slice(0, MAX_IMAGES_PER_MESSAGE).map(async (u) => {
            try { return await _hashFn(await _downloadFn(u)); } catch (err) {
                console.warn('[BannedContent] Image not hashed:', err.message);
                return null;
            }
        }));
        fp.images = hashes.filter(Boolean);
    } catch (err) {
        console.warn('[BannedContent] Fingerprint incomplete:', err.message);
    }
    return fp;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let _state = null;

function _load() {
    if (_state) return _state;
    try {
        _state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    } catch (_) {
        _state = {};
    }
    if (!Array.isArray(_state.entries)) _state.entries = [];
    return _state;
}

function _save() {
    try {
        fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
        const tmp = STATE_PATH + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(_state, null, 1));
        fs.renameSync(tmp, STATE_PATH);
    } catch (err) {
        console.warn('[BannedContent] Failed to persist state:', err.message);
    }
}

/** The remembered entry a fingerprint matches, or null. */
function findMatch(fp) {
    if (!fp) return null;
    for (const e of _load().entries) {
        if (e.kind === 'link' && (fp.links || []).includes(e.v)) return e;
        if (e.kind === 'image' && (fp.images || []).some(h => hashDistance(h, e.v) <= IMAGE_MAX_DISTANCE)) return e;
        if (e.kind === 'text' && fp.text) {
            if (fp.text === e.v) return e;
            if (!e.exact && _isLongText(fp.text) && _similarity(fp.text, e.v) >= TEXT_MIN_SIMILARITY) return e;
        }
    }
    return null;
}

/**
 * Remember the content of a banned member's messages.
 * @param {object[]} fps     fingerprints
 * @param {{userId:string, tag:string}} source
 * @param {{shortText?:boolean}} opts  shortText: also keep short texts (only
 *        when the message itself was the offence, i.e. this bot's own bans)
 * @returns {{link:number,image:number,text:number}} newly added entries
 */
function learn(fps, source, { shortText = false } = {}) {
    const st = _load();
    const added = { link: 0, image: 0, text: 0 };
    const add = (kind, v, extra = {}) => {
        const probe = { links: kind === 'link' ? [v] : [], images: kind === 'image' ? [v] : [], text: kind === 'text' ? v : '' };
        if (findMatch(probe)) return;
        st.entries.push({ kind, v, ...extra, userId: String(source.userId), tag: source.tag, at: Date.now() });
        added[kind]++;
    };
    for (const fp of fps) {
        if (!fp) continue;
        for (const l of fp.links || []) add('link', l);
        for (const h of fp.images || []) add('image', h);
        const text = fp.text || '';
        if (_isLongText(text)) add('text', text);
        else if (shortText && text.length >= SHORT_TEXT_CHARS && _words(text).length >= SHORT_TEXT_WORDS) add('text', text, { exact: true });
    }
    const total = added.link + added.image + added.text;
    if (total) {
        st.entries = st.entries.slice(-MAX_ENTRIES);
        _save();
        console.log(`[BannedContent] Remembered ${added.image} image(s), ${added.link} file link(s), ${added.text} text(s) from the ban of ${source.tag} (${source.userId}).`);
    }
    return added;
}

/** Forget everything learned from one member. Returns the number removed. */
function forget(userId) {
    const st = _load();
    const before = st.entries.length;
    st.entries = st.entries.filter(e => e.userId !== String(userId));
    const removed = before - st.entries.length;
    if (removed) _save();
    return removed;
}

/** Human-readable reason for a match. */
function describeMatch(e) {
    const what = { link: 'same file', image: 'same image', text: 'same text' }[e.kind];
    return `${what} that got ${e.tag} banned`;
}

// ---------------------------------------------------------------------------
// Bans and unbans by human moderators (guildAuditLogEntryCreate)
// ---------------------------------------------------------------------------

async function _note(client, content) {
    try {
        const ch = await client.channels.fetch(MODLOG_CHANNEL_ID);
        await ch.send({ content, allowedMentions: { parse: [] } });
    } catch (err) {
        console.warn('[BannedContent] modlog post failed:', err.message);
    }
}

/**
 * @param {(guildId:string, userId:string) => object[]} getTracked  the member's
 *        tracked messages (antispam.js), each { t, f: fingerprint }
 */
async function handleAuditEntry(client, entry, guild, getTracked) {
    if (guild?.id !== SERVER_ID) return;
    const isBan = entry.action === AuditLogEvent.MemberBanAdd;
    if (!isBan && entry.action !== AuditLogEvent.MemberBanRemove) return;
    const executor = entry.executor || await client.users.fetch(entry.executorId).catch(() => null);
    if (!executor || executor.bot !== false) return; // other bots can be wrong; own bans are learned at the ban
    const userId = String(entry.targetId);
    const target = entry.target || await client.users.fetch(userId).catch(() => null);
    const tag = target?.tag || target?.username || userId;

    if (!isBan) {
        const removed = forget(userId);
        if (removed) {
            console.log(`[BannedContent] ${tag} (${userId}) unbanned: forgot ${removed} item(s).`);
            await _note(client, `🧹 ${tag} was unbanned: ${removed} item(s) learned from that ban no longer trigger a ban.`);
        }
        return;
    }
    const since = Date.now() - LEARN_WINDOW_MS;
    const fps = getTracked(guild.id, userId).filter(m => m.t >= since && m.f).map(m => m.f);
    const added = learn(fps, { userId, tag });
    if (added.link + added.image + added.text) {
        await _note(client,
            `🧠 Learned from the ban of ${tag} (\`${userId}\`): ${added.image} image(s), ${added.link} file link(s), ${added.text} text(s). ` +
            `A new member who posts the same is banned at once. Unbanning ${tag} makes the bot forget it.`);
    }
}

function count() { return _load().entries.length; }

module.exports = {
    fingerprint,
    findMatch,
    learn,
    forget,
    describeMatch,
    handleAuditEntry,
    count,
    normText,
    findCdnLinks,
    hashPixels,
    hashImage,
    hashDistance,
    _setImageFnsForTests,
};
