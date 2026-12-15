<?php
// secrets_discord.php

/**
 * Discord Application Credentials
 * Ensure this file is kept in the same directory as your main script
 * or update the require_once path accordingly.
 */

$app_id        = ''; // Your Discord Application ID
$public_key    = '';
$token         = '';   // This is the Bot Token (keep this very secure)
$client_id     = '';
$client_secret = '';
$deepseek_api_key   = ''; // DeepSeek API key (cloud model)
$gemini_api_key_discord_bots = ''; // optional: Google AI Studio DECISION-model key (moderation verdicts only, never a general LLM)

/**
 * Security Note: 
 * Ensure your Apache configuration prevents web access to .php files 
 * or place this file outside the public_html/var/www/html directory 
 * for maximum security.
 */
?>
