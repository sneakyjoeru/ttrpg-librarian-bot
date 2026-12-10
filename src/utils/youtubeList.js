'use strict';
// === YouTube list-video completeness helpers (Librarian) ===
//
// Ported from heyrobot-discord-bot/src/utils/youtubeList.js (2026-12-01, after
// the GLM 5.3 Flash hardening there). Same idea: the roster is extracted from
// the transcript first, the answer is generated one structured row per roster
// item, and the message is assembled in code — so a rated item cannot be
// silently dropped by the model.
//
// Two shapes matter in practice with GLM 5.3 Flash:
//   * rows come back as markdown tables / em-dash lines, not only "A | B | C";
//   * the model wisely refuses to invent tiers when the video has none and
//     writes "—" instead — those rows must be kept (tier "X"), not dropped.
//
// Pure functions only — every LLM call stays in src/services/youtubeSummary.js.
// Tests: node tests/test_youtube_list.js

// Strong signals that the transcript belongs to a list/rating video. Kept
// deliberately conservative: a false positive costs a few extra LLM calls,
// a false negative keeps the previous (unchecked) behaviour. Russian stems are
// included because Librarian summarizes non-English videos too (first live
// replay, 2026-12-01: a Russian ranking video missed the guard entirely).
const LIST_VIDEO_RE = /(?:\btop\s*\d+\b|\btier[\s-]?list\b|\branking\b|\brated\b|\brates\b|\btier\b|best of|worst of|list of|тирлист|тир[-\s]?лист|рейтинг|топ[-\s]?\d|список|категор(?:ия|ии|ию|ий)|место в рейтинге)/i;

// Latin/Cyrillic look-alike tier letters (models mix Cyrillic А/В/С with A/B/C).
const TIER_LOOKALIKE = {
    'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'Р': 'P', 'Т': 'T', 'Х': 'X',
    'а': 'A', 'в': 'B', 'с': 'C', 'е': 'E', 'к': 'K', 'м': 'M', 'н': 'H', 'р': 'P', 'т': 'T', 'х': 'X'
};

const ROW_LABEL_RE = /^(?:name|item|participant|tier|description|описание|имя|тир|участник|пункт)\s*[:|–—-]\s*/i;
const ROW_HEADER_RE = /^(?:name|item|participant|tier|description|имя|тир|участник|пункт)$/i;
const TABLE_SEPARATOR_RE = /^\|?[\s:|-]+\|?$/;

function isLikelyListVideo(transcript) {
    if (!transcript || typeof transcript !== 'string') return false;
    return LIST_VIDEO_RE.test(transcript);
}

function normalizeName(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Surname/name token used for comparison. Hyphenated surnames are kept whole
// ("Kara-Murza" -> "karamurza") and the stem is shortened so case endings
// still match.
function nameStem(name) {
    const raw = String(name || '').trim();
    const lastToken = raw.split(/\s+/).filter(Boolean).pop() || '';
    const key = normalizeName(lastToken).replace(/-/g, '');
    if (!key) return '';
    return key.length >= 6 ? key.slice(0, Math.max(5, key.length - 2)) : key;
}

function normalizeTier(letter) {
    const up = String(letter || '').trim();
    if (!up) return '';
    return (TIER_LOOKALIKE[up] || up).toUpperCase();
}

/** Parse the roster call output into a clean array of names/titles. */
function parseListRoster(raw) {
    const out = [];
    const seen = new Set();
    for (const line of String(raw || '').split(/\r?\n/)) {
        let text = line.trim()
            .replace(/^\s*(?:[-*•·–—]|\d+[.)])\s*/, '')
            .trim();
        if (!text) continue;
        if (/^(?:none|нет|ничего нет|n\/a|—|-)$/i.test(text)) continue;
        text = text.replace(/\s*\([^)]*\)\s*$/, '').trim();
        if (text.length < 2 || text.length > 160) continue;
        if (/(?:^|\s)(?:tier|тир|rating|оценка)(?:\s|$)/i.test(text)) continue;
        // Word count skips standalone punctuation tokens ("Мазохизм — черта"
        // is four words, not five). Not every list video is a person tier
        // list: claim/thesis videos rate full phrases, so the cap is generous
        // (ported from heyrobot 42f07f0, 2026-12-08, video AHR2RdtW2yk: the
        // old 4-word cap built for person names dropped 9 of the 14 claims;
        // the same shape hit the Librarian on video 4ui9kF2Ys-4, 2026-12-10,
        // where the roster collapsed to 1/1 rows).
        const words = text.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w));
        if (words.length > 15) continue;
        const key = normalizeName(text);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(text);
        if (out.length >= 30) break;
    }
    return out;
}

/** Split one model line into [name, tier, description] or null. */
function splitStructuredRow(line) {
    let text = String(line || '').trim();
    if (!text) return null;
    text = text.replace(/^>\s*/, '').replace(/\*\*|__|`/g, '').trim();
    if (!text) return null;
    if (text.includes('-') && TABLE_SEPARATOR_RE.test(text)) return null;
    if (text.includes('|')) {
        const cells = text.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
        if (cells.length > 3 && /^\d+[.)]?$/.test(cells[0])) cells.shift();
        if (cells.length >= 3) return cells;
    }
    let m;
    // "**Name** (A) — description" / "Name (B-tier): description".
    m = text.match(/^(.+?)\s*\(\s*([SABCD])(?:\s*[-–—]?\s*tier)?\s*\)\s*[—–\-:]?\s*(.+)$/i);
    if (m) return [m[1], m[2], m[3]];
    // "Name — A — description" / "Name - B-tier - description".
    m = text.match(/^(.+?)\s+[—–-]\s*([SABCD])(?:\s*[-–—]?\s*tier)?\s+[—–-]\s*(.+)$/i);
    if (m) return [m[1], m[2], m[3]];
    return null;
}

/**
 * Parse the structured list call into rows whose names are canonicalised
 * against the roster (auto-caption misspellings are folded back). Unknown
 * names are dropped; duplicate rows are ignored.
 */
function parseStructuredRows(raw, roster) {
    const byStem = new Map();
    for (const name of roster || []) {
        const stem = nameStem(name);
        if (stem) byStem.set(stem, name);
    }
    const rows = [];
    const seen = new Set();
    for (const line of String(raw || '').split(/\r?\n/)) {
        const parts = splitStructuredRow(line);
        if (!parts) continue;
        const name = parts[0]
            .replace(/^\s*\d+[.)]\s*/, '')
            .replace(/^\s*[-*•·–—]\s*/, '')
            .replace(ROW_LABEL_RE, '')
            .trim();
        if (!name || ROW_HEADER_RE.test(name)) continue;
        const tierCell = parts[1].replace(ROW_LABEL_RE, '').trim();
        // Tierless videos: the model writes "—" instead of inventing S/A/B/C/D.
        // Keeping such rows as tier "X" is what lets the deterministic list
        // path run at all.
        const latinTier = (tierCell.match(/[SABCD]/i) || [])[0];
        const normalizedCell = normalizeTier(tierCell);
        const tier = latinTier ? normalizeTier(latinTier) : (['S', 'A', 'B', 'C', 'D'].includes(normalizedCell) ? normalizedCell : 'X');
        const desc = parts.slice(2).join(' | ').replace(ROW_LABEL_RE, '').trim();
        if (!desc) continue;
        let rosterName = byStem.get(nameStem(name));
        if (!rosterName) {
            const normalized = normalizeName(name).replace(/-/g, '');
            for (const [stem, candidate] of byStem) {
                const shortStem = stem.length >= 6 ? stem.slice(0, 5) : stem;
                if (normalized.includes(shortStem)) { rosterName = candidate; break; }
            }
        }
        if (!rosterName || seen.has(rosterName)) continue;
        seen.add(rosterName);
        rows.push({ name: rosterName, tier, desc });
    }
    return rows;
}

/** Roster items that have no row yet, in roster order. */
function missingRosterItems(roster, rows) {
    const have = new Set((rows || []).map(row => row.name));
    return (roster || []).filter(name => !have.has(name));
}

/**
 * Deterministic formatter: title, then one section per tier (S -> A -> B ->
 * C -> D -> tierless), every roster item numbered sequentially inside its
 * section. The rows come from the roster, so an item cannot be dropped.
 */
function formatStructuredList(summary, rows) {
    const order = ['S', 'A', 'B', 'C', 'D', 'E'];
    const byTier = new Map(order.map(tier => [tier, []]));
    for (const row of rows || []) {
        if (!byTier.has(row.tier)) byTier.set(row.tier, []);
        byTier.get(row.tier).push(row);
    }
    const summaryText = String(summary || '').trim();
    // Empty summary = the TLDR is posted as its own LAST message in the
    // thread (owner spec 2026-12-05, heyrobot ports 94c9dd7/7fd77d6) — the
    // list body then starts directly with FULL LIST.
    const lines = summaryText ? [`VIDEO SUMMARY — ${summaryText}`, '', 'FULL LIST'] : ['FULL LIST'];
    let number = 0;
    for (const [tier, items] of byTier) {
        if (!items.length) continue;
        lines.push(tier === 'X' ? 'NO TIERS (the author names none)' : `${tier}-tier`);
        for (const item of items) {
            number += 1;
            lines.push(`${number}. ${item.name} — ${item.desc}`);
        }
        lines.push('');
    }
    return lines.join('\n').trim();
}

module.exports = {
    isLikelyListVideo,
    parseListRoster,
    parseStructuredRows,
    missingRosterItems,
    formatStructuredList,
    // exported for tests
    normalizeName,
    nameStem,
    normalizeTier
};
