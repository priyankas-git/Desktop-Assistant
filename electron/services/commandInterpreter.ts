/**
 * Desktop-Assistant: Command Interpreter
 * Lightweight, structured intent recognition, command patterns, aliases and parameter extraction.
 * No external LLM or cloud dependencies.
 */

export type CommandCategory =
  | 'open_app'
  | 'open_website'
  | 'web_search'
  | 'spotify_media'
  | 'desktop_utility'
  | 'lifecycle'
  | 'ambiguous'
  | 'unsupported';

export interface BaseParsedCommand {
  rawText: string;
  normalizedText: string;
}

export type SupportedApp =
  | 'chrome'
  | 'spotify'
  | 'camera'
  | 'calculator'
  | 'notepad'
  | 'vscode';

export interface OpenAppCommand extends BaseParsedCommand {
  category: 'open_app';
  app: SupportedApp;
  appName: string;
}

export interface OpenWebsiteCommand extends BaseParsedCommand {
  category: 'open_website';
  url: string;
  siteName: string;
}

export interface WebSearchCommand extends BaseParsedCommand {
  category: 'web_search';
  engine: 'google' | 'youtube';
  query: string;
}

export type UtilityAction =
  | 'screenshot'
  | 'get_time'
  | 'get_date'
  | 'volume_up'
  | 'volume_down'
  | 'volume_mute';

export interface DesktopUtilityCommand extends BaseParsedCommand {
  category: 'desktop_utility';
  action: UtilityAction;
}

export type LifecycleAction = 'sleep' | 'cancel';

export interface LifecycleCommand extends BaseParsedCommand {
  category: 'lifecycle';
  action: LifecycleAction;
}

export interface AmbiguousCommand extends BaseParsedCommand {
  category: 'ambiguous';
  clarificationPrompt: string;
}

export type SpotifyCommandAction =
  | 'play_track'
  | 'play_query'
  | 'play_liked'
  | 'pause'
  | 'resume'
  | 'next'
  | 'previous'
  | 'authenticate';

export interface SpotifyMediaCommand extends BaseParsedCommand {
  category: 'spotify_media';
  action: SpotifyCommandAction;
  track?: string;
  artist?: string;
  query?: string;
}

export interface UnsupportedCommand extends BaseParsedCommand {
  category: 'unsupported';
  reason: string;
}

export type ParsedCommand =
  | OpenAppCommand
  | OpenWebsiteCommand
  | WebSearchCommand
  | SpotifyMediaCommand
  | DesktopUtilityCommand
  | LifecycleCommand
  | AmbiguousCommand
  | UnsupportedCommand;

/**
 * Clean and normalize spoken input text.
 * Preserves domain dots (e.g. reddit.com) and word hyphens (e.g. lo-fi).
 * Normalizes common STT compound-word splits (e.g. "screen shot" -> "screenshot"),
 * strips punctuation, leading wake/polite phrases, and safe trailing politeness.
 */
export function normalizeSpokenText(text: string): string {
  if (!text) return '';

  let normalized = text.toLowerCase();

  // Preserve dots in domains/URLs (e.g. youtube.com, reddit.com) using private use characters
  normalized = normalized.replace(/([a-z0-9])\.([a-z0-9])/g, '$1\uE000$2');

  // Preserve intra-word hyphens (e.g. lo-fi, vs-code) using private use characters
  normalized = normalized.replace(/([a-z0-9])-([a-z0-9])/g, '$1\uE001$2');

  // Strip apostrophes so contractions (what's -> whats, today's -> todays) normalize cleanly
  normalized = normalized.replace(/['’]/g, '');

  // Strip standalone punctuation
  normalized = normalized.replace(/[.,\/#!$%\^&\*;:{}=\_`~()?"']/g, ' ');

  // Restore preserved dots and hyphens
  normalized = normalized
    .replace(/\uE000/g, '.')
    .replace(/\uE001/g, '-');

  normalized = normalized.replace(/\s+/g, ' ').trim();

  // Normalize common speech-to-text compound-word splits and spacing artifacts
  const compoundNormalizations: Array<[RegExp, string]> = [
    [/\bscreen\s+shot(s)?\b/g, 'screenshot$1'],
    [/\bnote\s+pad\b/g, 'notepad'],
    [/\byou\s+tube\b/g, 'youtube'],
    [/\bgit\s+hub\b/g, 'github'],
    [/\bweb\s+cam\b/g, 'webcam'],
    [/\bg\s+mail\b/g, 'gmail'],
    [/\be\s+mail\b/g, 'email'],
    [/\bun\s+mute\b/g, 'unmute'],
    [/\bvs-code\b/g, 'vs code'],
    [/\bv\s*\.?\s*s\s*\.?\s*code\b/g, 'vs code'],
    [/\bwhat\s+s\b/g, 'whats'],
    [/\btoday\s+s\b/g, 'todays'],
  ];

  for (const [pattern, replacement] of compoundNormalizations) {
    normalized = normalized.replace(pattern, replacement);
  }

  normalized = normalized.replace(/\s+/g, ' ').trim();

  // Strip leading conversational preambles iteratively (e.g. "Okay, hey owl, could you please ...")
  const preambles = [
    /^mischief managed\s+/i,
    /^hey owl\s+/i,
    /^hi owl\s+/i,
    /^hello owl\s+/i,
    /^owl\s+/i,
    /^(okay|ok)\s+/i,
    /^(well|um|uh)\s+/i,
    /^can you please\s+/i,
    /^could you please\s+/i,
    /^would you please\s+/i,
    /^will you please\s+/i,
    /^can you\s+/i,
    /^could you\s+/i,
    /^would you\s+/i,
    /^will you\s+/i,
    /^please\s+/i,
    /^i want you to\s+/i,
    /^i want to\s+/i,
    /^i need you to\s+/i,
    /^go ahead and\s+/i,
    /^just\s+/i,
  ];

  let changed = true;
  while (changed) {
    changed = false;
    for (const preamble of preambles) {
      const next = normalized.replace(preamble, '').trim();
      if (next !== normalized) {
        normalized = next;
        changed = true;
      }
    }
  }

  // Handle standalone wake/preamble-only phrases
  if (/^(mischief managed|hey owl|hi owl|hello owl)$/i.test(normalized)) {
    return normalized;
  }

  // Strip trailing politeness when not part of a free-form search/media query
  if (!/^(search|google|look\s+up|find|youtube|play)\s+/i.test(normalized)) {
    normalized = normalized
      .replace(/\s+(please|for me|thank you|thanks)$/i, '')
      .trim();
  }

  return normalized;
}

/**
 * Known supported applications and their aliases/trigger phrases.
 */
const APP_PATTERNS: Array<{
  app: SupportedApp;
  appName: string;
  patterns: RegExp[];
}> = [
  {
    app: 'chrome',
    appName: 'Google Chrome',
    patterns: [
      /^(open|launch|start)\s+(the\s+)?(google\s+)?chrome$/i,
      /^(open|launch|start)\s+(my|the)?\s*(web\s+)?browser$/i,
      /^(google\s+)?chrome$/i,
    ],
  },
  {
    app: 'spotify',
    appName: 'Spotify',
    patterns: [
      /^(open|launch|start|play)\s+(the\s+)?spotify$/i,
      /^(play|start)\s+(some\s+)?music$/i,
      /^spotify$/i,
    ],
  },
  {
    app: 'camera',
    appName: 'Windows Camera',
    patterns: [
      /^(open|launch|start)\s+(the\s+)?(windows\s+)?camera$/i,
      /^(open|launch|start)\s+(the|my)?\s*webcam$/i,
      /^(windows\s+)?camera$/i,
      /^webcam$/i,
    ],
  },
  {
    app: 'calculator',
    appName: 'Calculator',
    patterns: [
      /^(open|launch|start)\s+(the\s+)?(windows\s+)?calculator$/i,
      /^(open|launch|start)\s+(the\s+)?calc$/i,
      /^calculator$/i,
      /^calc$/i,
    ],
  },
  {
    app: 'notepad',
    appName: 'Notepad',
    patterns: [
      /^(open|launch|start)\s+(the\s+)?(windows\s+)?notepad$/i,
      /^(open|launch|start)\s+(the|my)?\s*text\s+editor$/i,
      /^notepad$/i,
    ],
  },
  {
    app: 'vscode',
    appName: 'Visual Studio Code',
    patterns: [
      /^(open|launch|start)\s+(the\s+)?visual\s+studio\s+code$/i,
      /^(open|launch|start)\s+(the\s+)?vs\s*code$/i,
      /^(open|launch|start)\s+(the\s+)?code$/i,
      /^visual\s+studio\s+code$/i,
      /^vs\s*code$/i,
      /^vscode$/i,
    ],
  },
];

/**
 * Predefined websites and safe URLs.
 */
const WEBSITE_PATTERNS: Array<{
  siteName: string;
  url: string;
  patterns: RegExp[];
}> = [
  {
    siteName: 'Google',
    url: 'https://www.google.com',
    patterns: [
      /^(open|launch|go\s+to|browse\s+to|visit)\s+(the\s+)?google(\.com)?$/i,
      /^google(\.com)?$/i,
    ],
  },
  {
    siteName: 'YouTube',
    url: 'https://www.youtube.com',
    patterns: [
      /^(open|launch|go\s+to|browse\s+to|visit)\s+(the\s+)?youtube(\.com)?$/i,
      /^youtube(\.com)?$/i,
    ],
  },
  {
    siteName: 'Gmail',
    url: 'https://mail.google.com',
    patterns: [
      /^(open|launch|go\s+to|browse\s+to|visit|check\s+my|check)\s+(the\s+)?(gmail|email|e-mail|mail)$/i,
      /^gmail$/i,
    ],
  },
  {
    siteName: 'GitHub',
    url: 'https://github.com',
    patterns: [
      /^(open|launch|go\s+to|browse\s+to|visit)\s+(the\s+)?github(\.com)?$/i,
      /^github(\.com)?$/i,
    ],
  },
];

/**
 * Validate a candidate URL or domain string.
 * Ensures only safe http/https schemes and valid domain formatting.
 */
export function sanitizeAndValidateUrl(candidate: string): { isValid: boolean; url: string; host: string } {
  const trimmed = candidate.trim();
  // Reject dangerous schemes immediately
  if (/^(javascript|file|data|vbscript):/i.test(trimmed)) {
    return { isValid: false, url: '', host: '' };
  }

  let testUrl = trimmed;
  if (!/^https?:\/\//i.test(testUrl)) {
    testUrl = `https://${testUrl}`;
  }

  try {
    const parsed = new URL(testUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { isValid: false, url: '', host: '' };
    }
    // Must have a valid dot in hostname (e.g. example.com) and no control chars
    if (!parsed.hostname || !parsed.hostname.includes('.') || parsed.hostname.endsWith('.')) {
      return { isValid: false, url: '', host: '' };
    }
    return { isValid: true, url: parsed.toString(), host: parsed.hostname };
  } catch {
    return { isValid: false, url: '', host: '' };
  }
}

/**
 * Interpret user spoken command into a structured intent.
 */
export function interpretCommand(rawText: string): ParsedCommand {
  const normalized = normalizeSpokenText(rawText);

  if (!normalized) {
    return {
      category: 'ambiguous',
      rawText,
      normalizedText: normalized,
      clarificationPrompt: "I didn't quite catch that. Try again?",
    };
  }

  // 1. Lifecycle: Sleep & Cancel
  if (
    /^(go\s+(to\s+)?sleep|sleep|take\s+a\s+nap|goodnight|good\s+night|nighty\s+night|rest)$/i.test(normalized) ||
    normalized === 'mischief managed'
  ) {
    return {
      category: 'lifecycle',
      action: 'sleep',
      rawText,
      normalizedText: normalized,
    };
  }

  if (/^(cancel|cancel\s+command|never\s*mind|dismiss|stop\s+listening|stop)$/i.test(normalized)) {
    return {
      category: 'lifecycle',
      action: 'cancel',
      rawText,
      normalizedText: normalized,
    };
  }

  // 2. Desktop Utilities: Screenshot, Time, Date, Volume
  if (
    /^(take|capture|save|grab)\s+(a\s+|the\s+|my\s+)?(screenshot|screen)$/i.test(normalized) ||
    /^screenshot$/i.test(normalized)
  ) {
    return {
      category: 'desktop_utility',
      action: 'screenshot',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(what\s+time\s+is\s+it|what(\s+is|s)?\s+(the\s+)?(current\s+)?time|tell\s+me\s+(the\s+time|what\s+time\s+it\s+is)|do\s+you\s+have\s+the\s+time|check\s+(the\s+)?time|current\s+time|time)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'desktop_utility',
      action: 'get_time',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(what(\s+is|s)?\s+(todays\s+|the\s+)?date(\s+today)?|what\s+day\s+is\s+(it|today)|tell\s+me\s+(the\s+date|todays\s+date)|todays\s+date|current\s+date|date)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'desktop_utility',
      action: 'get_date',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(increase(\s+the)?\s+volume|volume\s+up|turn\s+up(\s+the)?\s+volume|turn\s+the\s+volume\s+up|raise(\s+the)?\s+volume|turn\s+it\s+up|make\s+it\s+louder|louder)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'desktop_utility',
      action: 'volume_up',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(decrease(\s+the)?\s+volume|volume\s+down|turn\s+down(\s+the)?\s+volume|turn\s+the\s+volume\s+down|lower(\s+the)?\s+volume|turn\s+it\s+down|make\s+it\s+(quieter|softer)|quieter|softer)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'desktop_utility',
      action: 'volume_down',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(mute|mute(\s+the)?\s+(volume|audio|sound)|unmute|unmute(\s+the)?\s+(volume|audio|sound)|toggle\s+mute|silence)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'desktop_utility',
      action: 'volume_mute',
      rawText,
      normalizedText: normalized,
    };
  }

  // 3. Spotify Media & Playback Controls (evaluated before generic web search)
  if (
    /^(?:connect|link|authenticate|log\s*in\s+to|sign\s*in\s+to)\s+(?:my\s+)?spotify$/i.test(normalized)
  ) {
    return {
      category: 'spotify_media',
      action: 'authenticate',
      rawText,
      normalizedText: normalized,
    };
  }

  if (/^(?:play\s+(?:my\s+)?liked\s+songs(?:\s+on\s+spotify)?)$/i.test(normalized)) {
    return {
      category: 'spotify_media',
      action: 'play_liked',
      rawText,
      normalizedText: normalized,
    };
  }

  if (/^pause(?:\s+the)?\s+(?:spotify|music|song|track|playback)$/i.test(normalized) || /^pause\s+on\s+spotify$/i.test(normalized)) {
    return {
      category: 'spotify_media',
      action: 'pause',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(?:resume|unpause|continue)(?:\s+the)?\s+(?:spotify|music|song|track|playback)$/i.test(normalized) ||
    /^resume\s+on\s+spotify$/i.test(normalized)
  ) {
    return {
      category: 'spotify_media',
      action: 'resume',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(?:skip(?:\s+to\s+the\s+next)?\s+(?:this\s+)?(?:song|track)|next\s+(?:song|track)|skip(?:\s+this)?(?:\s+on\s+spotify)?|next\s+(?:song|track)\s+on\s+spotify)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'spotify_media',
      action: 'next',
      rawText,
      normalizedText: normalized,
    };
  }

  if (
    /^(?:(?:play\s+)?(?:the\s+)?previous\s+(?:song|track)(?:\s+on\s+spotify)?|go\s+back\s+a\s+(?:song|track)|last\s+(?:song|track)(?:\s+on\s+spotify)?)$/i.test(
      normalized
    )
  ) {
    return {
      category: 'spotify_media',
      action: 'previous',
      rawText,
      normalizedText: normalized,
    };
  }

  if (/^play\s+on\s+spotify$/i.test(normalized)) {
    return {
      category: 'ambiguous',
      rawText,
      normalizedText: normalized,
      clarificationPrompt: 'What would you like me to play on Spotify?',
    };
  }

  // Use greedy (.+) before "by" so titles containing "by" (e.g. "Stand by Me by Ben E King") parse accurately
  const spotifyTrackByArtistMatch = normalized.match(
    /^(?:play|listen\s+to)\s+(.+)\s+by\s+(.+?)\s+on\s+spotify$/i
  );
  if (spotifyTrackByArtistMatch) {
    const track = spotifyTrackByArtistMatch[1].trim();
    const artist = spotifyTrackByArtistMatch[2].trim();
    if (!track || !artist) {
      return {
        category: 'ambiguous',
        rawText,
        normalizedText: normalized,
        clarificationPrompt: 'Which song and artist would you like me to play on Spotify?',
      };
    }
    return {
      category: 'spotify_media',
      action: 'play_track',
      track,
      artist,
      query: `${track} ${artist}`,
      rawText,
      normalizedText: normalized,
    };
  }

  const spotifyQueryMatch = normalized.match(/^(?:play|listen\s+to)\s+(.+?)\s+on\s+spotify$/i);
  if (spotifyQueryMatch) {
    const query = spotifyQueryMatch[1].trim();
    if (!query || query === 'spotify') {
      return {
        category: 'ambiguous',
        rawText,
        normalizedText: normalized,
        clarificationPrompt: 'What would you like me to play on Spotify?',
      };
    }
    return {
      category: 'spotify_media',
      action: 'play_query',
      query,
      rawText,
      normalizedText: normalized,
    };
  }

  // 4. Web Search: Google & YouTube
  const youtubeSearchPatterns = [
    /^search\s+(youtube\s+for|on\s+youtube\s+for)\s+(.+)$/i,
    /^search\s+(for\s+)?(.+?)\s+on\s+youtube$/i,
    /^youtube\s+(.+)$/i,
    /^play\s+(.+?)\s+on\s+youtube$/i,
  ];

  for (const pattern of youtubeSearchPatterns) {
    const match = normalized.match(pattern);
    if (match) {
      const query = (match[2] || match[1] || '').trim();
      if (!query || query === 'youtube') {
        return {
          category: 'ambiguous',
          rawText,
          normalizedText: normalized,
          clarificationPrompt: 'What would you like to search for on YouTube?',
        };
      }
      return {
        category: 'web_search',
        engine: 'youtube',
        query,
        rawText,
        normalizedText: normalized,
      };
    }
  }

  // Bare "search google" or "search youtube" without query
  if (/^search\s+(google|youtube)$/i.test(normalized) || /^search$/i.test(normalized)) {
    return {
      category: 'ambiguous',
      rawText,
      normalizedText: normalized,
      clarificationPrompt: 'What would you like to search for?',
    };
  }

  // Google searches
  const googleSearchPatterns = [
    /^search\s+(google\s+for|on\s+google\s+for|google\s+about)\s+(.+)$/i,
    /^search\s+(for\s+)?(.+?)\s+on\s+google$/i,
    /^(google|look\s+up|find)\s+(.+)$/i,
    /^search\s+(for\s+)?(.+)$/i,
  ];

  for (const pattern of googleSearchPatterns) {
    const match = normalized.match(pattern);
    if (match) {
      // Avoid matching "open google" as a search
      if (normalized.startsWith('open ') || normalized.startsWith('go to ')) {
        break;
      }
      const query = (match[2] || match[1] || '').trim();
      if (!query || query === 'google') {
        return {
          category: 'ambiguous',
          rawText,
          normalizedText: normalized,
          clarificationPrompt: 'What would you like to search for on Google?',
        };
      }
      return {
        category: 'web_search',
        engine: 'google',
        query,
        rawText,
        normalizedText: normalized,
      };
    }
  }

  // 4. Predefined Applications
  for (const item of APP_PATTERNS) {
    for (const pattern of item.patterns) {
      if (pattern.test(normalized)) {
        return {
          category: 'open_app',
          app: item.app,
          appName: item.appName,
          rawText,
          normalizedText: normalized,
        };
      }
    }
  }

  // 5. Predefined Websites
  for (const site of WEBSITE_PATTERNS) {
    for (const pattern of site.patterns) {
      if (pattern.test(normalized)) {
        return {
          category: 'open_website',
          url: site.url,
          siteName: site.siteName,
          rawText,
          normalizedText: normalized,
        };
      }
    }
  }

  // 6. Generic / Explicit URL or Website: "open [site.com]" or spoken "open [site] dot [tld]"
  const explicitSiteMatch = normalized.match(
    /^(open|launch|go\s+to|browse\s+to|visit)\s+([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/[^\s]*)?)$/i
  );
  const spokenDomainMatch = normalized.match(
    /^(open|launch|go\s+to|browse\s+to|visit)\s+([a-z0-9-]+)\s+dot\s+(com|org|net|io|edu|gov|dev|ai|co)$/i
  );
  const rawSiteTarget =
    explicitSiteMatch?.[2] ||
    (spokenDomainMatch ? `${spokenDomainMatch[2]}.${spokenDomainMatch[3]}` : '');

  if (rawSiteTarget) {
    const validation = sanitizeAndValidateUrl(rawSiteTarget);
    if (validation.isValid) {
      return {
        category: 'open_website',
        url: validation.url,
        siteName: validation.host,
        rawText,
        normalizedText: normalized,
      };
    }
  }

  // 7. Ambiguous "open" or "launch" with missing or unclear target
  if (/^(open|launch|start|go\s+to)$/i.test(normalized)) {
    return {
      category: 'ambiguous',
      rawText,
      normalizedText: normalized,
      clarificationPrompt: 'Which application or website would you like me to open?',
    };
  }

  // 8. Unsupported / Unknown Command
  return {
    category: 'unsupported',
    reason: `Command "${rawText.trim()}" (normalized: "${normalized}") did not match any allowlisted desktop action.`,
    rawText,
    normalizedText: normalized,
  };
}

/**
 * Format a concise human-readable intent label for structured logging.
 */
export function formatCommandIntent(command: ParsedCommand): string {
  switch (command.category) {
    case 'open_app':
      return `open_app:${command.app}`;
    case 'open_website':
      return `open_website:${command.url}`;
    case 'web_search':
      return `web_search:${command.engine}(query="${command.query}")`;
    case 'spotify_media':
      if (command.action === 'play_track') {
        return `spotify_media:play_track(track="${command.track}", artist="${command.artist}")`;
      }
      if (command.action === 'play_query') {
        return `spotify_media:play_query(query="${command.query}")`;
      }
      return `spotify_media:${command.action}`;
    case 'desktop_utility':
      return `desktop_utility:${command.action}`;
    case 'lifecycle':
      return `lifecycle:${command.action}`;
    case 'ambiguous':
      return 'ambiguous';
    case 'unsupported':
      return 'unsupported';
  }
}
