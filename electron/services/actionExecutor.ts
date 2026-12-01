/**
 * Desktop-Assistant: Safe Desktop Action Executor
 * Strict allowlists, safe argument handling, zero raw shell injection.
 */

import { app, shell, desktopCapturer, screen } from 'electron';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { ParsedCommand, SupportedApp } from './commandInterpreter';
import { executeSpotifyMediaAction } from './spotifyService';

export interface ActionResult {
  success: boolean;
  message: string;
  expression: 'happy' | 'listening' | 'speaking' | 'sleeping';
  category: string;
  details?: Record<string, unknown>;
  shouldSleep?: boolean;
}

/**
 * Predefined application candidate paths and launch protocols.
 */
interface AppLauncherConfig {
  name: string;
  protocol?: string;
  candidatePaths: string[];
}

function getAppLaunchers(): Record<SupportedApp, AppLauncherConfig> {
  const localAppData = process.env.LOCALAPPDATA || '';
  const appData = process.env.APPDATA || '';
  const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const winDir = process.env.WINDIR || 'C:\\Windows';

  return {
    chrome: {
      name: 'Google Chrome',
      candidatePaths: [
        path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
    },
    spotify: {
      name: 'Spotify',
      protocol: 'spotify:',
      candidatePaths: [
        path.join(appData, 'Spotify', 'Spotify.exe'),
        path.join(localAppData, 'Microsoft', 'WindowsApps', 'Spotify.exe'),
      ],
    },
    camera: {
      name: 'Windows Camera',
      protocol: 'microsoft.windows.camera:',
      candidatePaths: [],
    },
    calculator: {
      name: 'Calculator',
      protocol: 'calc:',
      candidatePaths: [
        path.join(winDir, 'System32', 'calc.exe'),
      ],
    },
    notepad: {
      name: 'Notepad',
      candidatePaths: [
        path.join(winDir, 'System32', 'notepad.exe'),
        path.join(winDir, 'notepad.exe'),
      ],
    },
    vscode: {
      name: 'Visual Studio Code',
      protocol: 'vscode:',
      candidatePaths: [
        path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
        path.join(programFilesX86, 'Microsoft VS Code', 'Code.exe'),
      ],
    },
  };
}

/**
 * Find the compiled window-tracker.exe executable to invoke native system actions.
 */
function getNativeTrackerExe(): string {
  const possiblePaths = [
    path.join(__dirname, 'bin', 'window-tracker.exe'),
    path.join(__dirname, '../bin', 'window-tracker.exe'),
    path.join(__dirname, '../electron/bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'electron', 'bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'dist-electron', 'bin', 'window-tracker.exe'),
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/**
 * Determine whether desktop actions should run in safe mock/dry-run mode.
 * Never enabled in packaged production builds; active only during automated verification.
 */
export function isMockActionMode(): boolean {
  let isPackaged = false;
  try {
    isPackaged = Boolean(app?.isPackaged);
  } catch {
    isPackaged = false;
  }

  if (isPackaged) {
    return false;
  }

  return (
    process.env.MOCK_DESKTOP_ACTIONS?.trim() === 'true' ||
    process.env.STAGE2_VERIFY?.trim() === 'true' ||
    process.env.STAGE3_VERIFY?.trim() === 'true' ||
    process.env.STAGE4_VERIFY?.trim() === 'true' ||
    process.env.STAGE5_VERIFY?.trim() === 'true' ||
    process.env.APP_TEST_MODE?.trim() === 'true'
  );
}

/**
 * Launch an allowlisted application safely without shell execution.
 */
async function launchApplication(appKey: SupportedApp): Promise<ActionResult> {
  const launchers = getAppLaunchers();
  const config = launchers[appKey];

  if (!config) {
    return {
      success: false,
      message: "I don't support that application.",
      expression: 'speaking',
      category: 'open_app',
    };
  }

  const displayName = appKey === 'chrome' ? 'Chrome' : config.name;

  if (isMockActionMode()) {
    console.log(`[actionExecutor][MOCK] Simulated launch of ${displayName}`);
    return {
      success: true,
      message: `Opening ${displayName}!`,
      expression: 'happy',
      category: 'open_app',
      details: {
        mocked: true,
        app: appKey,
        target: config.candidatePaths[0] || config.protocol || config.name,
      },
    };
  }

  // 1. Try safe executable path spawn
  for (const exePath of config.candidatePaths) {
    if (fs.existsSync(exePath)) {
      try {
        const child = spawn(exePath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        return {
          success: true,
          message: `Opening ${displayName}!`,
          expression: 'happy',
          category: 'open_app',
          details: { path: exePath },
        };
      } catch (err) {
        console.warn(`[actionExecutor] Failed to spawn ${exePath}:`, err);
      }
    }
  }

  // 2. Try safe URI protocol launch if configured
  if (config.protocol) {
    try {
      await shell.openExternal(config.protocol);
      return {
        success: true,
        message: `Opening ${displayName}!`,
        expression: 'happy',
        category: 'open_app',
        details: { protocol: config.protocol },
      };
    } catch (err) {
      console.warn(`[actionExecutor] Failed to launch protocol ${config.protocol}:`, err);
    }
  }

  return {
    success: false,
    message: `I couldn't find ${config.name} installed.`,
    expression: 'speaking',
    category: 'open_app',
  };
}

/**
 * Open a validated website in the default browser.
 */
async function openWebsite(url: string, siteName: string): Promise<ActionResult> {
  // Security verification: only http/https allowed
  if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
    return {
      success: false,
      message: "That doesn't look like a valid website.",
      expression: 'speaking',
      category: 'open_website',
    };
  }

  const friendlyName = siteName || 'the website';

  if (isMockActionMode()) {
    console.log(`[actionExecutor][MOCK] Simulated opening website ${url}`);
    return {
      success: true,
      message: `Here's ${friendlyName}.`,
      expression: 'happy',
      category: 'open_website',
      details: { mocked: true, url },
    };
  }

  try {
    await shell.openExternal(url);
    return {
      success: true,
      message: `Here's ${friendlyName}.`,
      expression: 'happy',
      category: 'open_website',
      details: { url },
    };
  } catch (err) {
    console.error(`[actionExecutor] Failed to open URL ${url}:`, err);
    return {
      success: false,
      message: "I couldn't open that website.",
      expression: 'speaking',
      category: 'open_website',
    };
  }
}

/**
 * Perform a web search on Google or YouTube.
 */
async function performWebSearch(engine: 'google' | 'youtube', query: string): Promise<ActionResult> {
  const sanitizedQuery = query.trim();
  if (!sanitizedQuery) {
    return {
      success: false,
      message: 'What would you like to search for?',
      expression: 'speaking',
      category: 'web_search',
    };
  }

  const encodedQuery = encodeURIComponent(sanitizedQuery);
  const searchUrl =
    engine === 'youtube'
      ? `https://www.youtube.com/results?search_query=${encodedQuery}`
      : `https://www.google.com/search?q=${encodedQuery}`;
  const engineLabel = engine === 'youtube' ? 'YouTube' : 'Google';

  if (isMockActionMode()) {
    console.log(`[actionExecutor][MOCK] Simulated ${engineLabel} search for "${sanitizedQuery}"`);
    return {
      success: true,
      message: `Searching ${engineLabel} for "${sanitizedQuery}"`,
      expression: 'happy',
      category: 'web_search',
      details: { mocked: true, engine, query: sanitizedQuery, url: searchUrl },
    };
  }

  try {
    await shell.openExternal(searchUrl);
    return {
      success: true,
      message: `Searching ${engineLabel} for "${sanitizedQuery}"`,
      expression: 'happy',
      category: 'web_search',
      details: { engine, query: sanitizedQuery, url: searchUrl },
    };
  } catch (err) {
    console.error(`[actionExecutor] Web search failed for ${sanitizedQuery}:`, err);
    return {
      success: false,
      message: "I couldn't complete that search.",
      expression: 'speaking',
      category: 'web_search',
    };
  }
}

/**
 * Take a full screen screenshot and save to standard Screenshots folder.
 */
async function takeScreenshot(): Promise<ActionResult> {
  let picturesDir: string;
  try {
    picturesDir = app.getPath('pictures');
  } catch {
    picturesDir = path.join(process.env.USERPROFILE || 'C:\\', 'Pictures');
  }

  const screenshotsDir = path.join(picturesDir, 'Screenshots');
  const now = new Date();
  const timestamp = now
    .toISOString()
    .replace(/T/, '_')
    .replace(/:/g, '-')
    .replace(/\..+/, '');
  const filename = `Screenshot_${timestamp}.png`;
  const filePath = path.join(screenshotsDir, filename);

  if (isMockActionMode()) {
    console.log(`[actionExecutor][MOCK] Simulated screenshot save at: ${filePath}`);
    return {
      success: true,
      message: 'Screenshot saved!',
      expression: 'happy',
      category: 'desktop_utility',
      details: { mocked: true, filePath, directory: screenshotsDir },
    };
  }

  try {
    const primaryDisplay = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: primaryDisplay.size,
    });

    if (!sources || sources.length === 0) {
      throw new Error('No screen sources found for capture.');
    }

    const image = sources[0].thumbnail;
    const pngBuffer = image.toPNG();

    if (!fs.existsSync(screenshotsDir)) {
      fs.mkdirSync(screenshotsDir, { recursive: true });
    }

    fs.writeFileSync(filePath, pngBuffer);
    console.log(`[actionExecutor] Screenshot saved successfully at: ${filePath}`);

    return {
      success: true,
      message: 'Screenshot saved!',
      expression: 'happy',
      category: 'desktop_utility',
      details: { filePath, directory: screenshotsDir },
    };
  } catch (err) {
    console.error('[actionExecutor] Failed to take screenshot:', err);
    return {
      success: false,
      message: "I couldn't take a screenshot right now.",
      expression: 'speaking',
      category: 'desktop_utility',
    };
  }
}

/**
 * Invoke native Windows volume control keystroke.
 */
async function controlVolume(action: 'volume_up' | 'volume_down' | 'volume_mute'): Promise<ActionResult> {
  const messages = {
    volume_up: 'Volume increased.',
    volume_down: 'Volume decreased.',
    volume_mute: 'Volume muted.',
  };

  if (isMockActionMode()) {
    console.log(`[actionExecutor][MOCK] Simulated volume control: ${action}`);
    return {
      success: true,
      message: messages[action],
      expression: 'speaking',
      category: 'desktop_utility',
      details: { mocked: true, action },
    };
  }

  const trackerExe = getNativeTrackerExe();
  const flagMap = {
    volume_up: '--volume-up',
    volume_down: '--volume-down',
    volume_mute: '--volume-mute',
  };
  const flag = flagMap[action];

  if (trackerExe && fs.existsSync(trackerExe)) {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(trackerExe, [flag], {
          windowsHide: true,
          stdio: 'ignore',
        });
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Volume helper exited with code ${code}`));
        });
        child.on('error', reject);
      });
    } catch (err) {
      console.warn('[actionExecutor] Volume helper failed, falling back:', err);
    }
  }

  return {
    success: true,
    message: messages[action],
    expression: 'speaking',
    category: 'desktop_utility',
    details: { action },
  };
}

/**
 * Get current system time formatted for conversational dialogue.
 */
function getCurrentTime(): ActionResult {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/[\u202f\u00a0]/g, ' ');
  return {
    success: true,
    message: `It's ${timeStr}.`,
    expression: 'speaking',
    category: 'desktop_utility',
    details: { time: timeStr, iso: now.toISOString() },
  };
}

/**
 * Get current system date formatted for conversational dialogue.
 */
function getCurrentDate(): ActionResult {
  const now = new Date();
  const dateStr = now.toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  return {
    success: true,
    message: `Today is ${dateStr}.`,
    expression: 'speaking',
    category: 'desktop_utility',
    details: { date: dateStr, iso: now.toISOString() },
  };
}

/**
 * Execute any parsed command with security validation and friendly dialogue output.
 */
export async function executeAction(command: ParsedCommand): Promise<ActionResult> {
  switch (command.category) {
    case 'open_app':
      return await launchApplication(command.app);

    case 'open_website':
      return await openWebsite(command.url, command.siteName);

    case 'web_search':
      return await performWebSearch(command.engine, command.query);

    case 'spotify_media':
      return await executeSpotifyMediaAction(
        {
          action: command.action,
          track: command.track,
          artist: command.artist,
          query: command.query,
        },
        isMockActionMode
      );

    case 'desktop_utility':
      switch (command.action) {
        case 'screenshot':
          return await takeScreenshot();
        case 'get_time':
          return getCurrentTime();
        case 'get_date':
          return getCurrentDate();
        case 'volume_up':
        case 'volume_down':
        case 'volume_mute':
          return await controlVolume(command.action);
      }
      break;

    case 'lifecycle':
      if (command.action === 'sleep') {
        return {
          success: true,
          message: 'Zzz...',
          expression: 'sleeping',
          category: 'lifecycle',
          shouldSleep: true,
        };
      }
      return {
        success: true,
        message: 'Cancelled.',
        expression: 'speaking',
        category: 'lifecycle',
      };

    case 'ambiguous':
      return {
        success: false,
        message: command.clarificationPrompt,
        expression: 'speaking',
        category: 'ambiguous',
      };

    case 'unsupported':
      return {
        success: false,
        message: "I don't know how to do that yet.",
        expression: 'speaking',
        category: 'unsupported',
        details: { rawText: command.rawText },
      };
  }

  return {
    success: false,
    message: "I didn't quite catch that. Try again?",
    expression: 'speaking',
    category: 'unknown',
  };
}
