'use strict';
/**
 * Unit tests for src/utils/youtubeList.js — the list-video completeness guard
 * ported from heyrobot-discord-bot. No network, no LLM.
 * Run: node tests/test_youtube_list.js
 *
 * Regressions covered:
 *   * GLM 5.3 Flash answers the structured pass in markdown tables and
 *     em-dash lines, not only "NAME | TIER | DESCRIPTION";
 *   * a video without tiers makes the model write "—" — those rows must be
 *     kept as tier X instead of being dropped (0/3 rows on 2026-12-01).
 */
const assert = require('assert');
const {
    isLikelyListVideo,
    parseListRoster,
    parseStructuredRows,
    missingRosterItems,
    formatStructuredList,
} = require('../src/utils/youtubeList');

let passed = 0;
function t(name, fn) {
    try { fn(); passed++; console.log(`  ok - ${name}`); }
    catch (e) { console.error(`  FAIL - ${name}`); console.error(e); process.exitCode = 1; }
}

const ROSTER = ['Ilya Yashin', 'Lyubov Sobol', 'Maksim Kats', 'Ekaterina Shulman'];

console.log('isLikelyListVideo');

t('detects a ranking transcript', () => {
    assert.strictEqual(isLikelyListVideo('Today I am ranking every D&D monster in a tier list'), true);
});

t('detects a "top N" transcript', () => {
    assert.strictEqual(isLikelyListVideo('Here are my top 10 TTRPG systems of the year'), true);
});

t('detects a Russian ranking transcript (auto-captions from the 2026-12-01 video)', () => {
    assert.strictEqual(isLikelyListVideo('мы распределили их по категориям по числу подписчиков и сравнили конверсию каждого подхода'), true);
});

t('does not flag an ordinary session recap', () => {
    assert.strictEqual(isLikelyListVideo('Last night the party burned down the tavern and fled the city'), false);
});

console.log('parseListRoster');

t('parses numbered and bulleted names, drops NONE and tier notes', () => {
    const raw = ['1. Ilya Yashin', '- Lyubov Sobol', '• Maksim Kats (A-tier)', 'NONE'].join('\n');
    assert.deepStrictEqual(parseListRoster(raw), ['Ilya Yashin', 'Lyubov Sobol', 'Maksim Kats']);
});

t('returns an empty roster for NONE', () => {
    assert.deepStrictEqual(parseListRoster('NONE'), []);
});

t('keeps multi-word claim items (heyrobot 42f07f0 port; videos AHR2RdtW2yk / 4ui9kF2Ys-4)', () => {
    // Claim/thesis videos rate full phrases, not person names: the old
    // 4-word / 80-char cap dropped 9 of the 14 claims the model enumerated,
    // so the structured list posted only a fraction of the items.
    const raw = [
        'Равные права не устраняют различия между полами',
        'Зависть к пенису',
        'Женщины более нарциссичны и сильнее нуждаются быть любимыми, чем любить самим',
        'Комплекс Мадонны-блудницы',
        'Препятствие усиливает желание',
        'Сексуальное удовлетворение в браке падает через три-пять лет, женщины страдают сильнее',
        'Женская этика и чувство справедливости менее безличны и более основаны на чувствах',
        'Жена должна сделать мужа своим ребёнком',
        'Второй брак лучше первого',
        'Женщины около 30 психически ригидны и неизменны',
        'У женщин слабее социальные интересы',
        'Мазохизм — истинно женская черта',
        'Женщины мало внесли в открытия и изобретения',
        'Женщины враждебны цивилизации',
    ].join('\n');
    const roster = parseListRoster(raw);
    assert.strictEqual(roster.length, 14);
    assert.ok(roster.includes('Мазохизм — истинно женская черта'));
    assert.ok(roster.includes('Женщины более нарциссичны и сильнее нуждаются быть любимыми, чем любить самим'));
    assert.ok(roster.includes('Равные права не устраняют различия между полами'));
});

console.log('parseStructuredRows');

t('parses rows and folds a misspelled name back to the roster spelling', () => {
    const raw = [
        '1. Ilya Yashin | B | human rights activist.',
        'Lyubov Sobol | A | lawyer.',
        'Maksim Kats | A | blogger.',
        'Ekaterina Shulmann | S | expert.',
        'Unknown Person | C | not on the list.',
    ].join('\n');
    assert.deepStrictEqual(parseStructuredRows(raw, ROSTER), [
        { name: 'Ilya Yashin', tier: 'B', desc: 'human rights activist.' },
        { name: 'Lyubov Sobol', tier: 'A', desc: 'lawyer.' },
        { name: 'Maksim Kats', tier: 'A', desc: 'blogger.' },
        { name: 'Ekaterina Shulman', tier: 'S', desc: 'expert.' },
    ]);
});

t('parses a markdown table (header + separator rows are skipped)', () => {
    const raw = [
        '| Participant | Tier | Description |',
        '|---|---|---|',
        '| Ilya Yashin | B | activist. |',
        '| **Lyubov Sobol** | **A** | lawyer. |',
    ].join('\n');
    assert.deepStrictEqual(parseStructuredRows(raw, ROSTER), [
        { name: 'Ilya Yashin', tier: 'B', desc: 'activist.' },
        { name: 'Lyubov Sobol', tier: 'A', desc: 'lawyer.' },
    ]);
});

t('parses bold em-dash lines and "(tier)" lines (GLM 5.3 Flash shapes)', () => {
    const raw = [
        '1. Ilya Yashin — B — activist.',
        '**Lyubov Sobol** — **A** — lawyer.',
        'Ekaterina Shulman (S) — expert.',
    ].join('\n');
    assert.deepStrictEqual(parseStructuredRows(raw, ROSTER), [
        { name: 'Ilya Yashin', tier: 'B', desc: 'activist.' },
        { name: 'Lyubov Sobol', tier: 'A', desc: 'lawyer.' },
        { name: 'Ekaterina Shulman', tier: 'S', desc: 'expert.' },
    ]);
});

t('parses a table with a leading number column and skips the header row', () => {
    const raw = [
        'NAME | TIER | DESCRIPTION',
        '| # | Participant | Tier | Description |',
        '| 1 | Maksim Kats | A | blogger. |',
    ].join('\n');
    assert.deepStrictEqual(parseStructuredRows(raw, ROSTER), [
        { name: 'Maksim Kats', tier: 'A', desc: 'blogger.' },
    ]);
});

t('keeps rows whose tier the video never states ("—") as tier X instead of dropping them', () => {
    const raw = [
        '**Note:** the author never names tiers.',
        '',
        'Ilya Yashin | — | 17 replies, 2 dates.',
        'Lyubov Sobol | – | 12 replies, 2 dates.',
        'Maksim Kats | B | 33 replies, 6 dates.',
    ].join('\n');
    assert.deepStrictEqual(parseStructuredRows(raw, ROSTER), [
        { name: 'Ilya Yashin', tier: 'X', desc: '17 replies, 2 dates.' },
        { name: 'Lyubov Sobol', tier: 'X', desc: '12 replies, 2 dates.' },
        { name: 'Maksim Kats', tier: 'B', desc: '33 replies, 6 dates.' },
    ]);
});

t('reports the roster items that have no row', () => {
    const rows = parseStructuredRows('Ilya Yashin | B | activist.', ROSTER);
    assert.deepStrictEqual(missingRosterItems(ROSTER, rows), ['Lyubov Sobol', 'Maksim Kats', 'Ekaterina Shulman']);
});

console.log('parseStructuredRows — roster collision (librarian #9)');

t('keeps BOTH roster items that share a last-name token', () => {
    // "Sly Flourish" and "The Sly Flourish" both stem to "flouri". The old
    // Map<stem,name> let the second overwrite the first, so one row was
    // unreachable and the other roster item was reported missing forever.
    const roster = ['Sly Flourish', 'The Sly Flourish'];
    const rows = parseStructuredRows([
        'Sly Flourish | A | short-form video.',
        'The Sly Flourish | B | long-form essays.',
    ].join('\n'), roster);
    assert.deepStrictEqual(rows, [
        { name: 'Sly Flourish', tier: 'A', desc: 'short-form video.' },
        { name: 'The Sly Flourish', tier: 'B', desc: 'long-form essays.' },
    ]);
    assert.deepStrictEqual(missingRosterItems(roster, rows), []);
});

t('disambiguates a same-stem collision by full name, not roster order', () => {
    const roster = ['Sly Flourish', 'The Sly Flourish'];
    // The row names "The Sly Flourish" first — it must map to the longer
    // item even though the shorter one is earlier in the roster.
    const rows = parseStructuredRows('The Sly Flourish | S | essays.', roster);
    assert.deepStrictEqual(rows, [
        { name: 'The Sly Flourish', tier: 'S', desc: 'essays.' },
    ]);
});

t('does NOT latch a 5-char fragment onto an unrelated name', () => {
    // Old fallback: normalized.includes(stem.slice(0,5)) let "Bobby's blog"
    // match roster item "Bob". A similarity floor rejects it.
    const rows = parseStructuredRows("Bobby's blog | C | a channel.", ['Bob']);
    assert.deepStrictEqual(rows, []);
});

t('still folds a genuine misspelling via the similarity fallback', () => {
    // "Shulmann" vs roster "Shulman": stems share a prefix, similarity >= 0.5.
    const rows = parseStructuredRows('Ekaterina Shulmann | S | expert.', ROSTER);
    assert.deepStrictEqual(rows, [
        { name: 'Ekaterina Shulman', tier: 'S', desc: 'expert.' },
    ]);
});

console.log('formatStructuredList');

t('orders tiers S->D and numbers every item sequentially', () => {
    const rows = [
        { name: 'Maksim Kats', tier: 'A', desc: 'blogger.' },
        { name: 'Ekaterina Shulman', tier: 'S', desc: 'expert.' },
        { name: 'Ilya Yashin', tier: 'B', desc: 'activist.' },
    ];
    assert.deepStrictEqual(formatStructuredList('Summary.', rows).split('\n'), [
        'VIDEO SUMMARY — Summary.',
        '',
        'FULL LIST',
        'S-tier',
        '1. Ekaterina Shulman — expert.',
        '',
        'A-tier',
        '2. Maksim Kats — blogger.',
        '',
        'B-tier',
        '3. Ilya Yashin — activist.',
    ]);
});

t('labels tierless rows honestly instead of inventing a tier header', () => {
    const rows = [
        { name: 'Ilya Yashin', tier: 'X', desc: '17 replies.' },
        { name: 'Maksim Kats', tier: 'X', desc: '33 replies.' },
    ];
    assert.deepStrictEqual(formatStructuredList('Summary.', rows).split('\n'), [
        'VIDEO SUMMARY — Summary.',
        '',
        'FULL LIST',
        'NO TIERS (the author names none)',
        '1. Ilya Yashin — 17 replies.',
        '2. Maksim Kats — 33 replies.',
    ]);
});

t('omits the summary section when the TLDR is posted separately (TLDR-last layout)', () => {
    const rows = [
        { name: 'Maksim Kats', tier: 'A', desc: 'blogger.' },
        { name: 'Ilya Yashin', tier: 'B', desc: 'activist.' },
    ];
    assert.deepStrictEqual(formatStructuredList('', rows).split('\n'), [
        'FULL LIST',
        'A-tier',
        '1. Maksim Kats — blogger.',
        '',
        'B-tier',
        '2. Ilya Yashin — activist.',
    ]);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
