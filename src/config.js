const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const fs = require('fs');

// --- CONFIGURATION CONSTANTS ---
const SECRETS_PATH = './secrets_discord.php';
const SERVER_ID = '1294242036492406837';             // The ID of the Discord Guild/Server the bot operates on
const ACTIVE_CATEGORY_ID = '1294261463808217088';     // Category ID where active campaign text channels are created
const ARCHIVED_CATEGORY_ID = '1294261512780906526';   // Category ID where archived campaign channels are stored
const GAME_INVITATIONS_FORUM_ID = '1485408769239421038'; // Forum channel where game invitations are posted as threads; thread owners (OPs) can pin/unpin inside
const DM_ROLE_ID = '1294335928759746560';             // Role ID of Dungeon Masters who have administrative access to game campaigns
const ADMIN_ROLE_ID = '1294255902957764670';           // Role ID of server Administrators; granted the higher-tier DeepSeek quota

const SYSTEM_CHANNEL_ID = '1294333974897885185';      // Channel where Librarian Bot posts its global interactive help message
const SYSTEM_MESSAGE_ID = '1505941250732458166';      // Message ID of the bot's help post in SYSTEM_CHANNEL_ID (edited automatically on restart)
const GENERAL_CHANNEL_ID = '1294242036492406840';     // General chat channel ID (used for posting monthly free 3D printing schedules)
const RULES_MESSAGE_ID = '1302931730411425852';       // Message ID of server rules, referenced in monthly printing posts
const SNEAKYJOE_USER_ID = '221722372145676288';       // Discord User ID of the 3D printing host (sneakyjoe) tagged in print queues
const MODLOG_CHANNEL_ID = '1294336728395550732';      // #modlog — moderation reports (newbie scanner bans), pings ADMIN_ROLE_ID

// --- NEWBIE SCANNER (OPTIONAL FEATURE) ---
// src/services/newbieScanner.js. Watches the first NEWBIE_SCANNER_MAX_MESSAGES
// messages of members who joined after the feature went live; bans + purges a
// newbie who solicits art commissions / money before saying anything that ties
// them to Tallinn/Estonia. OPTIONAL: set env NEWBIE_SCANNER_ENABLED=0 to turn
// it off, or NEWBIE_SCANNER_GUILD_IDS (comma list) to choose servers.
// Enabled by default for ttrpg.ee (SERVER_ID) — owner request 2026-11-19.
const NEWBIE_SCANNER_ENABLED = process.env.NEWBIE_SCANNER_ENABLED !== '0';
const NEWBIE_SCANNER_GUILD_IDS = (process.env.NEWBIE_SCANNER_GUILD_IDS || SERVER_ID)
    .split(',').map(s => s.trim()).filter(Boolean);
const NEWBIE_SCANNER_MAX_MESSAGES = 15;               // first N messages of a newbie are checked
const NEWBIE_SCANNER_STATE_PATH = './data/newbie-scanner.json';

// --- ANTISPAM (cross-channel duplicate-message rule) ---
// src/services/antispam.js (owner spec 2026-12-15). A member who posts the
// SAME message — same normalized text AND same attachment set — in more than
// ANTISPAM_CHANNEL_THRESHOLD distinct channels within ANTISPAM_WINDOW_MS is
// the spambot signature (one ad broadcast across channels, e.g. image-only
// posts tagged @everyone). Joined < ANTISPAM_NEWBIE_DAYS days ago → ban +
// purge; longer tenure → purge + timeout + a #general notice tagging the
// user to secure their account. A faster second trigger: @everyone mentioned
// ANTISPAM_MENTION_COUNT times within ANTISPAM_MENTION_WINDOW_MS (Discord
// rate-limits repeated @everyone pings) while ALL of those messages are
// identical → same action. OPTIONAL: env ANTISPAM_ENABLED=0 turns it off.
const ANTISPAM_ENABLED = process.env.ANTISPAM_ENABLED !== '0';
const ANTISPAM_STATE_PATH = './data/antispam.json';
const ANTISPAM_WINDOW_MS = 60 * 60 * 1000;            // 1-hour sliding window
const ANTISPAM_CHANNEL_THRESHOLD = 4;                 // trigger at MORE THAN this many distinct channels (i.e. 5+)
const ANTISPAM_MENTION_WINDOW_MS = 5 * 60 * 1000;     // 5-minute window for the @everyone rate-limit trigger
const ANTISPAM_MENTION_COUNT = 5;                     // @everyone mentions in that window that confirm spam (when all identical)
const ANTISPAM_DUP_WINDOW_MS = 5 * 60 * 1000;         // 5-minute window for the rapid-duplicate trigger (owner 2026-12-15: "duplicate burst - also within 5m")
const ANTISPAM_DUP_COUNT = 5;                         // identical messages in that window that confirm a rapid-duplicate burst (any channel count)
const ANTISPAM_NEWBIE_DAYS = 7;                       // joined within this many days → ban branch
const ANTISPAM_LINK_WINDOW_MS = 10 * 1000;            // 10-second window for the link-spread trigger (owner 2026-12-30)
const ANTISPAM_LINK_CHANNELS = 3;                     // messages with links in this many distinct channels in that window confirm spam, even when all differ
const ANTISPAM_TIMEOUT_DAYS = 7;                      // timeout length for the longer-tenure branch
const ANTISPAM_MIN_MESSAGE_LEN = 5;                   // text-only messages shorter than this are not tracked (false-positive guard); messages with attachments always are
const BANNED_CONTENT_STATE_PATH = './data/banned-content.json'; // content that got people banned; a new member posting it once is banned (src/services/bannedContent.js)

// Ollama runs as a Docker container on the N150 host. The librarian bot also
// runs in a container and is attached to the shared `ollama_default` network
// (see rebuild-run.sh), so it reaches it by container name, NOT localhost
// (localhost inside a container = the container itself). DeepSeek is the
// PRIMARY model for responses; local Ollama is the quota-exhausted fallback.
// Web search is Brave-only since 2026-11-26 (see src/services/brave.js); the
// SearXNG container was removed.
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://ollama:11434/api/generate';     // API endpoint of local Ollama server (fallback / vision / translation)
const OLLAMA_MODEL = 'qwen2.5:7b';                                  // Local LLM fallback model (shared Ollama daemon with robot joe; 7B fits in 12GB RAM alongside Whisper + OS)

const TIMEZONE = 'Europe/Tallinn';                    // Local timezone used to schedule cron jobs & timestamps
const CRON_SCHEDULE_MONTHLY_MINI = '0 9 1 * *';       // Cron schedule for monthly announcements (1st of every month at 9:00 AM for +-2h randomization)

const EMOJI_ROBOT = '🤖';                             // Reacted emoji on campaign OP posts
const EMOJI_HAND = '✋';                              // Emoji that players click to self-assign campaign player roles

const EMBED_COLOR = 0x2b2d31;                         // Dark gray hex color used for the bot's embed messages

const THREAD_AUTO_ARCHIVE_DURATION_ONE_DAY = 1440;     // Auto-archive threads after 1 day (in minutes)
const THREAD_AUTO_ARCHIVE_DURATION_SEVEN_DAYS = 10080; // Auto-archive threads after 7 days (in minutes)
const DISCORD_START_SNOWFLAKE = '1';                  // Snowflake ID used as a baseline to retrieve the first messages in a channel

const RAG_SEARCH_LIMIT = 5;                           // Number of search results to include in LLM context
const RAG_HISTORY_LIMIT = 100;                        // Number of recent chat history messages to include in LLM context
const RAG_SEARCH_TIMEOUT = 5000;                      // Timeout for meta-search requests (ms)
const RAG_OLLAMA_TIMEOUT = 120000;                    // Timeout for local Ollama server generation (ms)
const RAG_OLLAMA_TIMEOUT_SHORT = 10000;               // Timeout for quick operations (media downloads, fixer fetches)
const RAG_TYPING_INTERVAL = 5000;                      // Typing status keep-alive interval (ms) — shorter = less residual "typing..." after job completes (Discord shows typing for ~8-10s after the last sendTyping call)

// --- PLATFORM HANDLER CONSTANTS (ported from robot-joe, minus translation/transcription) ---
// Used by the Twitter / Facebook / Instagram / article interceptors ported into
// the librarian bot. These mirror robot-joe's values so behaviour is identical.
const PROGRESS_UPDATE_INTERVAL_MS = 3000;              // How often the "working..." placeholder is updated during long jobs
const FILE_SIZE_SAFETY_FACTOR = 0.97;                  // Effective file-limit fraction (leave headroom for Discord multipart overhead)
const DISCORD_FILE_LIMIT_TWITTER = 10 * 1024 * 1024;   // Soft per-file cap for Twitter media (auto-selects lower-bitrate variant)
const DISCORD_FILE_LIMIT_TWITTER_HARD = 150 * 1024 * 1024; // Hard cap — reject files larger than this outright
const DISCORD_MESSAGE_LIMIT = 2000;                    // Discord message text length ceiling
const TWEETS_CACHE_PATH = './tweets_cache.json';       // Persisted seen-tweet IDs for the Twitter scanner (kept for parity; the librarian bot has no scanner cron)

// --- USER QUOTA ---
// While the user has quota, requests are routed to DeepSeek (cloud) first; otherwise
// they fall back to the local Ollama pipeline with quality-check + DeepSeek fallback.
//
// Two tiers:
//   * Regular users — QUOTA_MAX_REQUESTS per QUOTA_WINDOW_HOURS.
//   * Admins (DM_ROLE_ID or guild Administrator) — a separate, larger bucket
//     (QUOTA_ADMIN_MAX_REQUESTS per QUOTA_WINDOW_ADMIN_HOURS). The two buckets
//     are tracked independently per user, so a regular session never
//     interferes with an admin one (and vice versa).
const QUOTA_MAX_REQUESTS = 10;                        // Max DeepSeek-routed requests per regular user per window
const QUOTA_WINDOW_HOURS = 5;                         // Sliding window length for regular users (hours)
const QUOTA_ADMIN_MAX_REQUESTS = 30;                  // Max DeepSeek-routed requests per admin per window
const QUOTA_ADMIN_WINDOW_HOURS = 3;                   // Sliding window length for admins (hours)
const QUOTA_STATE_PATH = './data/quota.json';         // Where the per-user request timestamps are persisted

// --- SYSTEM UPDATES THREAD ---
// On every restart the bot edits the SYSTEM_MESSAGE_ID to refresh the
// "Last updated" timestamp and the [Updates Log thread] link, then posts
// the last SYSTEM_UPDATES_LIMIT git commits into the thread's first
// message (the one the bot itself created — not the thread's OP / system
// message). The thread is locked so nobody, including admins, can post
// in it; only the bot can edit its own message inside the lock.
const SYSTEM_UPDATES_LIMIT = 10;                       // Number of git log entries shown in the thread (was 5 in the legacy main-message body)
const SYSTEM_UPDATES_STATE_PATH = './data/system_state.json'; // Persists { threadId, updatesMessageId } across restarts
const SYSTEM_UPDATES_THREAD_NAME = '📜 Updates Log';   // Display name of the auto-created thread

// Media compression settings
const FFMPEG_TIMEOUT = 180000; // 180s timeout for ffmpeg compression on ARM
// Discord raised the free-tier (Tier 0/1) upload limit to 25MB. The old 10MB
// value was forcing heavy over-compression (a 34MB reel compressed to 7.9MB
// at QP 40 "potato" quality + a 4-rung CQP ladder) when ~24MB was allowed.
const DISCORD_FILE_LIMIT_DEFAULT = 10 * 1024 * 1024; // 10MB default (Tier 0/1) — Discord's guaranteed minimum; 25MB isn't rolled out to all servers yet so 10MB is the safe default. Boosted guilds use 50/100MB via getGuildFileLimit(premiumTier).

// Local iGPU (Intel N100/N150 VAAPI) transcoding settings.
// Only used when the host CPU is detected as one of the supported Intel SoCs
// AND /dev/dri/renderD128 is accessible to the container — otherwise the
// compressor skips this stage and falls through to the network transcoder.
const IGPU_RENDER_NODE = '/dev/dri/renderD128';       // VAAPI render node exposed by the i915 kernel driver
const IGPU_VIDEO_BITRATE_MULTIPLIERS = [0.80, 0.65, 0.50, 0.35]; // Same ladder as the network transcoder
const IGPU_MAX_VIDEO_BITRATE = 4000000;             // 4M ceiling — keeps the bitrate sane on the iGPU
const IGPU_MIN_VIDEO_BITRATE = 150000;              // 150k floor — don't go below this on tiny clips

// === cobalt (self-hosted media resolver) — extra download tier === //
// cobalt (https://github.com/imputnet/cobalt) runs as the `cobalt-api`
// container on the bots host (n150, 192.168.0.99:9000) and is used as an
// ADDITIONAL attempt in the Instagram / Facebook / TikTok chains: one POST /
// with the source URL returns either a direct CDN file or a cobalt tunnel URL.
// Set COBALT_API_URL to an empty string to disable the tier.
const COBALT_API_URL = process.env.COBALT_API_URL !== undefined
    ? process.env.COBALT_API_URL
    : 'http://192.168.0.99:9000/';
// Optional instance api key (`Authorization: Api-Key <key>`); empty = no auth.
const COBALT_API_KEY = process.env.COBALT_API_KEY || '';
// cobalt resolves synchronously, so this covers resolve + file download.
const COBALT_TIMEOUT_MS = parseInt(process.env.COBALT_TIMEOUT_MS || '45000', 10);

const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

// Random, distinct, single-glyph emojis used as voting reactions when a
// scheduling poll produces more than 9 date options (the NUMBER_EMOJIS set
// only covers 10). Discord caps a message at 20 reactions, so 20 is the hard
// ceiling; SCHEDULE_MAX_OPTIONS enforces it.
const RANDOM_EMOJIS = [
    '🍎', '🍌', '🍇', '🍓', '🍑', '🍍', '🥝', '🥥', '🍉', '🥑',
    '⚽', '🏀', '🏈', '🎾', '🎱', '🏓', '🎮', '🎸', '🚀', '⭐'
];

// --- SCHEDULING POLL ---
// `/schedule-poll` parses a free-text spec like "Wednesday Friday 4",
// "Wednesday Friday 18:00-22:00 4" (shared time), or
// "Wed 14:00-16:00 Fri 18:00-22:00 4" (per-day times) and expands it into one
// poll option per (weekday × week) date. In addition to weekday names, the
// group tokens `weekdays`/`wdy` (Mon–Fri) and `weekends`/`wke`/`wkd` (Sat–Sun) are
// accepted. State (creator, role, option ISO
// datetimes, lastEmittedConfirmed signature) is persisted to SCHEDULE_STATE_PATH so the calendar
// (.ics) emission can run on every vote change without re-deriving the dates.
const SCHEDULE_MAX_WEEKS = 10;        // weeks cap — keeps total options ≤ 20
const SCHEDULE_MAX_OPTIONS = 20;      // Discord reaction limit per message
const SCHEDULE_DEFAULT_SESSION_HOURS = 2; // when only a start time is given
const SCHEDULE_STATE_PATH = './data/schedules.json';

const FALLBACK_ROASTS = [
    "You swing your weapon, but it slips from your greasy hands and lands directly in your boot.",
    "You attempt to look cool, but trip over a completely flat stone and faceplant in front of the tavern.",
    "Your spell backfires, singeing your eyebrows off and making your voice two octaves higher for the next hour.",
    "You confidently state your plan, only to immediately forget what you were doing and walk into a wall.",
    "You look the monster in the eye to intimidate it, but accidentally sneeze directly on its face. It looks more disgusted than intimidated.",
    "You try to pick the lock, but your lockpick breaks and jams the lock, also your pants rip.",
    "You try to sneak, but your armor squeaks like a terrified mouse, alerting every guard within a mile."
];

// --- TOKEN LOADING ---
let token = '';
let deepseekApiKey = '';
let braveSearchApiKey = '';
let geminiApiKey = '';
let openrouterApiKey = '';
if (fs.existsSync(SECRETS_PATH)) {
    const phpCode = fs.readFileSync(SECRETS_PATH, 'utf8');
    const tokenMatch = phpCode.match(/\$token\s*=\s*['"]([^'"]+)['"]/);
    if (tokenMatch) {
        token = tokenMatch[1];
    }
    const deepseekMatch = phpCode.match(/\$deepseek_api_key\s*=\s*['"]([^'"]+)['"]/);
    if (deepseekMatch) {
        deepseekApiKey = deepseekMatch[1];
    }
    const openrouterMatch = phpCode.match(/\$openrouter_api_key\s*=\s*['"]([^'"]+)['"]/);
    if (openrouterMatch) {
        openrouterApiKey = openrouterMatch[1];
    }
    // Google AI Studio API key (Gemini decision model, https://aistudio.google.com).
    // $gemini_api_key_discord_bots is the "Discord Bots" key (owner 2026-12-15);
    // $gemini_api_key stays as a generic fallback for other Gemini keys.
    const geminiDiscordMatch = phpCode.match(/\$gemini_api_key_discord_bots\s*=\s*['"]([^'"]+)['"]/);
    if (geminiDiscordMatch) {
        geminiApiKey = geminiDiscordMatch[1];
    }
    if (!geminiApiKey) {
        const geminiMatch = phpCode.match(/\$gemini_api_key\s*=\s*['"]([^'"]+)['"]/);
        if (geminiMatch) {
            geminiApiKey = geminiMatch[1];
        }
    }
    const braveMatch = phpCode.match(/\$brave_search_api_key\s*=\s*['"]([^'"]+)['"]/);
    if (braveMatch) {
        braveSearchApiKey = braveMatch[1];
    }
}
if (!token && process.env.DISCORD_TOKEN) {
    token = process.env.DISCORD_TOKEN;
}
if (!token) {
    throw new Error("Bot token could not be found in secrets_discord.php");
}

if (!deepseekApiKey && process.env.DEEPSEEK_API_KEY) {
    deepseekApiKey = process.env.DEEPSEEK_API_KEY;
}
if (!openrouterApiKey && process.env.OPENROUTER_API_KEY) {
    openrouterApiKey = process.env.OPENROUTER_API_KEY;
}
if (!geminiApiKey && process.env.GEMINI_API_KEY) {
    geminiApiKey = process.env.GEMINI_API_KEY;
}

const DEEPSEEK_API_URL = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions';
// `deepseek-flash` = DeepSeek-V4.1-Flash (cheapest available model). The legacy
// ids `deepseek-v4-flash` (retired 2026-09-10), `deepseek-chat` and
// `deepseek-reasoner` are still routed to V4.1-Flash for compatibility but are
// on their way out — always use the canonical name.
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

// Owner 2026-12-15: "Librarian = brain resident gpu model by default, then
// deepseek/openrouter api, then local." The resident engine is an
// OpenAI-compatible endpoint on the owner's GPU box; empty = tier disabled
// (the deploy env sets it). Never hardcode the host in the repo.
const BRAIN_LLM_API_URL = process.env.BRAIN_LLM_API_URL || '';
const BRAIN_LLM_MODEL = process.env.BRAIN_LLM_MODEL || 'qwen4-35b-a3b-creejee';
const BRAIN_LLM_TIMEOUT_MS = parseInt(process.env.BRAIN_LLM_TIMEOUT_MS || '60000', 10);

// OpenRouter (OpenAI-compatible) — second cloud API tier after DeepSeek.
const OPENROUTER_API_URL = process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'z-ai/glm-5.3-flash';

// Google AI Studio (Gemini) — the DECISION model for moderation decisions
// (newbie-scanner solicitation review, owner 2026-12-15): a cheap, fast cloud
// call, never a final answer. gemini-flash-latest via the generateContent
// endpoint; the key travels in the X-goog-api-key HEADER, never in the URL,
// so it cannot leak via request logs. Key: $gemini_api_key_discord_bots in
// secrets_discord.php (fallback $gemini_api_key) or GEMINI_API_KEY env.
// Skipped automatically when no key is configured.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const GEMINI_API_URL = process.env.GEMINI_API_URL || `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const GEMINI_TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || '15000', 10);

// --- HELP TEXT ---
const helpText = `**Librarian Bot Functions:**
\`/librarian-bot\` - Show this help message
\`/new-thread [name]\` - Create a public thread
\`/roll [formula] [class] [context]\` - Roll dice (e.g. 1d20+5)
**@LibrarianBot [question]** - Ask a question (add "no bs" for short answer)
**@LibrarianBot [YouTube link]** - Summarize a YouTube video (TL;DW); also works by replying to a message with a video link and adding "tldw"/"tldr"/"what's this video about"
\`/poll-librarian [question] [options]\` - Create a poll (max 10 options)

**🔒 DM / Admin Commands:**
\`/new-campaign [name] [users]\` - Create campaign channel
\`/new-private-campaign [name] [users]\` - Create private campaign channel
\`/new-private-thread [users]\` - Create private thread
\`/schedule-poll [input]\` - Scheduling poll (e.g. \`Wed Fri 18:00-22:00 4\`)
\`/set-topic [text]\` - Set channel topic (preserves bot metadata)
\`/update-players [count]\` - Change player count and role name
\`/campaign-rename [new_name]\` - Rename this campaign channel
\`/campaign-members list\` - Show campaign players
\`/player-add [@user]\` = \`/campaign-members add [user]\` - Add a player — same effect, different input (mention vs ID/nickname)
\`/player-remove [@user]\` = \`/campaign-members remove [user]\` - Remove a player — same effect, different input (mention vs ID/nickname)
\`/pin [message_id]\` - Pin a message (or last message if empty)
\`/unpin [message_id]\` - Unpin a message (or last pinned if empty)
\`/archive [confirmation]\` - Archive campaign channel
\`/retro-setup\` - Setup old channels (pins OP, creates role, metadata)
\`/restart\` - Rebuild and restart bot (Admin only)

**Media Commands:**
\`/delete\` - Delete your last bot-reposted message or a poll you created (admin: \`/delete [count]\` for bulk)
\`/edit-last [text]\` - Edit the last bot-replaced message with new text
\`/process\` - Re-process the link in the current thread (author or admin)

*Note: New game channels auto-delete chat until DM posts OP.*`;

// --- BOT FEATURES GUIDE (for the LLM's context, not shown to users directly) ---
// Unlike helpText (a flat command list), this explains HOW each feature
// actually behaves so the LLM can answer "how do I..."/"how does X work"
// questions accurately instead of guessing from command names alone.
const botFeaturesGuide = `How Librarian Bot's features actually work (use this to answer "how do I..." questions):

**Campaign channels & joining a game:**
- A DM creates a campaign channel with /new-campaign or /new-private-campaign (private hides it from @everyone). The channel is created empty and auto-deletes any chat sent in it until the DM posts the OP (opening post / session pitch) — this stops chatter before the pitch exists.
- Once the OP is posted, players join by reacting ✋ on the OP message. That reaction auto-assigns them the campaign's player role — there is no separate "join" command.
- The channel name format is campaignName-creatorName-playerCount. The trailing number is NOT typed manually day-to-day — it auto-syncs to the campaign role's member count whenever someone joins/leaves (via the ✋ reaction or /campaign-members add/remove).
- Discord only allows a channel to be renamed 2 times per 10 minutes. If several players join/leave in a burst and that limit is hit, the rename doesn't fail silently anymore — it's queued and completes automatically once the 10-minute window frees up, and the bot posts a heads-up saying the name will update shortly.
- /campaign-members list/add/remove (DM or Admin only) manages the roster directly — same effect as the ✋ reaction, useful when a player can't react themselves. /player-add [@user] and /player-remove [@user] are the SAME operations as /campaign-members add/remove — one shared implementation, no behavioural difference: both add/remove the linked campaign role and re-sync the trailing player count in the channel + role name. The only difference is the input: /player-add|remove take a mention (user picker), while /campaign-members add|remove also accept a user ID, an exact nickname, or an exact username.
- /update-players [count] force-overwrites the displayed count and role name directly — only needed if the count ever looks wrong and doesn't self-correct.
- /campaign-rename [new_name] renames just the campaign-name part of the channel, keeping the creator name and player count suffix intact.
- /archive [confirmation] moves a campaign channel to the archived category once a game has ended.
- /retro-setup lets an Admin retrofit an old, pre-existing channel: pins the OP, creates/links the campaign role, and writes the bot's tracking metadata into the channel topic.

**Scheduling polls — NOT a "most votes wins" poll:**
- /schedule-poll [input] (e.g. "Wed Fri 18:00-22:00 4") posts a poll with one reaction emoji per candidate date/time, generated from the day(s)+time window+number of weeks given.
- It does NOT pick the single best/most-popular date. Instead it watches for full unanimity: only when EVERY member of the campaign's player role has reacted to the same date option (the DM is optional and may abstain) does the bot auto-generate a Google-importable calendar file (.ics) and attach it to the poll, plus mark that date "Consensus Reached" on the embed.
- More than one date can reach unanimous consensus at the same time (e.g. two sessions agreed on), and if people change their votes so no date is unanimous anymore, the calendar attachment is automatically removed again.
- Regular /poll-librarian polls (up to 10 options) are just live vote-tally polls with no unanimity or calendar logic — use those for general "which do you prefer" questions, not for locking in a session date.

**Dice rolling:**
- /roll [formula] [class] [context] rolls dice like 1d20+5. Rolling a natural 1 on a d20 triggers the bot to generate a short, savage, custom AI roast referencing the player's class/context and recent channel chat.

**TL;DW (YouTube video summary):**
- @mention the bot together with a YouTube link (youtube.com or youtu.be) in the same message and it fetches the video's subtitles/captions (via yt-dlp, not the YouTube API) and replies with a summary. No special keyword is needed in this case — the link plus the mention is enough.
- Alternatively, reply to a message that contains a YouTube link, @mention the bot, and ask something like "tldw"/"tldr"/"what's in this video"/"о чём видео" — the bot pulls the link out of the message you replied to rather than requiring you to repost it.
- Long videos are summarized in chunks (transcript split into parts, each summarized, then combined) so there's no hard length limit.
- Uses the same DeepSeek/quota-then-local-Ollama pipeline as normal chat questions.

**Media/pin/misc:**
- /pin, /unpin work on a given message ID or default to the most recent message/pinned message.
- /delete removes the user's own last bot-reposted message or a poll they created (Admins can bulk-delete with a count); /edit-last replaces the text of the last bot-replaced message; /process re-runs link processing on the current thread.`;

// --- SLASH COMMAND BUILDERS ---
const commands = [
    new SlashCommandBuilder().setName('librarian-bot').setDescription('Show bot functions'),
    new SlashCommandBuilder().setName('new-campaign')
        .setDescription('Create a new campaign channel (DM or Admin)')
        .addStringOption(opt => opt.setName('campaign_name').setDescription('Name of campaign').setRequired(true))
        .addStringOption(opt => opt.setName('usernames').setDescription('Mentions of players').setRequired(true)),
    new SlashCommandBuilder().setName('new-private-campaign')
        .setDescription('Create a new private campaign channel (DM or Admin)')
        .addStringOption(opt => opt.setName('campaign_name').setDescription('Name of campaign').setRequired(true))
        .addStringOption(opt => opt.setName('usernames').setDescription('Mentions of players').setRequired(true)),
    new SlashCommandBuilder().setName('new-thread')
        .setDescription('Create a new thread')
        .addStringOption(opt => opt.setName('threadname').setDescription('Name of thread').setRequired(true)),
    new SlashCommandBuilder().setName('new-private-thread')
        .setDescription('Create a new private thread (DM or Admin)')
        .addStringOption(opt => opt.setName('usernames').setDescription('Mentions of players').setRequired(true)),
    new SlashCommandBuilder().setName('archive')
        .setDescription('Archive current channel by typing \`yes, I want to archive channelname\`')
        .addStringOption(opt => opt.setName('confirmation').setDescription('Type: yes, I want to archive [channelname]').setRequired(true)),
    new SlashCommandBuilder().setName('retro-setup')
        .setDescription('Setup old channels: pins OP, adds reactions, creates metadata in topic (Admin)'),
    new SlashCommandBuilder().setName('set-topic')
        .setDescription('Set a new channel topic while preserving bot metadata (DM or Admin)')
        .addStringOption(opt => opt.setName('text').setDescription('The new topic text. 1024 symbolx maximum.').setRequired(true)),
    new SlashCommandBuilder().setName('update-players')
        .setDescription('Change the number of players in the channel and role name (DM or Admin)')
        .addIntegerOption(opt => opt.setName('count').setDescription('New player count').setRequired(true)),
    new SlashCommandBuilder().setName('campaign-rename')
        .setDescription('Rename this campaign channel, keeping the creator and player count (DM or Admin)')
        .addStringOption(opt => opt.setName('new_name').setDescription('New campaign name').setRequired(true)),
    new SlashCommandBuilder().setName('campaign-members')
        .setDescription('Manage the players of this campaign channel (DM or Admin)')
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('List the players (campaign role members) of this campaign'))
        .addSubcommand(sub => sub
            .setName('add')
            .setDescription('Add a player (same as /player-add; DM or Admin)')
            .addStringOption(opt => opt.setName('user').setDescription('User ID, mention, or nickname').setRequired(true)))
        .addSubcommand(sub => sub
            .setName('remove')
            .setDescription('Remove a player (same as /player-remove; DM or Admin)')
            .addStringOption(opt => opt.setName('user').setDescription('User ID, mention, or nickname').setRequired(true))),
    new SlashCommandBuilder().setName('player-add')
        .setDescription('Add a player to this campaign channel (same as /campaign-members add)')
        .addUserOption(opt => opt.setName('player').setDescription('The player to add (mention)').setRequired(true)),
    new SlashCommandBuilder().setName('player-remove')
        .setDescription('Remove a player from this campaign channel (same as /campaign-members remove)')
        .addUserOption(opt => opt.setName('player').setDescription('The player to remove (mention)').setRequired(true)),
    new SlashCommandBuilder().setName('poll-librarian')
        .setDescription('Create a custom poll (up to 10 options)')
        .addStringOption(opt => opt.setName('question').setDescription('The question for the poll').setRequired(true))
        .addStringOption(opt => opt.setName('options').setDescription('Comma-separated options (e.g. Yes, No, Maybe)').setRequired(true)),
    new SlashCommandBuilder().setName('schedule-poll')
        .setDescription('Create a scheduling poll from days + optional per-day time + weeks (DM or Admin)')
        .addStringOption(opt => opt.setName('input').setDescription('Days/time/weeks, e.g. "Weekdays 4" or "Wed 14:00-16:00 Fri 18:00-22:00 4"').setRequired(true)),
    new SlashCommandBuilder().setName('roll')
        .setDescription('Roll dice (e.g., 1d20+5, 2d6, d20)')
        .addStringOption(opt => opt.setName('formula').setDescription('Dice formula to roll (e.g., 1d20+5, 2d6, d20)').setRequired(true))
        .addStringOption(opt => opt.setName('class').setDescription('Character class (e.g., Wizard, Rogue) for custom roast context').setRequired(false))
        .addStringOption(opt => opt.setName('context').setDescription('What your character is attempting to do (for custom roast context)').setRequired(false)),
    new SlashCommandBuilder()
        .setName('restart')
        .setDescription('Rebuild and restart the bot container (Admin only)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    new SlashCommandBuilder()
        .setName('pin')
        .setDescription('Pin a message by ID (or the last message if empty)')
        .addStringOption(opt => opt.setName('message_id').setDescription('Message ID to pin (leave empty for last message)').setRequired(false)),
    new SlashCommandBuilder()
        .setName('unpin')
        .setDescription('Unpin a message by ID (or the last pinned message if empty)')
        .addStringOption(opt => opt.setName('message_id').setDescription('Message ID to unpin (leave empty for last pinned)').setRequired(false)),
    new SlashCommandBuilder()
        .setName('delete')
        .setDescription('Delete your last bot-reposted message or a poll you created (or bulk delete for admin)')
        .addIntegerOption(opt => opt.setName('count').setDescription('Number of messages to bulk delete (admin only, 1-100)').setRequired(false).setMinValue(1).setMaxValue(100)),
    new SlashCommandBuilder()
        .setName('edit-last')
        .setDescription('Edit the last bot-replaced message with new text')
        .addStringOption(opt => opt.setName('text').setDescription('New text (include link if re-processing needed)').setRequired(true)),
    new SlashCommandBuilder()
        .setName('process')
        .setDescription('Re-process the link in the current thread (author or admin only)'),
].map(command => command.toJSON());

module.exports = {
    token,
    helpText,
    botFeaturesGuide,
    commands,
    SERVER_ID,
    ACTIVE_CATEGORY_ID,
    ARCHIVED_CATEGORY_ID,
    GAME_INVITATIONS_FORUM_ID,
    DM_ROLE_ID,
    ADMIN_ROLE_ID,
    SYSTEM_CHANNEL_ID,
    SYSTEM_MESSAGE_ID,
    GENERAL_CHANNEL_ID,
    RULES_MESSAGE_ID,
    SNEAKYJOE_USER_ID,
    MODLOG_CHANNEL_ID,
    NEWBIE_SCANNER_ENABLED,
    NEWBIE_SCANNER_GUILD_IDS,
    NEWBIE_SCANNER_MAX_MESSAGES,
    NEWBIE_SCANNER_STATE_PATH,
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
    BANNED_CONTENT_STATE_PATH,
    OLLAMA_URL,
    OLLAMA_MODEL,
    TIMEZONE,
    CRON_SCHEDULE_MONTHLY_MINI,
    EMOJI_ROBOT,
    EMOJI_HAND,
    EMBED_COLOR,
    THREAD_AUTO_ARCHIVE_DURATION_ONE_DAY,
    THREAD_AUTO_ARCHIVE_DURATION_SEVEN_DAYS,
    DISCORD_START_SNOWFLAKE,
    RAG_SEARCH_LIMIT,
    RAG_HISTORY_LIMIT,
    RAG_SEARCH_TIMEOUT,
    RAG_OLLAMA_TIMEOUT,
    RAG_OLLAMA_TIMEOUT_SHORT,
    RAG_TYPING_INTERVAL,
    PROGRESS_UPDATE_INTERVAL_MS,
    FILE_SIZE_SAFETY_FACTOR,
    DISCORD_FILE_LIMIT_TWITTER,
    DISCORD_FILE_LIMIT_TWITTER_HARD,
    DISCORD_MESSAGE_LIMIT,
    TWEETS_CACHE_PATH,
    QUOTA_MAX_REQUESTS,
    QUOTA_WINDOW_HOURS,
    QUOTA_ADMIN_MAX_REQUESTS,
    QUOTA_ADMIN_WINDOW_HOURS,
    QUOTA_STATE_PATH,
    SYSTEM_UPDATES_LIMIT,
    SYSTEM_UPDATES_STATE_PATH,
    SYSTEM_UPDATES_THREAD_NAME,
    NUMBER_EMOJIS,
    RANDOM_EMOJIS,
    SCHEDULE_MAX_WEEKS,
    SCHEDULE_MAX_OPTIONS,
    SCHEDULE_DEFAULT_SESSION_HOURS,
    SCHEDULE_STATE_PATH,
    FALLBACK_ROASTS,
    FFMPEG_TIMEOUT,
    DISCORD_FILE_LIMIT_DEFAULT,
    IGPU_RENDER_NODE,
    IGPU_VIDEO_BITRATE_MULTIPLIERS,
    IGPU_MAX_VIDEO_BITRATE,
    IGPU_MIN_VIDEO_BITRATE,
    COBALT_API_URL,
    COBALT_API_KEY,
    COBALT_TIMEOUT_MS,
    deepseekApiKey,
    DEEPSEEK_API_URL,
    DEEPSEEK_MODEL,
    openrouterApiKey,
    OPENROUTER_API_URL,
    OPENROUTER_MODEL,
    BRAIN_LLM_API_URL,
    BRAIN_LLM_MODEL,
    BRAIN_LLM_TIMEOUT_MS,
    braveSearchApiKey,
    // Google AI Studio (Gemini) — decision model
    GEMINI_MODEL,
    GEMINI_API_URL,
    GEMINI_TIMEOUT_MS,
    geminiApiKey
};
