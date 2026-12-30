// antispam.js — cross-channel duplicate-message spam rule (owner spec 2026-12-15).
//
// Spambot signature (seen in production 2026-12-15, user "marias0398"): a fresh
// account posts the SAME message — here image-only posts tagged @everyone, no
// text — into every channel it can reach, within minutes. The rule:
//
//   A member who posts the SAME message in MORE THAN 4 distinct channels
//   within 1 hour is spam. "Same" = same normalized text AND same attachment
//   set (name:size:contentType), because the real spam carries no text — the
//   images ARE the message. The identical-message requirement is mandatory:
//   a user typing different messages in 5 channels is never touched.
//   Owner 2026-12-15: "at least 4 channels must be spammed rapidly before
//   reaction" — the fastest duplicate trigger (3 identical within 2 minutes,
//   any channel count) is decision-model gated, so a 4-channel rapid storm is
//   reacted to within ~2 minutes instead of waiting for the 1-hour bar.
//
//   A faster second trigger (owner spec 2026-12-15, re-specced same day):
//   @everyone posted in MORE THAN 4 distinct channels within 5 minutes with
//   same-or-similar messages — the decision model (Google AI Studio key,
//   local-LLM fallback) confirms before any ban/timeout; no certainty, no
//   action. Catches a rapid identical-post storm before the channel bars.
//   A third, fastest trigger: 3 identical messages within 2 minutes (any
//   channel count) — same decision-model gate (owner: "same speedup option
//   as with heyrobot").
//
//   * joined < ANTISPAM_NEWBIE_DAYS (7) days ago  → BAN (with Discord's 7-day
//     message purge) + delete every tracked message + report in #modlog with
//     an @admin ping (repo convention for bans).
//   * joined >= 7 days ago                        → delete every tracked
//     message + 7-day timeout, and post in #general that a spammer was caught
//     and their messages cleared, tagging the user and asking them to secure
//     their account (a veteran account broadcasting identical posts is
//     usually compromised).
//
// ALL spam messages go away with either action (owner 2026-12-30): every
// tracked copy, messages sent before the timeout took effect but processed
// after it, and the bot's own reposts of the spam links. Other messages of an
// older member are never touched.
//
// Exempt: bots, webhook messages, members with Administrator/BanMembers or the
// ADMIN/DM role (same exemption list as the newbie scanner).
//
// ONE message never triggers the duplicate rules, however many links it holds
// (owner 2026-12-30): they count repeated messages, not links. The only
// single-message ban here is the returning-spammer rule: a member who joined
// less than ANTISPAM_NEWBIE_DAYS ago posts content that already got somebody
// banned (see bannedContent.js).
//
// Link-spread trigger (owner 2026-12-30): messages with links in
// ANTISPAM_LINK_CHANNELS (3) or more distinct channels within
// ANTISPAM_LINK_WINDOW_MS (10 s) are spam even when every message differs. It
// counts channels, not links, so one message is never enough.
//
// State: ./data/antispam.json
//   { users: { "<guildId>:<userId>": { joinedAt, msgs: [ { k, c, m, t, e, l, f } ],
//     status, timedOutUntil?, bannedAt?, updatedAt } } }
//   k = message key, c = channel id, m = message id, t = timestamp (ms),
//   e = mentioned @everyone, l = time Discord received a message with a link
//   (absent without one), f = content fingerprint (bannedContent.js).
//   msgs is pruned to ANTISPAM_WINDOW_MS on every message and at init.
//   Banned/timed-out entities are NOT remembered once the action succeeded;
//   a FAILED ban/timeout is kept as a `pending` record, retried every 5 min
//   and abandoned (with a modlog report) after 24 h — bot/platform restarts
//   resume it from disk.
//
// Enable/disable: config.js ANTISPAM_ENABLED (env ANTISPAM_ENABLED=0).

const fs = require('fs');
const path = require('path');
const { PermissionFlagsBits } = require('discord.js');
const {
    ANTISPAM_ENABLED,
    ANTISPAM_STATE_PATH,
    ANTISPAM_WINDOW_MS,
    ANTISPAM_CHANNEL_THRESHOLD,
    ANTISPAM_MENTION_WINDOW_MS,
    ANTISPAM_MENTION_COUNT,
    ANTISPAM_DUP_WINDOW_MS,
    ANTISPAM_DUP_COUNT,
    ANTISPAM_NEWBIE_DAYS,
    ANTISPAM_LINK_WINDOW_MS,
    ANTISPAM_LINK_CHANNELS,
    ANTISPAM_TIMEOUT_DAYS,
    ANTISPAM_MIN_MESSAGE_LEN,
    MODLOG_CHANNEL_ID,
    GENERAL_CHANNEL_ID,
    ADMIN_ROLE_ID,
    DM_ROLE_ID,
} = require('../config');
const {
    GEMINI_API_URL,
    GEMINI_MODEL,
    GEMINI_TIMEOUT_MS,
    geminiApiKey,
    deepseekApiKey,
    DEEPSEEK_API_URL,
    DEEPSEEK_MODEL,
    OLLAMA_URL,
    OLLAMA_MODEL,
} = require('../config');
const axios = require('axios');
const bannedContent = require('./bannedContent');
const { markSpamSources, findReposts } = require('../utils/messageTracker');

const STATE_PATH = path.resolve(process.cwd(), ANTISPAM_STATE_PATH);
const BAN_DELETE_SECONDS = 7 * 24 * 60 * 60; // Discord maximum for ban-time purge
const DAY_MS = 24 * 60 * 60 * 1000;
// Owner 2026-12-15: "antispam must delete all messages of spammer" — keep
// tracked message ids for Discord's maximum purge window (7 days) and prune
// anything older, so the state file cannot grow without bound.
const TRACK_RETENTION_MS = BAN_DELETE_SECONDS * 1000;
// Fast decision-gated duplicate trigger (owner: "same speedup option as with
// heyrobot" — at least 4 channels spammed rapidly get reacted to in ~2 min).
const FAST_DUP_WINDOW_MS = 2 * 60 * 1000;
const FAST_DUP_COUNT = 3;
const DECISION_COOLDOWN_MS = 5 * 60 * 1000;
// Failed ban/timeout: report, retry, abandon after one day (owner 2026-12-15).
const PENDING_RETRY_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = DAY_MS;

// ---------------------------------------------------------------------------
// Message identity
// ---------------------------------------------------------------------------

// Lower-case + collapse whitespace runs so "Hello  world!" and "hello world!"
// are the same message. Diacritics are NOT stripped: spambots repost byte-
// identical text, and over-normalising would merge genuinely different posts.
function normalizeContent(text) {
    return (text || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

// Identity of the attachment set: sorted "name:size:contentType" entries.
// The production spam re-uploads the same images to every channel, so name +
// size + type stay identical while the attachment ids differ. Known limit:
// a spammer who re-encodes or renames the image evades this (the identical-
// text path still catches text spam).
function attachmentSig(message) {
    const atts = message.attachments;
    if (!atts) return '';
    const list = Array.isArray(atts)
        ? atts
        : (typeof atts.values === 'function' ? Array.from(atts.values()) : []);
    if (list.length === 0) return '';
    return list
        .map(a => `${a.name || ''}:${a.size || 0}:${a.contentType || ''}`)
        .sort()
        .join(',');
}

/** The "same message" key: normalized text + attachment set. */
function messageKey(message) {
    return normalizeContent(message.content) + '\u0000' + attachmentSig(message);
}

/** True when the message is worth tracking (attachments always; short text never). */
function isTrackable(message) {
    if (attachmentSig(message)) return true;
    return normalizeContent(message.content).length >= ANTISPAM_MIN_MESSAGE_LEN;
}

/** True when the message pings @everyone (the rate-limit spam signal). */
function mentionsEveryone(message) {
    if (message.mentions?.everyone === true) return true;
    return /@everyone/i.test(message.content || '');
}

/**
 * Pure evaluation used by the message flow and by the tests: prune `msgs` to
 * the window ending at `now`, then return the first key posted in more than
 * ANTISPAM_CHANNEL_THRESHOLD distinct channels, or null.
 * @param {{k:string,c:string,m:string,t:number}[]} msgs
 */
function findDuplicateBurst(msgs, now) {
    const fresh = (msgs || []).filter(m => m.t >= now - ANTISPAM_WINDOW_MS);
    const channelsByKey = new Map();
    for (const m of fresh) {
        if (!channelsByKey.has(m.k)) channelsByKey.set(m.k, new Set());
        channelsByKey.get(m.k).add(m.c);
    }
    for (const [k, chans] of channelsByKey) {
        if (chans.size > ANTISPAM_CHANNEL_THRESHOLD) return { key: k, channels: chans };
    }
    return null;
}

/** Strip @everyone/@here tokens so similarity compares the message text. */
function _stripMentions(text) {
    return String(text || '').replace(/@(?:everyone|here)\b/gi, ' ');
}

/** Word-set Jaccard similarity in [0,1]; 0 when either side is empty. */
function _jaccard(a, b) {
    const wa = new Set(String(a || '').split(/\s+/).filter(Boolean));
    const wb = new Set(String(b || '').split(/\s+/).filter(Boolean));
    if (!wa.size || !wb.size) return 0;
    let inter = 0;
    for (const w of wa) if (wb.has(w)) inter++;
    return inter / (wa.size + wb.size - inter);
}

/**
 * Second, faster trigger (owner spec re-specced 2026-12-15): @everyone posted
 * in MORE THAN ANTISPAM_CHANNEL_THRESHOLD distinct channels within
 * ANTISPAM_MENTION_WINDOW_MS with same-or-similar messages. Returns the burst
 * (with `similar` when the texts differ but overlap >= 60%); the CALLER must
 * confirm it with the decision model before acting — no certainty, no action.
 * @param {{k:string,c:string,m:string,t:number,e:boolean}[]} msgs
 */
function findMentionBurst(msgs, now) {
    const fresh = (msgs || []).filter(m => m.t >= now - ANTISPAM_MENTION_WINDOW_MS);
    const everyone = fresh.filter(m => m.e);
    if (everyone.length < ANTISPAM_MENTION_COUNT) return null;
    const channels = new Set(fresh.map(m => m.c));
    if (channels.size <= ANTISPAM_CHANNEL_THRESHOLD) return null; // owner: more than 4 channels
    const texts = fresh.map(m => _stripMentions(m.k.split('\u0000')[0]));
    const base = texts[0];
    let similar = false;
    const keys = new Set(fresh.map(m => m.k));
    if (keys.size === 1) {
        similar = false;
    } else {
        similar = texts.every(t => t === base || _jaccard(base, t) >= 0.6);
        if (!similar) return null;
    }
    return { key: fresh[0].k, msgs: fresh, count: everyone.length, channels, similar };
}

/**
 * Rapid-duplicate trigger (owner 2026-12-15: "duplicate burst - also within
 * 5m"): the SAME message key posted ANTISPAM_DUP_COUNT times within
 * ANTISPAM_DUP_WINDOW_MS, in ANY number of channels. Catches a rapid
 * identical-post storm in one or a few channels before the >4-channel / 1-hour
 * bar is reached — a strict superset of a 5-minute >4-channel rule (5 channel
 * posts in 5m = 5 identical messages in 5m). Returns the burst or null.
 * @param {{k:string,c:string,m:string,t:number,e:boolean}[]} msgs
 */
function findRapidDuplicateBurst(msgs, now) {
    const fresh = (msgs || []).filter(m => m.t >= now - ANTISPAM_DUP_WINDOW_MS);
    const counts = new Map();
    for (const m of fresh) counts.set(m.k, (counts.get(m.k) || 0) + 1);
    for (const [k, count] of counts) {
        if (count >= ANTISPAM_DUP_COUNT) {
            return { key: k, count, channels: new Set(fresh.filter(m => m.k === k).map(m => m.c)) };
        }
    }
    return null;
}

/**
 * Fastest trigger (owner 2026-12-15: "same speedup option as with heyrobot"):
 * FAST_DUP_COUNT identical messages within FAST_DUP_WINDOW_MS (2 min), any
 * channel count. Decision-model gated like findMentionBurst.
 * @param {{k:string,c:string,m:string,t:number,e:boolean}[]} msgs
 */
function findFastDuplicateBurst(msgs, now) {
    const fresh = (msgs || []).filter(m => m.t >= now - FAST_DUP_WINDOW_MS);
    const counts = new Map();
    for (const m of fresh) counts.set(m.k, (counts.get(m.k) || 0) + 1);
    for (const [k, count] of counts) {
        if (count >= FAST_DUP_COUNT) {
            return { key: k, count, channels: new Set(fresh.filter(m => m.k === k).map(m => m.c)) };
        }
    }
    return null;
}

/**
 * Link-spread trigger: messages with links in ANTISPAM_LINK_CHANNELS or more
 * distinct channels inside one ANTISPAM_LINK_WINDOW_MS window ending at the
 * newest of them. Uses the time Discord received each message, so a slow image
 * check cannot stretch the window. Returns the burst (with its messages) or null.
 * @param {{c:string,m:string,l?:number}[]} msgs
 */
function findLinkSpread(msgs) {
    const withLinks = (msgs || []).filter(m => m.l);
    if (!withLinks.length) return null;
    const newest = Math.max(...withLinks.map(m => m.l));
    const fresh = withLinks.filter(m => m.l >= newest - ANTISPAM_LINK_WINDOW_MS);
    const channels = new Set(fresh.map(m => m.c));
    if (channels.size < ANTISPAM_LINK_CHANNELS) return null;
    return { links: true, msgs: fresh, count: fresh.length, channels };
}

// ---------------------------------------------------------------------------
// Decision model (owner 2026-12-15: "decision making api, llm fallback -> ban
// if matches"; the Google AI Studio decision key lives in secrets_discord.php /
// GEMINI_API_KEY, never in the repo). Primary: Gemini decision model. Fallback:
// the local Ollama LLM. Both unreachable/unparseable => null => NO action.
// ---------------------------------------------------------------------------

const SPAM_BURST_PROMPT = (text, count, channels) => `You are a moderation classifier for a Discord community.
The same or very similar message was posted ${count} times across ${channels} Discord channels within a few minutes — a rapid duplicate burst.
Classify whether this is SPAM (mass repeated posting / flood) rather than a normal user repeating a short acknowledgement.
Reply with JSON only: {"spam": true or false, "reason": "<max 15 words>"}

Message:
"""
${String(text || '').slice(0, 2000)}
"""`;

async function _askDecisionModel(prompt) {
    if (geminiApiKey) {
        try {
            const resp = await axios.post(GEMINI_API_URL, {
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.1,
                    maxOutputTokens: 300,
                    responseMimeType: 'application/json',
                    // Thinking tokens eat the output budget and truncate the
                    // JSON; the decision verdict needs no reasoning.
                    thinkingConfig: { thinkingBudget: 0 },
                },
            }, {
                timeout: GEMINI_TIMEOUT_MS,
                headers: { 'Content-Type': 'application/json', 'X-goog-api-key': geminiApiKey },
            });
            const parts = resp.data && resp.data.candidates && resp.data.candidates[0] &&
                resp.data.candidates[0].content && resp.data.candidates[0].content.parts;
            const content = Array.isArray(parts)
                ? parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('').trim()
                : '';
            const m = content.match(/\{[\s\S]*\}/);
            if (m) return { parsed: JSON.parse(m[0]), backend: 'gemini' };
            console.warn(`[Antispam] Gemini returned no parsable JSON (content: "${content.slice(0, 80)}"); falling back to DeepSeek.`);
        } catch (err) {
            console.warn(`[Antispam] Gemini decision failed (${err.message}); falling back to DeepSeek.`);
        }
    }
    // Owner 2026-12-15: "Fallback with deepseek api if google unavailable".
    if (deepseekApiKey) {
        try {
            const resp = await axios.post(DEEPSEEK_API_URL, {
                model: DEEPSEEK_MODEL,
                messages: [
                    { role: 'system', content: 'You are a moderation classifier. Reply with JSON only: {"spam": true or false, "reason": "<max 15 words>"}' },
                    { role: 'user', content: prompt },
                ],
                temperature: 0.1,
                max_tokens: 200,
                stream: false,
                response_format: { type: 'json_object' },
            }, {
                timeout: GEMINI_TIMEOUT_MS,
                headers: { Authorization: `Bearer ${deepseekApiKey}`, 'Content-Type': 'application/json' },
            });
            const content = resp.data?.choices?.[0]?.message?.content || '';
            const m = content.match(/\{[\s\S]*\}/);
            if (m) return { parsed: JSON.parse(m[0]), backend: 'deepseek' };
            console.warn(`[Antispam] DeepSeek returned no parsable JSON; falling back to the local model.`);
        } catch (err) {
            console.warn(`[Antispam] DeepSeek decision failed (${err.message}); falling back to the local model.`);
        }
    }
    try {
        const resp = await axios.post(OLLAMA_URL, {
            model: OLLAMA_MODEL,
            prompt,
            stream: false,
            options: { temperature: 0.1, num_ctx: 1024 },
        }, { timeout: GEMINI_TIMEOUT_MS });
        const content = resp.data && typeof resp.data.response === 'string' ? resp.data.response.trim() : '';
        const m = content.match(/\{[\s\S]*\}/);
        if (!m) return null;
        return { parsed: JSON.parse(m[0]), backend: 'local' };
    } catch (err) {
        console.warn(`[Antispam] Decision model unreachable (${err.message}); leaving the message alone.`);
        return null;
    }
}

async function classifySpamBurst(text, count, channels) {
    // Test seam: tests inject a verdict without a network round-trip.
    if (_decisionFn) return _decisionFn(text, count, channels);
    const res = await _askDecisionModel(SPAM_BURST_PROMPT(text, count, channels));
    if (!res) return null;
    return {
        spam: res.parsed.spam === true,
        reason: String(res.parsed.reason || '').slice(0, 200),
        backend: res.backend,
    };
}

let _decisionFn = null;
function _setDecisionFnForTests(fn) { _decisionFn = fn; }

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
    if (!_state.users || typeof _state.users !== 'object') _state.users = {};
    return _state;
}

function _save() {
    try {
        fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
        const tmp = STATE_PATH + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(_state, null, 1));
        fs.renameSync(tmp, STATE_PATH);
    } catch (err) {
        console.warn('[Antispam] Failed to persist state:', err.message);
    }
}

function _key(guildId, userId) { return `${guildId}:${userId}`; }

function _isExemptMember(member) {
    if (!member) return false;
    try {
        if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
        if (member.permissions?.has(PermissionFlagsBits.BanMembers)) return true;
        const roles = member.roles?.cache;
        if (roles && ((ADMIN_ROLE_ID && roles.has(ADMIN_ROLE_ID)) || (DM_ROLE_ID && roles.has(DM_ROLE_ID)))) return true;
    } catch (_) { /* partial member */ }
    return false;
}

/** Boot hook: prune stale state and log the active configuration. */
function initAntispam(client = null) {
    if (!ANTISPAM_ENABLED) {
        console.log('[Antispam] Disabled (ANTISPAM_ENABLED=0).');
        return;
    }
    const st = _load();
    const now = Date.now();
    let pruned = 0;
    for (const [k, u] of Object.entries(st.users)) {
        u.msgs = (u.msgs || []).filter(m => m.t >= now - TRACK_RETENTION_MS);
        if (!u.msgs.length && !u.pending && (!u.timedOutUntil || u.timedOutUntil < now)) {
            delete st.users[k];
            pruned++;
        }
    }
    _save();
    console.log(`[Antispam] Active: same message in >${ANTISPAM_CHANNEL_THRESHOLD} channels / ` +
        `${ANTISPAM_WINDOW_MS / 3600000}h, or ${ANTISPAM_DUP_COUNT}x identical / ` +
        `${ANTISPAM_DUP_WINDOW_MS / 60000}m (any channels); @everyone >${ANTISPAM_CHANNEL_THRESHOLD}-channel bursts and ` +
        `${FAST_DUP_COUNT}x/${FAST_DUP_WINDOW_MS / 60000}m are decision-model gated → ban (<${ANTISPAM_NEWBIE_DAYS}d tenure) or ` +
        `${ANTISPAM_TIMEOUT_DAYS}d timeout + purge; state pruned (${pruned} stale user(s)).`);
    console.log(`[Antispam] Link-spread rule: links in >=${ANTISPAM_LINK_CHANNELS} channels within ${ANTISPAM_LINK_WINDOW_MS / 1000}s.`);
    console.log(`[Antispam] Returning-spammer rule: ${bannedContent.count()} banned item(s) remembered; ` +
        `one post by a member who joined <${ANTISPAM_NEWBIE_DAYS}d ago → ban.`);
    if (client) {
        // Resume a ban/timeout whose first attempt failed (missing permissions
        // etc.); the pending record is on disk, so restarts resume it.
        resumePendingAntispam(client).catch((err) => console.warn('[Antispam] resume failed:', err.message));
        const timer = setInterval(() => {
            resumePendingAntispam(client).catch(() => {});
        }, PENDING_RETRY_MS);
        if (typeof timer.unref === 'function') timer.unref();
    }
}

/**
 * Retry pending bans/timeouts whose first attempt failed while their 1-day
 * window is open; abandon + report when it expires (owner 2026-12-15).
 */
async function resumePendingAntispam(client) {
    if (!ANTISPAM_ENABLED || !client) return;
    if (!client.isReady || !client.isReady()) return;
    const st = _load();
    const now = Date.now();
    let dirty = false;
    for (const [key, entry] of Object.entries(st.users || {})) {
        const p = entry && entry.pending;
        if (!p) continue;
        if (p.expiresAt && now >= p.expiresAt) {
            delete st.users[key];
            dirty = true;
            console.warn(`[Antispam] Abandoning pending ${p.action} for ${p.tag || p.userId} after 24h (${p.why}).`);
            try {
                const guild = client.guilds.cache.get(p.guildId) || await client.guilds.fetch(p.guildId).catch(() => null);
                if (guild) {
                    await _postModlog(client,
                        `⚠️ **Antispam: pending ${p.action} ABANDONED** for ${p.tag || p.userId} (\`${p.userId}\`) after 24 h.\n` +
                        `Reason: ${p.why}\nCheck the bot's permissions (Ban Members / Moderate Members, role hierarchy).`, true, guild);
                }
            } catch (_) { /* modlog best-effort */ }
            continue;
        }
        const guild = client.guilds.cache.get(p.guildId) || await client.guilds.fetch(p.guildId).catch(() => null);
        if (!guild) continue;
        let ok = false;
        let error = null;
        if (p.action === 'ban') {
            try {
                await guild.members.ban(p.userId, { deleteMessageSeconds: BAN_DELETE_SECONDS, reason: `Antispam: ${p.why}`.slice(0, 500) });
                ok = true;
            } catch (err) { error = err.message; }
        } else {
            const member = guild.members.cache.get(p.userId) || await guild.members.fetch(p.userId).catch(() => null);
            if (!member) error = 'member unavailable';
            else {
                try {
                    await member.timeout(ANTISPAM_TIMEOUT_DAYS * DAY_MS, `Antispam: ${p.why}`.slice(0, 500));
                    ok = true;
                } catch (err) { error = err.message; }
            }
        }
        if (!ok) {
            console.warn(`[Antispam] Pending ${p.action} for ${p.tag || p.userId} still failing: ${error}`);
            continue;
        }
        delete st.users[key]; // action finished — the entity is not remembered
        dirty = true;
        await _postModlog(client,
            `✅ **Antispam ${p.action} completed after retry** for ${p.tag || p.userId} (\`${p.userId}\`)\n` +
            `Reason: ${p.why}`, true, guild);
    }
    if (dirty) _save();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function _quote(text, max = 700) {
    const t = (text || '').length > max ? text.slice(0, max) + '…' : (text || '*(no text)*');
    return t.split('\n').map(l => '> ' + l).join('\n');
}

function _attachmentNote(message) {
    const atts = message.attachments;
    const list = Array.isArray(atts)
        ? atts
        : (atts && typeof atts.values === 'function' ? Array.from(atts.values()) : []);
    if (!list.length) return '';
    return ` [${list.length} attachment(s): ${list.map(a => a.name || 'file').join(', ')}]`;
}

/**
 * The spam messages of a burst: its own messages plus every other tracked copy
 * of them, however old. A link spread also takes the link messages leading up
 * to it (each within the window of the next). A veteran's normal chat is never
 * part of it (owner 2026-12-15: "Must only delete messages of spammer").
 */
function _spamMessages(entry, burst) {
    const all = entry.msgs || [];
    const keys = new Set(burst.msgs ? burst.msgs.map(m => m.k) : [burst.key]);
    const spam = new Set(all.filter(m => keys.has(m.k)));
    if (burst.links) {
        let from = Math.min(...burst.msgs.map(m => m.l));
        for (const m of all.filter(x => x.l).sort((a, b) => b.l - a.l)) {
            if (m.l < from - ANTISPAM_LINK_WINDOW_MS) break;
            spam.add(m);
            from = Math.min(from, m.l);
        }
    }
    return [...spam];
}

async function _deleteMessage(client, channelId, messageId) {
    try {
        const ch = await client.channels.fetch(channelId);
        await ch.messages.delete(messageId);
        return true;
    } catch (err) {
        if (err.code === 10008) return true; // already gone (ban purge or repost got it first)
        console.warn(`[Antispam] Could not delete message ${messageId} in ${channelId}: ${err.message}`);
        return false;
    }
}

/** Delete spam messages ({ c, m }) and the bot's own reposts of them. */
async function _deleteSpam(client, spam) {
    let deleted = 0;
    for (const m of spam) if (await _deleteMessage(client, m.c, m.m)) deleted++;
    for (const r of findReposts(spam.map(m => m.m))) {
        await _deleteMessage(client, r.channelId, r.messageId);
        // A thread started on the repost (article text, extra media) has its id.
        const thread = await client.channels.fetch(r.messageId).catch(() => null);
        if (thread?.isThread?.()) await thread.delete().catch(err => console.warn('[Antispam] Could not delete a repost thread:', err.message));
    }
    return deleted;
}

/**
 * Modlog report. Owner 2026-12-15: moderation alerts reach the ADMIN role and
 * the server OWNER; the spammer is tagged in #general when timed out (below).
 * @param {object} [guild] - the guild, for the owner mention
 */
async function _postModlog(client, content, pingAdmins, guild) {
    try {
        const ch = await client.channels.fetch(MODLOG_CHANNEL_ID);
        const ownerPing = guild && guild.ownerId ? `<@${guild.ownerId}> ` : '';
        await ch.send({
            content: (pingAdmins && ADMIN_ROLE_ID ? `<@&${ADMIN_ROLE_ID}> ` : '') + ownerPing + content,
            allowedMentions: {
                roles: pingAdmins && ADMIN_ROLE_ID ? [ADMIN_ROLE_ID] : [],
                users: guild && guild.ownerId ? [guild.ownerId] : [],
            },
        });
    } catch (err) {
        console.warn('[Antispam] modlog post failed:', err.message);
    }
}

async function _banAndPurge(client, message, entry, why, burst) {
    const user = message.author;
    const spam = _spamMessages(entry, burst);
    markSpamSources(spam.map(m => m.m)); // stops reposts that are still downloading
    let banned = false;
    let banError = null;
    try {
        await message.guild.members.ban(user.id, { deleteMessageSeconds: BAN_DELETE_SECONDS, reason: `Antispam: ${why}`.slice(0, 500) });
        banned = true;
    } catch (err) {
        banError = err.message;
        console.error(`[Antispam] Ban failed for ${user.tag} (${user.id}):`, err.message);
    }
    const deleted = await _deleteSpam(client, spam);
    const total = spam.length;
    console.log(`[Antispam] ${banned ? 'BANNED' : 'BAN FAILED'} ${user.tag} (${user.id}) — ${why}; messages removed ${deleted}/${total}.`);
    if (banned) {
        await _postModlog(client,
            `🚫 **Antispam ban** ${user.tag} (<@${user.id}>, \`${user.id}\`)\n` +
            `Reason: ${why}\n` +
            `Joined <t:${Math.floor((entry.joinedAt || Date.now()) / 1000)}:R>. Messages removed: ${deleted}/${total}.\n` +
            _quote((message.content || '') + _attachmentNote(message)), true, message.guild);
    } else {
        await _postModlog(client,
            `⚠️ **Antispam: ban FAILED** for ${user.tag} (<@${user.id}>, \`${user.id}\`)\n` +
            `Reason: ${why}\nError: ${banError}\n` +
            `The bot needs the **Ban Members** permission (role above the target). ` +
            `Retrying every ${Math.round(PENDING_RETRY_MS / 60000)} min for up to 24 h, then abandoning.`, true, message.guild);
    }
    return { ok: banned, error: banError, deleted, total };
}

async function _timeoutAndPurge(client, message, entry, why, burst) {
    const user = message.author;
    const spam = _spamMessages(entry, burst);
    markSpamSources(spam.map(m => m.m)); // stops reposts that are still downloading

    // Timeout first: nothing new can be posted while the spam is being deleted.
    const member = message.member || await message.guild.members.fetch(user.id).catch(() => null);
    let timedOut = false;
    let timeoutError = null;
    if (member && typeof member.timeout === 'function') {
        try {
            await member.timeout(ANTISPAM_TIMEOUT_DAYS * DAY_MS, `Antispam: ${why}`.slice(0, 500));
            timedOut = true;
            _timedOut.set(_key(message.guild.id, user.id), { from: message.createdTimestamp || 0, to: Date.now() + TIMEOUT_GRACE_MS });
        } catch (err) {
            timeoutError = err.message;
            console.error(`[Antispam] Timeout failed for ${user.tag} (${user.id}):`, err.message);
        }
    } else {
        timeoutError = 'member object unavailable';
    }
    if (!timedOut) {
        // Discord refused the timeout (e.g. the member's role is above the
        // bot's): they can go on, so keep deleting their spam for a while.
        _timedOut.set(_key(message.guild.id, user.id), {
            from: message.createdTimestamp || 0, to: Date.now() + FAILED_TIMEOUT_CLEANUP_MS, keys: new Set(spam.map(m => m.k)),
        });
    }
    const deleted = await _deleteSpam(client, spam);
    const total = spam.length;

    console.log(`[Antispam] ${timedOut ? 'TIMED OUT' : 'TIMEOUT FAILED'} ${user.tag} (${user.id}) — ${why}; messages removed ${deleted}/${total}.`);

    // #general notice (owner spec): spammer caught + messages cleared, tag the
    // user, ask them to fix their security. The reason is the REAL trigger,
    // not a hardcoded channel count.
    try {
        const ch = await client.channels.fetch(GENERAL_CHANNEL_ID);
        await ch.send({
            content:
                `🚨 **Spam caught:** <@${user.id}> — ${why}. ` +
                `Their messages have been cleared and they are timed out for ${ANTISPAM_TIMEOUT_DAYS} days.\n` +
                `<@${user.id}> — if this wasn't you, your Discord account may be compromised: change your password, ` +
                `enable two-factor authentication and review your active sessions, then let a moderator know.` +
                (timedOut ? '' : `\n(Error: ${timeoutError})`),
            allowedMentions: { users: [user.id], roles: [] },
        });
    } catch (err) {
        console.warn('[Antispam] #general post failed:', err.message);
    }
    // Alert the admin role + server owner on every timeout action (owner
    // 2026-12-15: "mentioned spammer if timed out, and admin,owner").
    await _postModlog(client,
        `${timedOut ? '⏱️' : '⚠️'} **Antispam ${timedOut ? 'timeout' : 'timeout FAILED'}** ${user.tag} (<@${user.id}>, \`${user.id}\`)\n` +
        `Reason: ${why}\nMessages removed: ${deleted}/${total}.` +
        (timedOut
            ? ` Timed out for ${ANTISPAM_TIMEOUT_DAYS} days.`
            : `\nError: ${timeoutError}\nRetrying every ${Math.round(PENDING_RETRY_MS / 60000)} min for up to 24 h, then abandoning.`),
        true, message.guild);
    return { ok: timedOut, error: timeoutError, deleted, total };
}

function _pendingRecord(action, why, message, entry, now) {
    return {
        action,
        why,
        since: now,
        expiresAt: now + PENDING_TTL_MS,
        guildId: String(message.guild.id),
        userId: String(message.author.id),
        tag: message.author.tag || message.author.username || String(message.author.id),
        joinedAt: entry.joinedAt || now,
        quote: (message.content || '').slice(0, 700),
        note: _attachmentNote(message),
    };
}

// ---------------------------------------------------------------------------
// Message hook
// ---------------------------------------------------------------------------

const _userChains = new Map(); // serialise per user: a fast spammer must not race the counter
// Users banned a moment ago: their messages already in flight must not cause a
// second ban report through the returning-spammer rule.
const _justBanned = new Map(); // key -> ban time (ms)
const JUST_BANNED_MS = 60 * 1000;
// Members timed out by this process -> { from, to, keys? }: the time between the
// triggering message and the timeout. What they posted in it is the rest of the
// burst, waiting in the queue; it is deleted when its turn comes.
// `keys` is set when the timeout FAILED: then only repeats of the spam and
// messages with links are deleted, until `to`.
const _timedOut = new Map();
const TIMEOUT_GRACE_MS = 2000; // clock difference to Discord
const FAILED_TIMEOUT_CLEANUP_MS = 10 * 60 * 1000;
const LINK_RE = /https?:\/\/\S/i;

/** Tracked messages of one member (bannedContent.js learns from them on a manual ban). */
function getTrackedMessages(guildId, userId) {
    return _load().users[_key(guildId, userId)]?.msgs || [];
}

/**
 * messageCreate hook. Returns true when the author was banned or timed out
 * (the caller must stop processing the message — it has been deleted).
 */
function handleAntispamMessage(client, message) {
    if (!ANTISPAM_ENABLED) return Promise.resolve(false);
    if (!message.guild || message.author?.bot || message.webhookId) return Promise.resolve(false);
    const key = _key(message.guild.id, message.author.id);
    const prev = _userChains.get(key) || Promise.resolve();
    const next = prev.then(() => _processMessage(client, message, key)).catch(err => {
        console.error('[Antispam] processing error:', err);
        return false;
    });
    _userChains.set(key, next);
    next.finally(() => { if (_userChains.get(key) === next) _userChains.delete(key); });
    return next;
}

async function _processMessage(client, message, key) {
    const st = _load();
    const now = Date.now();

    const cut = _timedOut.get(key);
    const sentAt = message.createdTimestamp || now;
    if (cut && sentAt >= cut.from && sentAt <= cut.to &&
        (!cut.keys || cut.keys.has(messageKey(message)) || LINK_RE.test(message.content || ''))) {
        const late = [{ c: message.channel.id, m: message.id }];
        markSpamSources([message.id]);
        const n = await _deleteSpam(client, late);
        console.log(`[Antispam] Rest of the burst from ${message.author.tag} (${message.author.id}): message ${message.id} ${n ? 'removed' : 'NOT removed'}.`);
        return true;
    }

    let entry = st.users[key];
    if (!entry) {
        entry = st.users[key] = {
            joinedAt: message.member?.joinedTimestamp || now,
            msgs: [],
            updatedAt: now,
        };
    }

    // Already banned, or still inside an active timeout: ignore (Discord
    // rejects their messages anyway; this also covers catch-up replays).
    if (entry.status === 'banned') return false;
    if (entry.timedOutUntil && entry.timedOutUntil > now) return false;

    if (_isExemptMember(message.member)) {
        delete st.users[key]; // exempt users are not remembered
        _save();
        return false;
    }

    // Prune tracked message ids older than Discord's 7-day purge window.
    entry.msgs = (entry.msgs || []).filter(m => m.t >= now - TRACK_RETENTION_MS);
    let tracked = null;
    if (isTrackable(message) && !entry.msgs.some(m => m.m === message.id)) {
        tracked = { k: messageKey(message), c: message.channel.id, m: message.id, t: now, e: mentionsEveryone(message) };
        if (LINK_RE.test(message.content || '')) tracked.l = message.createdTimestamp || now;
        entry.msgs.push(tracked);
    }
    entry.updatedAt = now;
    _save();

    // Returning-spammer rule. Only a new member's message waits for the image
    // download; for everybody else the fingerprint is stored in the background
    // (a moderator may ban them later). The CURRENT join date counts, so a
    // spammer who left and rejoined is new again.
    if (tracked) {
        const pendingFp = bannedContent.fingerprint(client, message).then((fp) => {
            tracked.f = fp;
            _save();
            return fp;
        });
        const memberSince = message.member?.joinedTimestamp || entry.joinedAt || now;
        const handled = entry.pending || now - (_justBanned.get(key) || 0) < JUST_BANNED_MS;
        if (!handled && now - memberSince < ANTISPAM_NEWBIE_DAYS * DAY_MS) {
            const match = bannedContent.findMatch(await pendingFp);
            if (match) {
                const why = `${bannedContent.describeMatch(match)} (joined ${Math.floor((now - memberSince) / DAY_MS)}d ago)`;
                const res = await _banAndPurge(client, message, { ...entry, joinedAt: memberSince }, why, { key: tracked.k });
                if (res.ok) {
                    _justBanned.set(key, Date.now());
                    delete st.users[key];
                } else {
                    entry.pending = _pendingRecord('ban', why, message, entry, now);
                }
                _save();
                return true;
            }
        }
    }

    // Deterministic triggers first (free, instant), then the decision-gated
    // fast triggers (owner 2026-12-15: decision API for faster reaction).
    let burst = findDuplicateBurst(entry.msgs, now);
    let gated = false;
    if (!burst) {
        burst = findRapidDuplicateBurst(entry.msgs, now);
        if (burst) burst.windowMs = ANTISPAM_DUP_WINDOW_MS;
    }
    // Only a new link message can complete a link spread.
    if (!burst && tracked?.l) burst = findLinkSpread(entry.msgs);
    if (!burst) {
        burst = findMentionBurst(entry.msgs, now);
        if (burst) { burst.windowMs = ANTISPAM_MENTION_WINDOW_MS; gated = true; }
    }
    if (!burst) {
        burst = findFastDuplicateBurst(entry.msgs, now);
        if (burst) { burst.windowMs = FAST_DUP_WINDOW_MS; gated = true; }
    }
    if (!burst) return false;

    // Owner 2026-12-15 (#4): @everyone bursts across MORE THAN the channel
    // threshold go through the decision model — "ban if matches", no certainty
    // no action. Plain duplicate bursts (and single-channel @everyone bursts,
    // which the mention rule does not cover) stay deterministic.
    if (!gated && !burst.links && burst.channels && burst.channels.size > ANTISPAM_CHANNEL_THRESHOLD) {
        const winStart = now - (burst.windowMs || ANTISPAM_WINDOW_MS);
        if ((entry.msgs || []).some(m => m.k === burst.key && m.e && m.t >= winStart)) gated = true;
    }

    // Decision-gated triggers need the model's verdict; no certainty, no action.
    // The cooldown caps the metered calls (owner: "think about downsides in cost").
    if (gated) {
        const text = _stripMentions(message.content || '').trim() ||
            (attachmentSig(message) ? '[attachments]' : '');
        const decision = await classifySpamBurst(text, burst.count || burst.channels.size, burst.channels.size);
        if (!decision) return false; // model unreachable → leave the message alone
        // The cooldown is only charged for a real verdict, so a model outage
        // does not silence moderation for the whole cooldown window.
        if (entry.lastDecisionAt && now - entry.lastDecisionAt < DECISION_COOLDOWN_MS) return false;
        entry.lastDecisionAt = now;
        _save();
        if (!decision.spam) {
            console.log(`[Antispam] Burst but the decision model says not spam: ${decision.reason || '(no reason)'} — leaving alone.`);
            return false;
        }
    }

    const joinedAt = entry.joinedAt || message.member?.joinedTimestamp || now;
    const tenureDays = Math.floor((now - joinedAt) / DAY_MS);
    const windowMin = Math.round((burst.windowMs || ANTISPAM_WINDOW_MS) / 60000);
    const head = burst.links
        ? `${burst.count} messages with links in ${burst.channels.size} channels within ${ANTISPAM_LINK_WINDOW_MS / 1000}s`
        : burst.count === undefined
            ? `same message posted in ${burst.channels.size} channel(s) within ${windowMin}m`
            : `same message posted ${burst.count}x within ${windowMin}m` + (burst.similar ? ' (similar messages)' : '');
    const why = head +
        (tenureDays < ANTISPAM_NEWBIE_DAYS
            ? ` (joined ${tenureDays}d ago)`
            : ` (joined <t:${Math.floor(joinedAt / 1000)}:R>)`);

    if (tenureDays < ANTISPAM_NEWBIE_DAYS) {
        // Fresh account → ban + purge.
        const res = await _banAndPurge(client, message, entry, why, burst);
        if (res.ok) {
            _justBanned.set(key, Date.now());
            bannedContent.learn((burst.msgs || entry.msgs.filter(m => m.k === burst.key)).map(m => m.f),
                { userId: message.author.id, tag: message.author.tag }, { shortText: true });
            delete st.users[key]; // processing finished — the entity is not remembered
        } else {
            entry.pending = _pendingRecord('ban', why, message, entry, now);
        }
        entry.updatedAt = now;
        _save();
        return true;
    }

    // Longer tenure → purge + timeout + #general notice.
    const res = await _timeoutAndPurge(client, message, entry, why, burst);
    if (res.ok) {
        delete st.users[key]; // processing finished — the entity is not remembered
    } else {
        entry.pending = _pendingRecord('timeout', why, message, entry, now);
    }
    entry.updatedAt = now;
    _save();
    return true;
}

module.exports = {
    initAntispam,
    handleAntispamMessage,
    getTrackedMessages,
    resumePendingAntispam,
    normalizeContent,
    attachmentSig,
    messageKey,
    isTrackable,
    mentionsEveryone,
    findDuplicateBurst,
    findMentionBurst,
    findRapidDuplicateBurst,
    findFastDuplicateBurst,
    findLinkSpread,
    classifySpamBurst,
    _setDecisionFnForTests,
};
