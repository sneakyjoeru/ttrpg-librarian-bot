// TL;DW (YouTube video summarization) — ported from heyrobot-discord-bot's tldw
// pipeline in messageCreate.js. Fetches the video's transcript via yt-dlp
// (src/services/ytTranscript.js) and summarizes it with the librarian bot's
// existing DeepSeek-primary / Ollama-fallback LLM pipeline (mirrors rag.js).
const axios = require('axios');
const { PermissionFlagsBits } = require('discord.js');
const { getYoutubeTranscript } = require('./ytTranscript');
const { consumeQuota, formatDuration } = require('../utils/quota');
const { isLikelyListVideo, parseListRoster, parseStructuredRows, missingRosterItems, formatStructuredList } = require('../utils/youtubeList');
const {
    OLLAMA_URL,
    OLLAMA_MODEL,
    RAG_OLLAMA_TIMEOUT,
    RAG_TYPING_INTERVAL,
    DM_ROLE_ID,
    ADMIN_ROLE_ID,
    DISCORD_MESSAGE_LIMIT,
    deepseekApiKey,
    DEEPSEEK_API_URL,
    DEEPSEEK_MODEL,
    openrouterApiKey,
    OPENROUTER_API_URL,
    OPENROUTER_MODEL,
    OPENROUTER_MAX_TOKENS,
    OPENROUTER_TIMEOUT_MS
} = require('../config');

const YOUTUBE_LINK_REGEX = /https?:\/\/(?:www\.)?(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i;

// Keywords that, combined with a reply-to-a-message-with-a-link, or a bare
// bot mention with no link of its own, mean "summarize the video" rather than
// a normal RAG question. Mirrors heyrobot-discord-bot's reviewKeywords set.
const TLDW_KEYWORDS = /(?:tl;?dw|tl;?dr|tldw|tldr|пересказ|перескажи|review|обзор|резюме|summary|summarize|содержание|о\s+чём\s+видео|что\s+в\s+видео|what'?s?\s+in\s+(?:the\s+|this\s+)?video|what\s+is\s+this\s+video\s+about|расскажи\s+(?:про\s+)?видео)/i;

const CHUNK_SIZE = 80000; // chars per transcript chunk before we need a map-reduce summary
const THREAD_AUTO_ARCHIVE_MINUTES = 1440;

// === List-video completeness guard (ported from heyrobot-discord-bot) ===
// A ranking video must enumerate every item the author rates. The roster is
// extracted first, the answer is generated one structured row per roster item
// and assembled in code, so no rated item can be dropped silently.
const LIST_SYSTEM_MESSAGE = 'You are Librarian, a TTRPG Discord bot. Answer in English, follow the requested output format exactly and do not add any preamble.';

const LIST_ROSTER_PROMPT = (transcript) => `You are a list analyst. Below is the transcript of a video built around a list or ranking.
Write EVERY item the author rates, in the order they appear in the video. One line = one item — no number, no tier, no description.
An item is the participant's name OR the wording of a rated claim/thesis: if the video rates claims or thesis statements rather than people, write each claim out in full (a phrase of several words is fine).
If the video has no list/ranking (no categories, places or ratings), answer exactly one word: NONE.
Do not invent items that are not in the transcript. Do not skip any item.

Transcript:
${transcript}

Answer:`;

const LIST_ROWS_PROMPT = (transcript, roster) => `You are Librarian. Below is the transcript of a ranking video and the full list of items.
For EACH item write exactly one line in the format:
NAME | TIER | DESCRIPTION
where TIER is one Latin letter S, A, B, C or D (as in the video) and DESCRIPTION is 1-2 sentences (max 30 words): what the item is (a participant or a claim) and how the author rates them.
If the author places someone between two tiers, give the higher tier and add "(between X and Y)" to the description.
Do not skip any item from the list and do not add anything that is not on it. Keep the order of the list.
If the author names no tiers at all, put — in TIER — never invent a tier.
If the author gives numbers for an item (replies, dates, money), include those numbers in the description.

Items: ${roster.join(', ')}

Transcript:
${transcript}

Answer:`;

const LIST_TEXT_PROMPT = (transcript) => `Below is the transcript of a ranking video.
Write ONLY the summary: 2-3 sentences — what the video is about, the criterion the ranking is built on, the author's main point. No list of participants, no intro, no questions.

Transcript:
${transcript}

Summary:`;

// === OpenRouter (GLM 5.3 Flash) answer guard ===
// A reasoning model can spend the whole max_tokens budget before emitting any
// content and can be cut mid-sentence. An empty or cut answer is retried /
// continued, and a still-cut answer throws so the caller falls back to
// DeepSeek instead of shipping half a sentence (ported from heyrobot, 2026-12-01).
const OPENROUTER_MAX_CONTINUATIONS = 2;
const OPENROUTER_CONTINUE_PROMPT = 'Continue the answer exactly where it stopped. Do not repeat what you already wrote, do not start over, no preamble — just the continuation.';

async function postOpenRouter(messages, maxTokens) {
    return axios.post(OPENROUTER_API_URL, {
        model: OPENROUTER_MODEL,
        messages,
        stream: false,
        temperature: 0.3,
        max_tokens: maxTokens
    }, {
        timeout: OPENROUTER_TIMEOUT_MS,
        headers: {
            'Authorization': `Bearer ${openrouterApiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://ttrpg.ee',
            'X-Title': 'TTRPG Librarian Bot'
        }
    });
}

async function queryOpenRouterGuarded(systemMessage, userPrompt) {
    const messages = [
        { role: 'system', content: systemMessage },
        { role: 'user', content: userPrompt }
    ];
    let budget = OPENROUTER_MAX_TOKENS;
    let response = await postOpenRouter(messages, budget);
    let choice = (response.data && response.data.choices && response.data.choices[0]) || {};
    let text = (choice.message && choice.message.content) || '';
    if (!text && choice.finish_reason === 'length' && budget * 2 <= 32768) {
        console.warn(`[YouTube Summary] OpenRouter returned empty content at max_tokens=${budget} — retrying with ${budget * 2}`);
        budget *= 2;
        response = await postOpenRouter(messages, budget);
        choice = (response.data && response.data.choices && response.data.choices[0]) || {};
        text = (choice.message && choice.message.content) || '';
    }
    if (!text) throw new Error(`OpenRouter returned empty response (finish=${choice.finish_reason || 'unknown'})`);
    let finishReason = choice.finish_reason;
    let lastChunk = text;
    let continuation = 0;
    while (finishReason === 'length' && continuation < OPENROUTER_MAX_CONTINUATIONS && text.length < 200000) {
        continuation += 1;
        console.warn(`[YouTube Summary] OpenRouter truncated at max_tokens=${budget} — continuing ${continuation}/${OPENROUTER_MAX_CONTINUATIONS}`);
        messages.push({ role: 'assistant', content: lastChunk });
        messages.push({ role: 'user', content: OPENROUTER_CONTINUE_PROMPT });
        const contResponse = await postOpenRouter(messages, budget);
        const contChoice = (contResponse.data && contResponse.data.choices && contResponse.data.choices[0]) || {};
        const contText = (contChoice.message && contChoice.message.content) || '';
        if (!contText) break;
        text += contText;
        lastChunk = contText;
        finishReason = contChoice.finish_reason;
    }
    if (finishReason === 'length') {
        throw new Error(`OpenRouter answer still truncated after ${continuation} continuation(s) (${text.length} chars)`);
    }
    return text;
}

function extractYoutubeVideoId(text) {
    if (!text) return null;
    const m = text.match(YOUTUBE_LINK_REGEX);
    return m ? m[1] : null;
}

// Resolves the target video id for a mention that may or may not carry its
// own link. Checks (in order): a link in the current message, then — only if
// the user used a TL;DW-style keyword — a link in the message being replied to.
async function resolveYoutubeVideoId(message, query) {
    const directId = extractYoutubeVideoId(message.content);
    if (directId) return directId;

    if (message.reference && message.reference.messageId && TLDW_KEYWORDS.test(query)) {
        try {
            const refMsg = await message.channel.messages.fetch(message.reference.messageId);
            const refId = extractYoutubeVideoId(refMsg.content);
            if (refId) return refId;
        } catch (err) {
            console.warn('[YouTube Summary] Failed to fetch replied-to message:', err.message);
        }
    }

    return null;
}

function splitIntoChunks(text, maxLen) {
    if (text.length <= maxLen) return [text];
    const chunks = [];
    let remaining = text;
    while (remaining.length > 0) {
        if (remaining.length <= maxLen) { chunks.push(remaining); break; }
        let splitAt = remaining.lastIndexOf('\n', maxLen);
        if (splitAt < maxLen * 0.5) splitAt = remaining.lastIndexOf(' ', maxLen);
        if (splitAt < maxLen * 0.3) splitAt = maxLen;
        chunks.push(remaining.substring(0, splitAt));
        remaining = remaining.substring(splitAt).replace(/^\s+/, '');
    }
    return chunks;
}

function buildSystemMessage(userQuestion) {
    return `You are Librarian, a helpful and knowledgeable TTRPG Discord bot.
You have been given the transcript of a YouTube video. Summarize it accurately based ONLY on the transcript content — do not invent details that are not present.
Keep the summary concise and easy to scan (a short overview plus a few key points is enough). Avoid padding or filler.
${userQuestion ? `The user specifically asked: "${userQuestion}" — answer that using the transcript, in addition to (or instead of) a generic summary if it makes more sense.` : ''}
Always write the summary in English, whatever the language of the transcript or of the user's question (owner rule: TL;DW / summaries are English-only).`;
}

function getQuotaDecision(message) {
    const isAdmin = !!(
        message.member &&
        (
            (ADMIN_ROLE_ID && message.member.roles?.cache?.has(ADMIN_ROLE_ID)) ||
            (DM_ROLE_ID && message.member.roles?.cache?.has(DM_ROLE_ID)) ||
            message.member.permissions?.has(PermissionFlagsBits.Administrator)
        )
    );
    return consumeQuota(message.author.id, isAdmin);
}

// quotaDecision is resolved ONCE per summarization request (not per chunk) —
// a multi-chunk map-reduce summary must not burn multiple quota slots for
// what the user experiences as a single request.
async function callLLM(systemMessage, userPrompt, quotaDecision) {
    let quotaExhaustedNotice = null;

    // Cloud primary: OpenRouter (GLM 5.3 Flash), the same order the RAG path
    // uses. Empty/cut answers are handled inside the guard; on failure the
    // request falls through to DeepSeek and then the local Ollama.
    if (quotaDecision.allowed && openrouterApiKey) {
        try {
            const answer = await queryOpenRouterGuarded(systemMessage, userPrompt);
            return { answer, quotaExhaustedNotice };
        } catch (openrouterErr) {
            console.warn(`[YouTube Summary] OpenRouter call failed, falling back to DeepSeek: ${openrouterErr.message}`);
        }
    }

    if (quotaDecision.allowed && deepseekApiKey) {
        try {
            const deepseekResponse = await axios.post(DEEPSEEK_API_URL, {
                model: DEEPSEEK_MODEL,
                messages: [
                    { role: 'system', content: systemMessage },
                    { role: 'user', content: userPrompt }
                ],
                stream: false,
                temperature: 0.4
            }, {
                timeout: 30000,
                headers: {
                    'Authorization': `Bearer ${deepseekApiKey}`,
                    'Content-Type': 'application/json'
                }
            });
            return { answer: deepseekResponse.data.choices[0].message.content, quotaExhaustedNotice };
        } catch (deepseekErr) {
            console.warn(`[YouTube Summary] DeepSeek call failed, falling back to local Ollama: ${deepseekErr.message}`);
        }
    } else if (!quotaDecision.allowed && quotaDecision.used >= quotaDecision.limit) {
        const inMs = Math.max(0, (quotaDecision.resetAt || 0) - Date.now());
        quotaExhaustedNotice = `*The Librarian mutters that the brighter shelves are dim for now — only the local archives are within reach. (Resets in ${formatDuration(inMs)})*`;
    }

    const ollamaResponse = await axios.post(OLLAMA_URL, {
        model: OLLAMA_MODEL,
        system: systemMessage,
        prompt: userPrompt,
        stream: false,
        options: { temperature: 0.4, num_ctx: 32768 }
    }, { timeout: RAG_OLLAMA_TIMEOUT });
    return { answer: ollamaResponse.data.response, quotaExhaustedNotice };
}

async function handleYoutubeSummary(client, message, query, videoId) {
    await message.channel.sendTyping();
    const typingInterval = setInterval(() => {
        message.channel.sendTyping().catch(() => {});
    }, RAG_TYPING_INTERVAL);

    let statusMsg = null;
    try {
        statusMsg = await message.reply('⏳ *Fetching subtitles...*');
    } catch (_) {}

    try {
        let transcript;
        let videoTitle = '';
        try {
            ({ transcript, title: videoTitle } = await getYoutubeTranscript(videoId));
        } catch (transcriptErr) {
            console.error('[YouTube Summary] Transcript fetch failed:', transcriptErr.message);
            clearInterval(typingInterval);
            const failMsg = 'Could not fetch subtitles for this video (none available, or the download failed).';
            if (statusMsg) await statusMsg.edit(failMsg).catch(() => {});
            else await message.reply(failMsg).catch(() => {});
            return;
        }

        if (!transcript || transcript.length < 50) {
            clearInterval(typingInterval);
            const failMsg = 'The subtitles for this video are missing or too short to summarize.';
            if (statusMsg) await statusMsg.edit(failMsg).catch(() => {});
            else await message.reply(failMsg).catch(() => {});
            return;
        }

        if (transcript.length > 500000) transcript = transcript.substring(0, 500000);

        if (statusMsg) await statusMsg.edit('⏳ *Summarizing...*').catch(() => {});

        const userQuestion = query.replace(YOUTUBE_LINK_REGEX, '').trim();
        const systemMessage = buildSystemMessage(userQuestion);
        const quotaDecision = getQuotaDecision(message);

        let answer;
        let listNotice = null;
        let listTldr = null;

        // Ranking videos: deterministic list path (roster -> one row per item ->
        // assembled in code) so no rated item is dropped.
        if (transcript.length <= CHUNK_SIZE && isLikelyListVideo(transcript)) {
            try {
                if (statusMsg) await statusMsg.edit('⏳ *Checking the full list...*').catch(() => {});
                const rosterRes = await callLLM(LIST_SYSTEM_MESSAGE, LIST_ROSTER_PROMPT(transcript), quotaDecision);
                listNotice = rosterRes.quotaExhaustedNotice || listNotice;
                const roster = parseListRoster(rosterRes.answer || '');
                if (roster.length) {
                    const rowsRes = await callLLM(LIST_SYSTEM_MESSAGE, LIST_ROWS_PROMPT(transcript, roster), quotaDecision);
                    listNotice = rowsRes.quotaExhaustedNotice || listNotice;
                    let rows = parseStructuredRows(rowsRes.answer || '', roster);
                    let missing = missingRosterItems(roster, rows);
                    if (missing.length) {
                        console.log(`[YouTube Summary] structured pass missed ${missing.length}/${roster.length}: ${missing.join(', ')} — retrying`);
                        const retryRes = await callLLM(LIST_SYSTEM_MESSAGE, LIST_ROWS_PROMPT(transcript, missing), quotaDecision);
                        rows = rows.concat(parseStructuredRows(retryRes.answer || '', roster));
                        const seen = new Set();
                        rows = rows.filter(row => (seen.has(row.name) ? false : (seen.add(row.name), true)));
                        missing = missingRosterItems(roster, rows);
                    }
                    if (missing.length) console.warn(`[YouTube Summary] list still missing: ${missing.join(', ')}`);
                    if (statusMsg) await statusMsg.edit('⏳ *Writing the summary...*').catch(() => {});
                    const textRes = await callLLM(LIST_SYSTEM_MESSAGE, LIST_TEXT_PROMPT(transcript), quotaDecision);
                    listNotice = textRes.quotaExhaustedNotice || listNotice;
                    // Owner spec (heyrobot 2026-12-05, ports 94c9dd7/7fd77d6):
                    // the full list goes first, the TLDR lands as the LAST
                    // message in the thread.
                    listTldr = (textRes.answer || '').trim();
                    answer = formatStructuredList('', rows);
                    console.log(`[YouTube Summary] list path: ${rows.length}/${roster.length} rows, ${answer.length} chars`);
                }
            } catch (listErr) {
                console.warn(`[YouTube Summary] list path failed, using the plain summary: ${listErr.message}`);
                answer = null;
            }
        }
        if (answer && listNotice) answer = `${listNotice}\n\n${answer}`;

        if (!answer && transcript.length > CHUNK_SIZE) {
            const chunks = splitIntoChunks(transcript, CHUNK_SIZE);
            const partialSummaries = [];
            for (let i = 0; i < chunks.length; i++) {
                if (statusMsg) await statusMsg.edit(`⏳ *Analyzing part ${i + 1}/${chunks.length}...*`).catch(() => {});
                const chunkPrompt = `Video transcript (part ${i + 1}/${chunks.length}):\n${chunks[i]}\n\nSummarize this part concisely.`;
                const { answer: partial } = await callLLM(systemMessage, chunkPrompt, quotaDecision);
                partialSummaries.push(partial);
            }
            if (statusMsg) await statusMsg.edit('⏳ *Combining parts...*').catch(() => {});
            const combinePrompt = `Here are summaries of consecutive parts of the same video transcript:\n\n${partialSummaries.map((s, i) => `Part ${i + 1}: ${s}`).join('\n\n')}\n\nCombine these into a single coherent summary of the whole video.${userQuestion ? ` The user specifically asked: "${userQuestion}" — make sure to address that.` : ''}`;
            const { answer: combined, quotaExhaustedNotice } = await callLLM(systemMessage, combinePrompt, quotaDecision);
            answer = quotaExhaustedNotice ? `${quotaExhaustedNotice}\n\n${combined}` : combined;
        } else if (!answer) {
            const userPrompt = `Video transcript:\n${transcript}\n\nProvide the summary.`;
            const { answer: single, quotaExhaustedNotice } = await callLLM(systemMessage, userPrompt, quotaDecision);
            answer = quotaExhaustedNotice ? `${quotaExhaustedNotice}\n\n${single}` : single;
        }

        clearInterval(typingInterval);

        const chunks = splitIntoChunks(answer, DISCORD_MESSAGE_LIMIT - 50);
        if (statusMsg && !message.channel.isThread()) {
            try {
                const displayTitle = videoTitle || `YouTube video ${videoId}`;
                await statusMsg.edit(`📺 **TL;DW:** ${displayTitle} — see thread below.`);
                const thread = await statusMsg.startThread({
                    name: `📺 ${displayTitle}`.substring(0, 100),
                    autoArchiveDuration: THREAD_AUTO_ARCHIVE_MINUTES
                });
                // Discord auto-joins the replied-to user to a thread started on
                // the reply; drop them so they aren't pinged by every chunk.
                await thread.members.remove(message.author.id).catch(() => {});
                // Link first (embed suppressed) so /process inside the thread can find it.
                await thread.send(`<https://www.youtube.com/watch?v=${videoId}>`);
                for (const chunk of chunks) {
                    await thread.send(chunk);
                }
                // The TLDR lands LAST in the thread (owner spec 2026-12-05).
                if (listTldr) await thread.send(`**TLDR:** ${listTldr}`).catch(() => {});
                return;
            } catch (threadErr) {
                console.warn('[YouTube Summary] Thread post failed, falling back to plain messages:', threadErr.message);
            }
        }

        if (statusMsg) {
            await statusMsg.edit(chunks[0]).catch(() => {});
        } else {
            await message.reply(chunks[0]).catch(() => {});
        }
        for (let i = 1; i < chunks.length; i++) {
            await message.channel.send(chunks[i]).catch(() => {});
        }
        if (listTldr) await message.channel.send(`**TLDR:** ${listTldr}`).catch(() => {});
    } catch (err) {
        clearInterval(typingInterval);
        console.error('[YouTube Summary] Pipeline error:', err);
        const failMsg = '*Failed to summarize this video.*';
        if (statusMsg) await statusMsg.edit(failMsg).catch(() => {});
        else await message.reply(failMsg).catch(() => {});
    }
}

module.exports = {
    YOUTUBE_LINK_REGEX,
    TLDW_KEYWORDS,
    extractYoutubeVideoId,
    resolveYoutubeVideoId,
    handleYoutubeSummary
};
