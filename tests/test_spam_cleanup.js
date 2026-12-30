// Test: ALL spam messages of a punished member are deleted (owner 2026-12-30):
// every copy, the rest of the burst that arrives during the timeout, and the
// bot's own reposts of spam links. Normal chat stays.
//
// Offline. Run: node tests/test_spam_cleanup.js
'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test_token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spamcleanup-'));
const cwd = process.cwd();
process.chdir(tmp);
const cfg = require(path.join(__dirname, '..', 'src', 'config'));
const antispam = require(path.join(__dirname, '..', 'src', 'services', 'antispam'));
const webhook = require(path.join(__dirname, '..', 'src', 'utils', 'webhook'));
antispam._setDecisionFnForTests(async () => ({ spam: true, reason: 'stub', backend: 'test' }));

const DAY = 24 * 60 * 60 * 1000;
let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`  \u2713 ${name}`); passed++; }
    catch (e) { console.log(`  \u2717 ${name}: ${e.message}`); failed++; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- fake Discord: `visible` holds every message that is still in a channel ---
const visible = new Map();
const order = [];
const modlog = [];
let nextId = 1;
let hookDelay = 0;
const channels = new Map();
const client = { user: { id: 'bot', displayAvatarURL: () => '' }, channels: { fetch: async (id) => channel(id) } };
function channel(id) {
    if (channels.has(id)) return channels.get(id);
    const put = (payload) => {
        const m = { id: `b${nextId++}`, channel: ch, content: payload.content, author: { username: 'x', displayAvatarURL: () => '' } };
        if (id === cfg.MODLOG_CHANNEL_ID) modlog.push(payload.content);
        else if (id !== cfg.GENERAL_CHANNEL_ID) visible.set(m.id, `bot:${payload.content}`);
        return m;
    };
    const del = async (mid) => {
        await sleep(2);
        order.push('delete');
        if (!visible.delete(mid)) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
    };
    const edit = async (mid, o) => {
        if (!visible.has(mid)) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
        visible.set(mid, `bot:${o.content}`);
    };
    const hook = { owner: { id: 'bot' }, send: async (o) => { await sleep(hookDelay); return put(o); }, editMessage: edit, deleteMessage: del, fetchMessage: async () => null };
    const ch = { id, isThread: () => false, messages: { delete: del }, send: async (o) => put(o), fetchWebhooks: async () => ({ find: (f) => [hook].find(f) }) };
    channels.set(id, ch);
    return ch;
}
const guild = { id: cfg.SERVER_ID, members: { ban: async () => { order.push('ban'); }, fetch: async () => null } };
function member(daysAgo) {
    return {
        displayName: 'Old', joinedTimestamp: Date.now() - daysAgo * DAY, permissions: { has: () => false }, roles: { cache: new Map() }, timeouts: 0,
        async timeout() { await sleep(5); this.timeouts++; order.push('timeout'); },
    };
}
function msg(uid, m, content, ch, sentAt) {
    const id = `u${nextId++}`;
    visible.set(id, content);
    return {
        id, content, createdTimestamp: sentAt, webhookId: null, client, guild, member: m, channel: channel(ch), attachments: null,
        author: { id: uid, bot: false, tag: uid, username: uid, displayAvatarURL: () => '' },
    };
}
const run = (m) => antispam.handleAntispamMessage(client, m);
const left = () => [...visible.values()];

(async () => {
    console.error = () => {};
    const T = Date.now() - 20000;

    await test('older member: 6 link messages at once → all 6 deleted, one timeout, chat before and after stays', async () => {
        const m = member(150);
        await run(msg('a', m, 'my normal chat https://ok.example', 'c0', T - 600000));
        const burst = [0, 1, 2, 3, 4, 5].map(i => msg('a', m, `look ${i} https://s.example/${i}`, `c${i}`, T + i * 300));
        const res = await Promise.all(burst.map(run));
        assert.deepStrictEqual(res, [false, false, true, true, true, true]);
        assert.strictEqual(m.timeouts, 1);
        assert.strictEqual(modlog.length, 1);
        assert.ok(modlog[0].includes('Messages removed: 3/3'), modlog[0]);
        assert.strictEqual(order[0], 'timeout', 'timeout comes before the deletions');
        await run(msg('a', m, 'sorry, I was hacked', 'c0', Date.now() + 60000)); // timeout lifted by a moderator
        assert.deepStrictEqual(left(), ['my normal chat https://ok.example', 'sorry, I was hacked']);
    });

    await test('link messages just before the 10 s window belong to the spam too', async () => {
        visible.clear();
        const m = member(150);
        for (const [ch, s] of [['c1', 0], ['c1', 6], ['c2', 12], ['c3', 15]]) await run(msg('b', m, `x${s} https://s.example/${s}`, ch, T + s * 1000));
        assert.strictEqual(m.timeouts, 1);
        assert.deepStrictEqual(left(), []);
    });

    await test('same message repeated: older copies outside the trigger window are deleted too', async () => {
        visible.clear();
        const m = member(150);
        const real = Date.now;
        const base = real();
        Date.now = () => base - 30 * 60000;
        await run(msg('c', m, 'BUY CHEAP GOLD now', 'c1', base - 30 * 60000));
        await run(msg('c', m, 'see you on friday', 'c1', base - 30 * 60000));
        Date.now = real;
        for (let i = 0; i < 3; i++) await run(msg('c', m, 'BUY CHEAP GOLD now', 'c1', base + i));
        assert.strictEqual(m.timeouts, 1);
        assert.deepStrictEqual(left(), ['see you on friday']);
    });

    await test("the bot's own reposts are deleted, finished or still working", async () => {
        visible.clear();
        const m = member(150);
        const [m1, m2, m3] = [1, 2, 3].map(i => msg('d', m, `https://x.com/s/${i}`, `c${i}`, T + i));
        const ok = msg('e', member(150), 'https://x.com/fine', 'c1', T);
        const okPh = await webhook.sendWorkingPlaceholder(client, ok, 'https://x.com/fine');
        await run(m1);
        const p1 = await webhook.sendWorkingPlaceholder(client, m1, m1.content);
        await webhook.updateWorkingPlaceholder(p1, 'finished repost 1', [], true);
        await run(m2);
        const p2 = await webhook.sendWorkingPlaceholder(client, m2, m2.content); // download still running
        assert.ok(left().includes('bot:finished repost 1'));
        assert.strictEqual(await run(m3), true);
        await webhook.updateWorkingPlaceholder(p2, 'late repost 2', [], true);
        await webhook.updateWorkingPlaceholder(p2, 'late repost 2', [], false);
        await webhook.updateWorkingPlaceholder(okPh, 'repost of somebody else', [], true);
        assert.deepStrictEqual(left(), ['https://x.com/fine', 'bot:repost of somebody else']);
    });

    await test('a repost being sent at the moment of the timeout is deleted', async () => {
        visible.clear();
        const m = member(150);
        const [m1, m2, m3] = [1, 2, 3].map(i => msg('f', m, `https://x.com/t/${i}`, `c${i}`, T + i));
        await run(m1);
        hookDelay = 60;
        const sending = webhook.sendWorkingPlaceholder(client, m1, m1.content);
        await run(m2); await run(m3);
        const ph = await sending;
        hookDelay = 0;
        assert.strictEqual(ph.sentMsg, null);
        assert.deepStrictEqual(left(), []);
    });

    await test('new member: ban also removes the reposts', async () => {
        visible.clear();
        const m = member(0);
        const [m1, m2, m3] = [1, 2, 3].map(i => msg('g', m, `https://x.com/u/${i}`, `c${i}`, T + i));
        await run(m1);
        await webhook.sendWorkingPlaceholder(client, m1, m1.content);
        await run(m2);
        assert.strictEqual(await run(m3), true);
        assert.ok(order.includes('ban'));
        assert.deepStrictEqual(left(), []);
    });

    await test('Discord refuses the timeout: spam keeps being deleted, normal chat stays, one report', async () => {
        visible.clear();
        modlog.length = 0;
        const m = member(150);
        m.timeout = async () => { throw new Error('Missing Permissions'); };
        for (let i = 0; i < 3; i++) await run(msg('h', m, `deal https://s.example/${i}`, `c${i}`, T + i));
        for (let i = 3; i < 8; i++) assert.strictEqual(await run(msg('h', m, `deal https://s.example/${i}`, 'c1', Date.now())), true);
        await run(msg('h', m, 'what is happening here?', 'c1', Date.now()));
        assert.deepStrictEqual(left(), ['what is happening here?']);
        assert.strictEqual(modlog.length, 1);
        assert.ok(modlog[0].includes('timeout FAILED'));
    });

    await test('a refused timeout is retried on the 5-minute timer until it works, then never again', async () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'index-librarian.js'), 'utf8');
        assert.ok(/antispam\.initAntispam\(client\)/.test(source), 'the bot passes its client, otherwise no timer starts');
        modlog.length = 0;
        let refuse = true, timeouts = 0;
        const m = member(150);
        m.timeout = async () => { if (refuse) throw new Error('Missing Permissions'); timeouts++; };
        const g = { ...guild, members: { ...guild.members, cache: new Map([['h', m]]) } };
        const live = Object.assign(Object.create(client), { isReady: () => true, guilds: { cache: new Map([[guild.id, g]]), fetch: async () => g } });
        const realSetInterval = global.setInterval;
        let tick = null, every = 0;
        global.setInterval = (fn, ms) => { tick = fn; every = ms; return { unref() {} }; };
        antispam.initAntispam(live); // member "h" is still pending from the test above
        global.setInterval = realSetInterval;
        await sleep(20);
        assert.strictEqual(every, 5 * 60 * 1000);
        assert.strictEqual(timeouts, 0, 'still refused');
        refuse = false; // e.g. the bot role was moved up
        tick(); await sleep(20);
        assert.strictEqual(timeouts, 1);
        assert.ok(modlog.at(-1).includes('timeout completed after retry'));
        tick(); await sleep(20);
        assert.strictEqual(timeouts, 1, 'done once');
    });

    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n=== ${passed}/${passed + failed} passed ===`);
    process.exit(failed === 0 ? 0 : 1);
})();
