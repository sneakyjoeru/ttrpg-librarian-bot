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
//
//   A faster second trigger (owner, 2026-12-15): @everyone mentioned 5 times
//   within 5 minutes — Discord rate-limits repeated @everyone pings, so this
//   is a strong spam signal — AND every message in that window is identical.
//   Catches a rapid identical-post storm before the 5-channel / 1-hour bar.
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
// Exempt: bots, webhook messages, members with Administrator/BanMembers or the
// ADMIN/DM role (same exemption list as the newbie scanner).
//
// State: ./data/antispam.json
//   { users: { "<guildId>:<userId>": { joinedAt, msgs: [ { k, c, m, t, e } ],
//     status, timedOutUntil?, bannedAt?, updatedAt } } }
//   k = message key, c = channel id, m = message id, t = timestamp (ms),
//   e = mentioned @everyone.
//   msgs is pruned to ANTISPAM_WINDOW_MS on every message and at init.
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
    ANTISPAM_TIMEOUT_DAYS,
    ANTISPAM_MIN_MESSAGE_LEN,
    MODLOG_CHANNEL_ID,
    GENERAL_CHANNEL_ID,
    ADMIN_ROLE_ID,
    DM_ROLE_ID,
} = require('../config');

const STATE_PATH = path.resolve(process.cwd(), ANTISPAM_STATE_PATH);
const BAN_DELETE_SECONDS = 7 * 24 * 60 * 60; // Discord maximum for ban-time purge
const DAY_MS = 24 * 60 * 60 * 1000;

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

/**
 * Second, faster trigger (owner spec 2026-12-15): @everyone mentioned
 * ANTISPAM_MENTION_COUNT times within ANTISPAM_MENTION_WINDOW_MS — Discord
 * rate-limits repeated @everyone pings, so this is a strong spam signal —
 * AND every message in that window is identical (one shared key). Returns the
 * burst or null. Complements findDuplicateBurst: it catches rapid bursts that
 * stay under the 5-channel / 1-hour bar.
 * @param {{k:string,c:string,m:string,t:number,e:boolean}[]} msgs
 */
function findMentionBurst(msgs, now) {
    const fresh = (msgs || []).filter(m => m.t >= now - ANTISPAM_MENTION_WINDOW_MS);
    const everyone = fresh.filter(m => m.e);
    if (everyone.length < ANTISPAM_MENTION_COUNT) return null;
    const keys = new Set(fresh.map(m => m.k));
    if (keys.size !== 1) return null; // not all identical → not the spam pattern
    return { key: fresh[0].k, count: everyone.length, channels: new Set(fresh.map(m => m.c)) };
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
function initAntispam() {
    if (!ANTISPAM_ENABLED) {
        console.log('[Antispam] Disabled (ANTISPAM_ENABLED=0).');
        return;
    }
    const st = _load();
    const now = Date.now();
    let pruned = 0;
    for (const [k, u] of Object.entries(st.users)) {
        u.msgs = (u.msgs || []).filter(m => m.t >= now - ANTISPAM_WINDOW_MS);
        if (!u.msgs.length && (!u.timedOutUntil || u.timedOutUntil < now)) {
            delete st.users[k];
            pruned++;
        }
    }
    _save();
    console.log(`[Antispam] Active: same message in >${ANTISPAM_CHANNEL_THRESHOLD} channels / ` +
        `${ANTISPAM_WINDOW_MS / 3600000}h, or ${ANTISPAM_DUP_COUNT}x identical / ` +
        `${ANTISPAM_DUP_WINDOW_MS / 60000}m (any channels), or @everyone ${ANTISPAM_MENTION_COUNT}x / ` +
        `${ANTISPAM_MENTION_WINDOW_MS / 60000}m all-identical → ban (<${ANTISPAM_NEWBIE_DAYS}d tenure) or ` +
        `${ANTISPAM_TIMEOUT_DAYS}d timeout + purge; state pruned (${pruned} stale user(s)).`);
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

async function _deleteTracked(client, msgs) {
    let deleted = 0;
    for (const m of msgs) {
        try {
            const ch = await client.channels.fetch(m.c);
            await ch.messages.delete(m.m);
            deleted++;
        } catch (err) {
            if (err.code === 10008) deleted++; // already gone (ban purge got it first)
        }
    }
    return deleted;
}

async function _postModlog(client, content, pingAdmins) {
    try {
        const ch = await client.channels.fetch(MODLOG_CHANNEL_ID);
        await ch.send({
            content: (pingAdmins && ADMIN_ROLE_ID ? `<@&${ADMIN_ROLE_ID}> ` : '') + content,
            allowedMentions: { roles: pingAdmins && ADMIN_ROLE_ID ? [ADMIN_ROLE_ID] : [], users: [] },
        });
    } catch (err) {
        console.warn('[Antispam] modlog post failed:', err.message);
    }
}

async function _banAndPurge(client, message, entry, why) {
    const user = message.author;
    let banned = false;
    let banError = null;
    try {
        await message.guild.members.ban(user.id, { deleteMessageSeconds: BAN_DELETE_SECONDS, reason: `Antispam: ${why}`.slice(0, 500) });
        banned = true;
    } catch (err) {
        banError = err.message;
        console.error(`[Antispam] Ban failed for ${user.tag} (${user.id}):`, err.message);
    }
    const deleted = await _deleteTracked(client, entry.msgs);
    const total = entry.msgs.length;
    console.log(`[Antispam] ${banned ? 'BANNED' : 'BAN FAILED'} ${user.tag} (${user.id}) — ${why}; messages removed ${deleted}/${total}.`);
    await _postModlog(client,
        `🚫 **Antispam ban** ${user.tag} (<@${user.id}>, \`${user.id}\`)\n` +
        `Reason: ${why}\n` +
        `Joined <t:${Math.floor((entry.joinedAt || Date.now()) / 1000)}:R>. Messages removed: ${deleted}/${total}.` +
        (banError ? `\nError: ${banError}` : '') + '\n' +
        _quote((message.content || '') + _attachmentNote(message)), true);
    return banned;
}

async function _timeoutAndPurge(client, message, entry, why) {
    const user = message.author;
    const deleted = await _deleteTracked(client, entry.msgs);
    const total = entry.msgs.length;

    const member = message.member || await message.guild.members.fetch(user.id).catch(() => null);
    let timedOut = false;
    let timeoutError = null;
    if (member && typeof member.timeout === 'function') {
        try {
            await member.timeout(ANTISPAM_TIMEOUT_DAYS * DAY_MS, `Antispam: ${why}`.slice(0, 500));
            timedOut = true;
        } catch (err) {
            timeoutError = err.message;
            console.error(`[Antispam] Timeout failed for ${user.tag} (${user.id}):`, err.message);
        }
    } else {
        timeoutError = 'member object unavailable';
    }

    console.log(`[Antispam] ${timedOut ? 'TIMED OUT' : 'TIMEOUT FAILED'} ${user.tag} (${user.id}) — ${why}; messages removed ${deleted}/${total}.`);

    // #general notice (owner spec): spammer caught + messages cleared, tag the
    // user, ask them to fix their security.
    try {
        const ch = await client.channels.fetch(GENERAL_CHANNEL_ID);
        await ch.send({
            content:
                `🚨 **Spam caught:** <@${user.id}> posted the same message in more than ${ANTISPAM_CHANNEL_THRESHOLD} channels within an hour. ` +
                `Their messages have been cleared and they are timed out for ${ANTISPAM_TIMEOUT_DAYS} days.\n` +
                `<@${user.id}> — if this wasn't you, your Discord account may be compromised: change your password, ` +
                `enable two-factor authentication and review your active sessions, then let a moderator know.`,
            allowedMentions: { users: [user.id], roles: [] },
        });
    } catch (err) {
        console.warn('[Antispam] #general post failed:', err.message);
    }
    return { timedOut, timeoutError, deleted, total };
}

// ---------------------------------------------------------------------------
// Message hook
// ---------------------------------------------------------------------------

const _userChains = new Map(); // serialise per user: a fast spammer must not race the counter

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
        entry.msgs = [];
        entry.status = 'exempt';
        entry.updatedAt = now;
        _save();
        return false;
    }

    if (isTrackable(message) && !entry.msgs.some(m => m.m === message.id)) {
        entry.msgs.push({ k: messageKey(message), c: message.channel.id, m: message.id, t: now, e: mentionsEveryone(message) });
    }
    entry.updatedAt = now;
    _save();

    // Two triggers, evaluated in order; the faster @everyone rate-limit burst
    // is checked too so a rapid identical-post storm is caught before the
    // 5-channel / 1-hour bar is reached.
    const channelBurst = findDuplicateBurst(entry.msgs, now);
    const mentionBurst = channelBurst ? null : findMentionBurst(entry.msgs, now);
    const rapidDupBurst = (channelBurst || mentionBurst) ? null : findRapidDuplicateBurst(entry.msgs, now);
    const burst = channelBurst || mentionBurst || rapidDupBurst;
    if (!burst) return false;

    const user = message.author;
    const joinedAt = entry.joinedAt || message.member?.joinedTimestamp || now;
    const tenureDays = Math.floor((now - joinedAt) / DAY_MS);
    const head = channelBurst
        ? `same message posted in ${channelBurst.channels.size} channels within ${ANTISPAM_WINDOW_MS / 3600000}h`
        : mentionBurst
            ? `@everyone mentioned ${mentionBurst.count}x within ${ANTISPAM_MENTION_WINDOW_MS / 60000}m and all messages identical (rate-limit spam signal)`
            : `same message posted ${rapidDupBurst.count}x within ${ANTISPAM_DUP_WINDOW_MS / 60000}m (rapid duplicate burst)`;
    const why = head +
        (tenureDays < ANTISPAM_NEWBIE_DAYS
            ? ` (joined ${tenureDays}d ago)`
            : ` (joined <t:${Math.floor(joinedAt / 1000)}:R>)`);

    if (tenureDays < ANTISPAM_NEWBIE_DAYS) {
        // Fresh account → ban + purge.
        entry.status = 'banned';
        entry.bannedAt = now;
        _save();
        await _banAndPurge(client, message, entry, why);
        entry.msgs = [];
        _save();
        return true;
    }

    // Longer tenure → purge + timeout + #general notice.
    entry.status = 'timedout';
    entry.timedOutUntil = now + ANTISPAM_TIMEOUT_DAYS * DAY_MS;
    _save();
    await _timeoutAndPurge(client, message, entry, why);
    entry.msgs = [];
    _save();
    return true;
}

module.exports = {
    initAntispam,
    handleAntispamMessage,
    normalizeContent,
    attachmentSig,
    messageKey,
    isTrackable,
    mentionsEveryone,
    findDuplicateBurst,
    findMentionBurst,
    findRapidDuplicateBurst,
};
