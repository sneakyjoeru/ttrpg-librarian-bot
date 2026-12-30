// Test: returning-spammer rule (owner spec 2026-12-30) and the "one message
// with many links is never spam" rule.
//
// Offline. Run: node tests/test_banned_content.js
// The real-image part needs ffmpeg and is skipped without it.
'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test_token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bannedcontent-'));
const cwd = process.cwd();
process.chdir(tmp);
const { AuditLogEvent } = require('discord.js');
const cfg = require(path.join(__dirname, '..', 'src', 'config'));
const antispam = require(path.join(__dirname, '..', 'src', 'services', 'antispam'));
const bc = require(path.join(__dirname, '..', 'src', 'services', 'bannedContent'));

const DAY = 24 * 60 * 60 * 1000;
const G = cfg.SERVER_ID;
let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`  \u2713 ${name}`); passed++; }
    catch (e) { console.log(`  \u2717 ${name}: ${e.message}`); failed++; }
}

const world = { bans: [], timeouts: [], modlog: [], deleted: [], members: {}, users: {} };
const guild = {
    id: G,
    members: { ban: async (uid, opts) => { world.bans.push({ uid, opts }); }, fetch: async (uid) => world.members[uid] || null },
};
const client = {
    channels: { fetch: async (id) => ({ messages: { delete: async (mid) => { world.deleted.push(mid); } }, send: async (p) => { if (id === cfg.MODLOG_CHANNEL_ID) world.modlog.push(p); } }) },
    users: { fetch: async (id) => world.users[id] || null },
    rest: { post: async (_r, { body }) => ({ refreshed_urls: body.attachment_urls.map(u => ({ original: u, refreshed: u })) }) },
};
function join(uid, daysAgo, admin = false) {
    world.members[uid] = {
        id: uid, joinedTimestamp: Date.now() - daysAgo * DAY, permissions: { has: () => admin }, roles: { cache: new Map() },
        timeout: async () => { world.timeouts.push(uid); },
    };
}
let n = 0;
const post = (uid, content, ch = 'c1', attachments = null) => antispam.handleAntispamMessage(client, {
    id: `m${++n}`, content, webhookId: null, author: { id: uid, bot: false, tag: uid, username: uid },
    member: world.members[uid], guild, channel: { id: ch }, attachments,
});
const isBanned = (uid) => world.bans.some(b => b.uid === uid);
const img = (url, name = 'a.png') => [{ url, name, size: 1000 + n, contentType: 'image/png' }];

// Image stub: the "file" is its URL, the hash depends only on ?pic=<hex digit>.
const HASHES = { a: 'f0'.repeat(32), b: '0f'.repeat(32), a2: 'f0'.repeat(31) + 'f1' };
bc._setImageFnsForTests({ download: async (u) => u, hash: async (u) => HASHES[(/pic=(\w+)/.exec(u) || [])[1]] || null });
// Worst case for false bans: a decision model that calls everything spam.
antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'stub', backend: 'test' }));

const MANY_LINKS = 'Parcel locker sizes: S, M, L [1] (https://www.omniva.ee/help/parcel-machine-locker-sizes), ' +
    '[2] (https://madalhind.ee/a.html), [3] (https://www.pakiautomaat24.eu/pakisuurused/) [1] (https://madalhind.ee/a.html) ' +
    '[1] (https://www.ekspresskuller.ee/blog/suurused), [2] (https://madalhind.ee/a.html)';
const CDN = 'https://cdn.discordapp.com/attachments/111/222/attachment.gif';
const AD = 'Hey @everyone! Sorry for the post. I am a freelance digital artist and I create character designs, party portraits and ' +
    'monster illustrations. I am opening a few emergency commission slots, feel free to reach out!';

(async () => {
    console.log('many links in one message');
    await test('member of 5 months: no action', async () => {
        join('old', 150);
        assert.strictEqual(await post('old', MANY_LINKS), false);
    });
    await test('new member: no action', async () => {
        join('new', 0);
        assert.strictEqual(await post('new', MANY_LINKS), false);
    });
    await test('several DIFFERENT link messages in a row: no action', async () => {
        for (let i = 0; i < 8; i++) assert.strictEqual(await post('new', `https://example.com/${i} https://example.org/${i} https://example.net/${i}`), false);
        assert.strictEqual(world.bans.length + world.timeouts.length, 0);
    });
    await test('the SAME message repeated is still caught', async () => {
        join('rep', 0);
        await post('rep', 'JOIN MY SERVER free codes'); await post('rep', 'JOIN MY SERVER free codes', 'c2');
        assert.strictEqual(await post('rep', 'JOIN MY SERVER free codes', 'c3'), true);
        assert.ok(isBanned('rep'));
    });

    console.log('different links spread over channels (3 channels / 10 s)');
    const T0 = Date.now();
    const at = (uid, content, ch, sec) => antispam.handleAntispamMessage(client, {
        id: `m${++n}`, content, createdTimestamp: T0 + sec * 1000, webhookId: null,
        author: { id: uid, bot: false, tag: uid, username: uid }, member: world.members[uid], guild, channel: { id: ch }, attachments: null,
    });
    await test('new member: 3 different link messages in 3 channels → ban', async () => {
        join('sp1', 0);
        assert.strictEqual(await at('sp1', 'look https://a.example/1', 'x1', 0), false);
        assert.strictEqual(await at('sp1', 'wow https://b.example/2', 'x2', 4), false);
        assert.strictEqual(await at('sp1', 'nice https://c.example/3', 'x3', 9), true);
        assert.ok(isBanned('sp1'));
        assert.ok(world.bans.at(-1).opts.reason.includes('3 messages with links in 3 channels within 10s'));
    });
    await test('older member: same pattern → timeout, not a ban; only the burst is deleted', async () => {
        join('sp2', 150);
        world.deleted.length = 0;
        await at('sp2', 'my normal chat with https://ok.example/', 'x9', -600);
        await at('sp2', 'look https://a.example/1', 'x1', 0);
        await at('sp2', 'wow https://b.example/2', 'x2', 1);
        assert.strictEqual(await at('sp2', 'nice https://c.example/3', 'x3', 2), true);
        assert.ok(world.timeouts.includes('sp2') && !isBanned('sp2'));
        assert.strictEqual(world.deleted.length, 3);
    });
    await test('slower than 10 s, only 2 channels, or without links: no action', async () => {
        join('ok1', 0);
        for (let i = 0; i < 5; i++) assert.strictEqual(await at('ok1', `see https://a.example/${i}`, `x${i}`, i * 6), false);
        join('ok2', 0);
        for (let i = 0; i < 6; i++) assert.strictEqual(await at('ok2', `see https://a.example/${i}`, `x${i % 2}`, i), false);
        join('ok3', 0);
        for (let i = 0; i < 4; i++) assert.strictEqual(await at('ok3', `plain message number ${i}`, `x${i}`, i), false);
    });

    console.log('returning spammer');
    await test('text banned by the bot: a new member posting it once is banned', async () => {
        join('rep2', 0);
        assert.strictEqual(await post('rep2', 'join my server FREE codes'), true);
        assert.ok(isBanned('rep2'));
        assert.ok(world.modlog.at(-1).content.includes('same text that got rep banned'));
    });
    world.users.mod = { id: 'mod', bot: false, tag: 'mod' };
    world.users.carl = { id: 'carl', bot: true, tag: 'otherbot' };
    const audit = (action, target, by) => bc.handleAuditEntry(client, { action, targetId: target, executorId: by, target: { tag: target } }, guild, antispam.getTrackedMessages);

    await test('manual ban teaches the file link; new account posting it once is banned', async () => {
        join('nazi', 30);
        assert.strictEqual(await post('nazi', `${CDN}?ex=1&is=2&hm=3&pic=a`), false);
        await new Promise(r => setTimeout(r, 20)); // veterans are fingerprinted in the background
        await audit(AuditLogEvent.MemberBanAdd, 'nazi', 'mod');
        join('nazi2', 0);
        assert.strictEqual(await post('nazi2', `${CDN}?ex=9&is=8&hm=7`), true);
        assert.ok(isBanned('nazi2'));
    });
    await test('same picture re-uploaded under another name is banned', async () => {
        join('nazi3', 1);
        assert.strictEqual(await post('nazi3', '', 'c1', img('https://cdn.discordapp.com/attachments/9/9/x.png?pic=a2', 'x.png')), true);
        assert.ok(isBanned('nazi3'));
    });
    await test('a different picture is left alone', async () => {
        assert.strictEqual(await post('new', '', 'c1', img('https://cdn.discordapp.com/attachments/8/8/y.png?pic=b', 'y.png')), false);
    });
    await test('member of 5 months and admins are not touched', async () => {
        assert.strictEqual(await post('old', CDN), false);
        join('boss', 0, true);
        assert.strictEqual(await post('boss', CDN), false);
    });
    await test('ad text: slightly edited copy matches, a normal message does not', async () => {
        bc.learn([await bc.fingerprint(client, { content: AD })], { userId: 'artist', tag: 'artist' });
        join('artist2', 0);
        assert.strictEqual(await post('artist2', 'Hi! I draw as a hobby and would like to join a party for a few sessions, feel free to reach out!'), false);
        assert.strictEqual(await post('artist2', AD.replace('Hey', 'Hello')), true);
    });
    await test('ordinary links and small talk of a banned member are not learned', async () => {
        join('rude', 30);
        await post('rude', 'https://www.youtube.com/watch?v=abc'); await post('rude', 'hello everyone here');
        const before = bc.count();
        await audit(AuditLogEvent.MemberBanAdd, 'rude', 'mod');
        assert.strictEqual(bc.count(), before);
    });
    await test('a ban by another bot teaches nothing', async () => {
        join('victim', 150);
        await post('victim', 'https://cdn.discordapp.com/attachments/333/444/cat.png?pic=b');
        await new Promise(r => setTimeout(r, 20));
        const before = bc.count();
        await audit(AuditLogEvent.MemberBanAdd, 'victim', 'carl');
        assert.strictEqual(bc.count(), before);
    });
    await test('unban by a moderator forgets the content', async () => {
        await audit(AuditLogEvent.MemberBanRemove, 'nazi', 'mod');
        join('later', 0);
        assert.strictEqual(await post('later', CDN), false);
    });
    await test('state survives on disk', () => {
        const st = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'banned-content.json'), 'utf8'));
        assert.ok(st.entries.some(e => e.userId === 'artist') && !st.entries.some(e => e.userId === 'nazi'));
    });

    console.log('real image hashing (ffmpeg)');
    const ff = (args) => spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status === 0;
    if (!ff(['-f', 'lavfi', '-i', 'mandelbrot=size=512x512', '-frames:v', '1', 'p.png'])) {
        console.log('  - skipped: no ffmpeg');
    } else {
        ff(['-i', 'p.png', '-vf', 'scale=300:300', '-q:v', '12', 'p.jpg']);
        ff(['-i', 'p.png', 'p.gif']);
        ff(['-f', 'lavfi', '-i', 'testsrc=size=512x512', '-frames:v', '1', 'q.png']);
        ff(['-f', 'lavfi', '-i', 'color=white:size=512x512', '-frames:v', '1', 'w.png']);
        const h = async (f) => bc.hashImage(fs.readFileSync(f));
        await test('resized JPEG and GIF copies match, another picture does not, blank has no hash', async () => {
            const p = await h('p.png');
            const dj = bc.hashDistance(p, await h('p.jpg')), dg = bc.hashDistance(p, await h('p.gif')), dq = bc.hashDistance(p, await h('q.png'));
            console.log(`    distance: jpeg ${dj}, gif ${dg}, other ${dq}`);
            assert.ok(dj <= 20 && dg <= 20 && dq > 60);
            assert.strictEqual(await h('w.png'), null);
        });
    }

    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n=== ${passed}/${passed + failed} passed ===`);
    process.exit(failed === 0 ? 0 : 1);
})();
