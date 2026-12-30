// Test: antispam cross-channel duplicate-message rule (owner spec 2026-12-15).
// Covers: message identity (text + attachments), the 1-hour window, the >4
// channel threshold, the fresh-joiner ban branch and the longer-tenure
// timeout + #general branch, exemptions, re-dispatch dedup and state.
//
// Offline. Run: node tests/test_antispam.js
//   or inside the container: docker exec librarian-bot node tests/test_antispam.js
'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test_token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antispam-'));
const cwd = process.cwd();
process.chdir(tmp); // state file goes to <tmp>/data/antispam.json
const cfg = require(path.join(__dirname, '..', 'src', 'config'));
const antispam = require(path.join(__dirname, '..', 'src', 'services', 'antispam'));

const DAY = 24 * 60 * 60 * 1000;
let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`  \u2713 ${name}`); passed++; }
    catch (e) { console.log(`  \u2717 ${name}: ${e.message}`); failed++; }
}

// --- fake Discord -----------------------------------------------------------
const G = cfg.SERVER_ID;
function makeWorld() {
    const world = { bans: [], timeouts: [], deleted: [], modlog: [], general: [], members: {} };
    const channel = (id) => ({
        id,
        messages: { delete: async (mid) => { world.deleted.push({ ch: id, mid }); } },
        send: async (payload) => {
            if (id === cfg.MODLOG_CHANNEL_ID) world.modlog.push(payload);
            else world.general.push(payload);
        },
    });
    world.client = { channels: { fetch: async (id) => channel(id) } };
    world.guild = {
        id: G,
        members: {
            ban: async (uid, opts) => { world.bans.push({ uid, opts }); },
            fetch: async (uid) => world.members[uid] || null,
        },
    };
    world.join = (uid, joinedTs, opts = {}) => {
        const m = {
            id: uid,
            joinedTimestamp: joinedTs,
            permissions: { has: () => !!opts.admin },
            roles: { cache: new Map() },
            timeout: async (ms, reason) => { world.timeouts.push({ uid, ms, reason }); },
        };
        world.members[uid] = m;
        return m;
    };
    let n = 0;
    world.msg = (uid, content, channelId, attachments) => ({
        id: `m${++n}`, content, url: `https://discord.com/x/${n}`, webhookId: null,
        author: { id: uid, bot: false, tag: `user${uid}`, username: `user${uid}` },
        member: world.members[uid] || null,
        guild: world.guild,
        channel: { id: channelId || 'c1' },
        attachments: attachments || null,
    });
    return world;
}

const IMG = [{ name: 'bonus.png', size: 12345, contentType: 'image/png' }];

// Decision-model stub: @everyone bursts and the 2-min fast trigger are
// decision-gated (owner 2026-12-15). Default = unreachable (null → no action),
// so deterministic tests stay deterministic; tests that need a verdict set it
// locally and reset it afterwards.
antispam._setDecisionFnForTests(async () => null);

(async () => {
    console.log('message identity');
    await test('normalizeContent lower-cases and collapses whitespace', () => {
        assert.strictEqual(antispam.normalizeContent('Hello   World!'), 'hello world!');
        assert.strictEqual(antispam.normalizeContent('  a\tb\n c '), 'a b c');
    });
    await test('attachmentSig is order-independent over name:size:type', () => {
        const a = antispam.attachmentSig({ attachments: [{ name: 'x.png', size: 5, contentType: 'image/png' }, { name: 'y.png', size: 6, contentType: 'image/png' }] });
        const b = antispam.attachmentSig({ attachments: [{ name: 'y.png', size: 6, contentType: 'image/png' }, { name: 'x.png', size: 5, contentType: 'image/png' }] });
        assert.strictEqual(a, b);
        assert.strictEqual(antispam.attachmentSig({ attachments: null }), '');
        assert.strictEqual(antispam.attachmentSig({ attachments: [] }), '');
    });
    await test('messageKey separates text and attachments', () => {
        const k1 = antispam.messageKey({ content: '@everyone', attachments: IMG });
        const k2 = antispam.messageKey({ content: '@everyone', attachments: IMG });
        const k3 = antispam.messageKey({ content: '@everyone', attachments: [{ name: 'other.png', size: 999, contentType: 'image/png' }] });
        const k4 = antispam.messageKey({ content: '@HERE', attachments: IMG });
        assert.strictEqual(k1, k2);
        assert.notStrictEqual(k1, k3, 'different attachment set is a different message');
        assert.notStrictEqual(k1, k4, 'different text is a different message');
    });
    await test('isTrackable: attachments always, short text never', () => {
        assert.strictEqual(antispam.isTrackable({ content: '', attachments: IMG }), true);
        assert.strictEqual(antispam.isTrackable({ content: 'ok', attachments: null }), false);
        assert.strictEqual(antispam.isTrackable({ content: 'hello there', attachments: null }), true);
    });

    console.log('window + threshold (pure)');
    const now = Date.now();
    await test('4 channels in window → no burst', () => {
        const msgs = ['c1', 'c2', 'c3', 'c4'].map((c, i) => ({ k: 'K', c, m: `m${i}`, t: now - i * 1000 }));
        assert.strictEqual(antispam.findDuplicateBurst(msgs, now), null);
    });
    await test('5 channels in window → burst', () => {
        const msgs = ['c1', 'c2', 'c3', 'c4', 'c5'].map((c, i) => ({ k: 'K', c, m: `m${i}`, t: now - i * 1000 }));
        const b = antispam.findDuplicateBurst(msgs, now);
        assert.ok(b && b.key === 'K' && b.channels.size === 5);
    });
    await test('same message twice in one channel counts once', () => {
        const msgs = [
            { k: 'K', c: 'c1', m: 'm1', t: now }, { k: 'K', c: 'c1', m: 'm2', t: now - 10 },
            { k: 'K', c: 'c2', m: 'm3', t: now - 20 }, { k: 'K', c: 'c3', m: 'm4', t: now - 30 },
            { k: 'K', c: 'c4', m: 'm5', t: now - 40 },
        ];
        assert.strictEqual(antispam.findDuplicateBurst(msgs, now), null, '4 distinct channels');
    });
    await test('entries older than the window are pruned', () => {
        const msgs = [
            { k: 'K', c: 'c1', m: 'm1', t: now - 2 * 3600 * 1000 }, // stale
            { k: 'K', c: 'c2', m: 'm2', t: now - 1000 },
            { k: 'K', c: 'c3', m: 'm3', t: now - 2000 },
            { k: 'K', c: 'c4', m: 'm4', t: now - 3000 },
            { k: 'K', c: 'c5', m: 'm5', t: now - 4000 },
        ];
        assert.strictEqual(antispam.findDuplicateBurst(msgs, now), null, 'only 4 fresh channels remain');
    });

    console.log('message flow');
    await test('decision says NOT spam → no action even on an @everyone burst', async () => {
        antispam._setDecisionFnForTests(async () => ({ spam: false, reason: 'normal chat', backend: 'test' }));
        const wns = makeWorld();
        wns.join('ns', Date.now());
        let r = false;
        for (let i = 1; i <= 6; i++) r = await antispam.handleAntispamMessage(wns.client, wns.msg('ns', '@everyone look at this', `c${i}`));
        assert.strictEqual(r, false, 'no action while the decision model denies spam');
        assert.strictEqual(wns.bans.length, 0);
        assert.strictEqual(wns.timeouts.length, 0);
        antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'test stub', backend: 'test' }));
    });
    await test('decision model unreachable (null) → no action', async () => {
        antispam._setDecisionFnForTests(async () => null);
        const wnd = makeWorld();
        wnd.join('nd', Date.now());
        let r = false;
        for (let i = 1; i <= 6; i++) r = await antispam.handleAntispamMessage(wnd.client, wnd.msg('nd', '@everyone look at this', `c${i}`));
        assert.strictEqual(r, false, 'no certainty, no action');
        assert.strictEqual(wnd.bans.length, 0);
    });
    // Fresh joiner, identical TEXT across 5 channels → ban.
    const w1 = makeWorld();
    w1.join('fresh', Date.now());
    await test('fresh joiner: 4 identical → no action', async () => {
        for (let i = 1; i <= 4; i++) assert.strictEqual(await antispam.handleAntispamMessage(w1.client, w1.msg('fresh', 'JOIN MY SERVER free codes', `c${i}`)), false);
        assert.strictEqual(w1.bans.length, 0);
    });
    await test('fresh joiner: 5th identical channel → ban + purge + modlog', async () => {
        assert.strictEqual(await antispam.handleAntispamMessage(w1.client, w1.msg('fresh', 'JOIN MY SERVER free codes', 'c5')), true);
        assert.strictEqual(w1.bans.length, 1);
        assert.strictEqual(w1.bans[0].uid, 'fresh');
        assert.strictEqual(w1.bans[0].opts.deleteMessageSeconds, 604800);
        assert.strictEqual(w1.deleted.length, 5);
        assert.ok(w1.modlog[0].content.startsWith(`<@&${cfg.ADMIN_ROLE_ID}>`), 'modlog pings admins');
    });
    await test('after ban, further messages are ignored', async () => {
        assert.strictEqual(await antispam.handleAntispamMessage(w1.client, w1.msg('fresh', 'JOIN MY SERVER free codes', 'c6')), false);
        assert.strictEqual(w1.bans.length, 1);
    });

    // Fresh joiner, IMAGE-ONLY spam (the production pattern) → ban.
    const w2 = makeWorld();
    w2.join('imgs', Date.now());
    await test('fresh joiner: image-only @everyone spam → decision-confirmed ban on the 3rd identical message', async () => {
        antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'test stub', backend: 'test' }));
        let r = false;
        for (let i = 1; i <= 3; i++) r = await antispam.handleAntispamMessage(w2.client, w2.msg('imgs', '@everyone', `c${i}`, IMG));
        antispam._setDecisionFnForTests(async () => null);
        assert.strictEqual(r, true);
        assert.strictEqual(w2.bans.length, 1);
        assert.strictEqual(w2.deleted.length, 3);
    });

    // "@everyone tagged multiple times" — the production pattern, text-only.
    // Decision-gated: the verdict lands on the 3rd identical message (the
    // 2-min fast trigger), so the ban is near-instant, not after 5 channels.
    const w9 = makeWorld();
    w9.join('atall', Date.now());
    await test('fresh joiner: @everyone text-only → decision-confirmed ban on the 3rd (instant)', async () => {
        antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'test stub', backend: 'test' }));
        let r = false;
        for (let i = 1; i <= 3; i++) r = await antispam.handleAntispamMessage(w9.client, w9.msg('atall', '@everyone', `c${i}`));
        antispam._setDecisionFnForTests(async () => null);
        assert.strictEqual(r, true, 'triggers on the 3rd message, no delay');
        assert.strictEqual(w9.bans.length, 1);
    });
    const w10 = makeWorld();
    w10.join('atallvet', Date.now() - 8 * DAY);
    await test('veteran: @everyone text-only → decision-confirmed timeout on the 3rd', async () => {
        antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'test stub', backend: 'test' }));
        let r = false;
        for (let i = 1; i <= 3; i++) r = await antispam.handleAntispamMessage(w10.client, w10.msg('atallvet', '@everyone', `c${i}`));
        antispam._setDecisionFnForTests(async () => null);
        assert.strictEqual(r, true);
        assert.strictEqual(w10.bans.length, 0);
        assert.strictEqual(w10.timeouts.length, 1);
    });

    console.log('@everyone rate-limit trigger (pure)');
    const t5 = Date.now();
    await test('5 @everyone in 5m across >4 channels, all identical → burst', () => {
        const msgs = [0, 1, 2, 3, 4].map(i => ({ k: 'K', c: `c${i}`, m: `m${i}`, t: t5 - i * 1000, e: true }));
        const b = antispam.findMentionBurst(msgs, t5);
        assert.ok(b && b.count === 5 && b.channels.size === 5);
    });
    await test('@everyone burst in <=4 channels → no burst (owner: more than 4 channels)', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: `c${i}`, m: `m${i}`, t: t5 - i * 1000, e: true }));
        assert.strictEqual(antispam.findMentionBurst(msgs, t5), null);
    });
    await test('@everyone burst with similar (not identical) texts → burst, similar=true', () => {
        const msgs = [
            { k: 'check my new art@everyone', c: 'c1', m: 'm1', t: t5, e: true },
            { k: 'check my new artwork@everyone', c: 'c2', m: 'm2', t: t5 - 1000, e: true },
            { k: 'check my new drawings@everyone', c: 'c3', m: 'm3', t: t5 - 2000, e: true },
            { k: 'check my new art pieces@everyone', c: 'c4', m: 'm4', t: t5 - 3000, e: true },
            { k: 'check my new art shop@everyone', c: 'c5', m: 'm5', t: t5 - 4000, e: true },
        ];
        const b = antispam.findMentionBurst(msgs, t5);
        assert.ok(b && b.similar === true, 'similar texts still count');
    });
    await test('fast duplicate: 3 identical in 2m → burst', () => {
        const msgs = [0, 1, 2].map(i => ({ k: 'K', c: `c${i % 2}`, m: `m${i}`, t: t5 - i * 1000, e: false }));
        const b = antispam.findFastDuplicateBurst(msgs, t5);
        assert.ok(b && b.count === 3);
        const spread = [0, 1, 2].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t5 - i * 3 * 60 * 1000, e: false }));
        assert.strictEqual(antispam.findFastDuplicateBurst(spread, t5), null, '3 min apart is outside the 2m window');
    });
    await test('4 @everyone in 5m → no burst', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t5 - i * 1000, e: true }));
        assert.strictEqual(antispam.findMentionBurst(msgs, t5), null);
    });
    await test('5 @everyone but one differs → no burst (not all identical)', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t5 - i * 1000, e: true }));
        msgs.push({ k: 'OTHER', c: 'c1', m: 'm4', t: t5, e: true });
        assert.strictEqual(antispam.findMentionBurst(msgs, t5), null);
    });
    await test('5 @everyone but one older than 5m → no burst', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t5 - i * 1000, e: true }));
        msgs.push({ k: 'K', c: 'c1', m: 'm4', t: t5 - 6 * 60 * 1000, e: true }); // stale
        assert.strictEqual(antispam.findMentionBurst(msgs, t5), null);
    });
    await test('5 identical but NO @everyone → no burst', () => {
        const msgs = [0, 1, 2, 3, 4].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t5 - i * 1000, e: false }));
        assert.strictEqual(antispam.findMentionBurst(msgs, t5), null);
    });

    console.log('rapid duplicate trigger (pure)');
    const t6 = Date.now();
    await test('5 identical in 5m (one channel) → burst', () => {
        const msgs = [0, 1, 2, 3, 4].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t6 - i * 1000, e: false }));
        const b = antispam.findRapidDuplicateBurst(msgs, t6);
        assert.ok(b && b.count === 5);
    });
    await test('4 identical in 5m → no burst', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t6 - i * 1000, e: false }));
        assert.strictEqual(antispam.findRapidDuplicateBurst(msgs, t6), null);
    });
    await test('5 identical but one older than 5m → no burst', () => {
        const msgs = [0, 1, 2, 3].map(i => ({ k: 'K', c: 'c1', m: `m${i}`, t: t6 - i * 1000, e: false }));
        msgs.push({ k: 'K', c: 'c1', m: 'm4', t: t6 - 6 * 60 * 1000, e: false }); // stale
        assert.strictEqual(antispam.findRapidDuplicateBurst(msgs, t6), null);
    });
    await test('5 different messages in 5m → no burst', () => {
        const msgs = [0, 1, 2, 3, 4].map(i => ({ k: `K${i}`, c: 'c1', m: `m${i}`, t: t6 - i * 1000, e: false }));
        assert.strictEqual(antispam.findRapidDuplicateBurst(msgs, t6), null);
    });

    // Single channel: the channel trigger can't fire, the mention trigger must.
    const w11 = makeWorld();
    w11.join('rapid', Date.now());
    await test('fresh joiner: 5 identical @everyone in ONE channel within 5m → ban (mention trigger)', async () => {
        let r = false;
        for (let i = 1; i <= 5; i++) r = await antispam.handleAntispamMessage(w11.client, w11.msg('rapid', '@everyone', 'c1'));
        assert.strictEqual(r, true, 'single channel, mention trigger fires on the 5th');
        assert.strictEqual(w11.bans.length, 1);
    });
    const w12 = makeWorld();
    w12.join('rapidvet', Date.now() - 8 * DAY);
    await test('veteran: 5 identical @everyone in ONE channel → timeout (mention trigger)', async () => {
        let r = false;
        for (let i = 1; i <= 5; i++) r = await antispam.handleAntispamMessage(w12.client, w12.msg('rapidvet', '@everyone', 'c1'));
        assert.strictEqual(r, true);
        assert.strictEqual(w12.bans.length, 0);
        assert.strictEqual(w12.timeouts.length, 1);
    });

    // Rapid-duplicate trigger: 5 identical in ONE channel, no @everyone,
    // under the 5-channel bar — the channel trigger can't fire, so the
    // 5-minute duplicate count must catch it.
    const w11b = makeWorld();
    w11b.join('dupstorm', Date.now());
    await test('fresh joiner: 5 identical in ONE channel within 5m → ban (rapid duplicate trigger)', async () => {
        let r = false;
        for (let i = 1; i <= 5; i++) r = await antispam.handleAntispamMessage(w11b.client, w11b.msg('dupstorm', 'STORM join my other server', 'c1'));
        assert.strictEqual(r, true, '5 identical in 5m triggers without @everyone or 5 channels');
        assert.strictEqual(w11b.bans.length, 1);
    });
    const w12b = makeWorld();
    w12b.join('dupstormvet', Date.now() - 8 * DAY);
    await test('veteran: 5 identical in ONE channel within 5m → timeout (rapid duplicate trigger)', async () => {
        let r = false;
        for (let i = 1; i <= 5; i++) r = await antispam.handleAntispamMessage(w12b.client, w12b.msg('dupstormvet', 'JOIN MY SERVER free codes', 'c1'));
        assert.strictEqual(r, true);
        assert.strictEqual(w12b.bans.length, 0);
        assert.strictEqual(w12b.timeouts.length, 1);
    });

    // Longer tenure → timeout + purge + #general, no ban.
    const w3 = makeWorld();
    w3.join('vet', Date.now() - 8 * DAY);
    await test('veteran: 5 identical → timeout(7d) + purge + #general tag, no ban', async () => {
        let r = false;
        for (let i = 1; i <= 5; i++) r = await antispam.handleAntispamMessage(w3.client, w3.msg('vet', 'same ad text here', `c${i}`));
        assert.strictEqual(r, true);
        assert.strictEqual(w3.bans.length, 0, 'veteran is not banned');
        assert.strictEqual(w3.timeouts.length, 1);
        assert.strictEqual(w3.timeouts[0].uid, 'vet');
        assert.strictEqual(w3.timeouts[0].ms, 7 * DAY);
        assert.strictEqual(w3.deleted.length, 5);
        const post = w3.general[w3.general.length - 1];
        assert.ok(post.content.includes('<@vet>'), 'general post tags the user');
        assert.ok(post.content.includes('Spam caught'), 'general post announces the catch');
        assert.ok(post.content.includes('two-factor'), 'general post asks them to fix security');
        assert.deepStrictEqual(post.allowedMentions.users, ['vet']);
    });
    await test('rest of the burst after the timeout is deleted, without a second timeout', async () => {
        const before = w3.deleted.length;
        assert.strictEqual(await antispam.handleAntispamMessage(w3.client, w3.msg('vet', 'same ad text here', 'c6')), true);
        assert.strictEqual(w3.deleted.length, before + 1);
        assert.strictEqual(w3.timeouts.length, 1);
    });

    // No trigger cases.
    const w4 = makeWorld();
    w4.join('calm', Date.now());
    await test('5 DIFFERENT messages across 5 channels → no action', async () => {
        for (let i = 1; i <= 5; i++) assert.strictEqual(await antispam.handleAntispamMessage(w4.client, w4.msg('calm', `message number ${i} about dice`, `c${i}`)), false);
        assert.strictEqual(w4.bans.length, 0);
        assert.strictEqual(w4.timeouts.length, 0);
    });
    const w5 = makeWorld();
    w5.join('short', Date.now());
    await test('short text-only ("ok") across 5 channels → not tracked, no action', async () => {
        for (let i = 1; i <= 5; i++) assert.strictEqual(await antispam.handleAntispamMessage(w5.client, w5.msg('short', 'ok', `c${i}`)), false);
        assert.strictEqual(w5.bans.length, 0);
    });
    const w6 = makeWorld();
    w6.join('boss', Date.now(), { admin: true });
    await test('exempt admin is never actioned', async () => {
        for (let i = 1; i <= 5; i++) assert.strictEqual(await antispam.handleAntispamMessage(w6.client, w6.msg('boss', 'same ad text here', `c${i}`)), false);
        assert.strictEqual(w6.bans.length, 0);
        assert.strictEqual(w6.timeouts.length, 0);
    });
    const w7 = makeWorld();
    w7.join('hook', Date.now());
    await test('webhook + bot messages are ignored', async () => {
        const wm = w7.msg('hook', 'same ad text here', 'c1'); wm.webhookId = 'w1';
        assert.strictEqual(await antispam.handleAntispamMessage(w7.client, wm), false);
        const bm = w7.msg('hook', 'same ad text here', 'c1'); bm.author.bot = true;
        assert.strictEqual(await antispam.handleAntispamMessage(w7.client, bm), false);
        assert.strictEqual(w7.bans.length, 0);
    });

    // Re-dispatch dedup.
    const w8 = makeWorld();
    w8.join('replay', Date.now());
    await test('re-dispatched message id is not double-counted', async () => {
        const m1 = w8.msg('replay', 'dup ad text', 'c1');
        await antispam.handleAntispamMessage(w8.client, m1);
        await antispam.handleAntispamMessage(w8.client, m1); // same object again
        for (let i = 2; i <= 5; i++) await antispam.handleAntispamMessage(w8.client, w8.msg('replay', 'dup ad text', `c${i}`));
        assert.strictEqual(w8.bans.length, 1);
        assert.strictEqual(w8.deleted.length, 5, 'c1 counted once despite two dispatches');
    });

    await test('state: finished actions are not remembered, failed ban keeps a pending record', async () => {
        const st = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'antispam.json'), 'utf8'));
        // A later message starts a fresh tracking entry; what must NOT survive
        // is the banned/timed-out STATUS (owner: "banned entities mustn't be
        // remembered if processing finished").
        const fresh = st.users[`${G}:fresh`];
        assert.ok(!fresh || (fresh.status !== 'banned' && !fresh.pending), 'banned status is not remembered');
        const vet = st.users[`${G}:vet`];
        assert.ok(!vet || (vet.status !== 'timedout' && !vet.pending), 'timed-out status is not remembered');
        // A FAILED ban (missing permission) keeps a pending record for resume.
        const wf = makeWorld();
        wf.guild.members.ban = async () => { const e = new Error('Missing Permissions'); e.code = 50013; throw e; };
        wf.join('nofail', Date.now());
        for (let i = 1; i <= 5; i++) await antispam.handleAntispamMessage(wf.client, wf.msg('nofail', 'NOFAIL join my third server', `c${i}`));
        const st2 = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'antispam.json'), 'utf8'));
        const entry = st2.users[`${G}:nofail`];
        assert.ok(entry && entry.pending, 'failed ban leaves a pending record');
        assert.strictEqual(entry.pending.action, 'ban');
        assert.ok(entry.pending.expiresAt > Date.now(), 'pending window is open');
        // Resume with working permissions finishes the action and forgets it.
        wf.guild.members.ban = async (uid) => { wf.bans.push({ uid }); };
        await antispam.resumePendingAntispam(Object.assign(wf.client, { isReady: () => true, guilds: { cache: new Map([[G, wf.guild]]), fetch: async () => wf.guild } }));
        const st3 = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'antispam.json'), 'utf8'));
        assert.strictEqual(st3.users[`${G}:nofail`], undefined, 'resumed ban is forgotten once finished');
        assert.ok(wf.modlog.some(p => p.content.includes('completed after retry')), 'modlog reports the resumed ban');
    });

    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n=== ${passed}/${passed + failed} passed ===`);
    process.exit(failed === 0 ? 0 : 1);
})();
