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

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
