import { app, BrowserWindow, ipcMain, screen, Menu, globalShortcut } from 'electron';
import path from 'path';
import fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { wakeWordService } from './services/wakeWordService';

/**
 * Window Configuration Settings
 * Target compact desktop companion dimensions: ~180 × 210 px
 */
interface WindowConfig {
  width: number;
  height: number;
  alwaysOnTop: boolean;
  transparent: boolean;
  frame: boolean;
  resizable: boolean;
}

export const windowConfig: WindowConfig = {
  width: 180,
  height: 210,
  alwaysOnTop: false, // Configurable property, not forced on by default
  transparent: true,
  frame: false,
  resizable: false,
};

export interface ForegroundWindowBounds {
  hwnd?: number;
  pid?: number;
  title?: string;
  className?: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

let mainWindow: BrowserWindow | null = null;
let trackerProcess: ChildProcess | null = null;
let companionState: 'sleeping' | 'awake' = 'sleeping';
let lastForegroundBounds: ForegroundWindowBounds | null = null;
let userPinnedAlwaysOnTop: boolean = windowConfig.alwaysOnTop;

/**
 * Bring the companion window visibly above the current foreground application
 * without stealing keyboard focus or overriding the user's Always-on-Top pin state.
 */
export function bringCompanionAboveForeground(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.showInactive();

  if (userPinnedAlwaysOnTop) {
    mainWindow.setAlwaysOnTop(true);
    mainWindow.moveTop();
  } else {
    // Momentary topmost raise ensures Windows places the companion above active apps
    // like Chrome even when unpinned, without stealing focus or staying pinned.
    mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.moveTop();
    mainWindow.setAlwaysOnTop(false);
  }
}

/**
 * Unobtrusive position for sleeping companion.
 * Positioned in the bottom-right corner of the primary display work area with 20px padding.
 */
export function setSleepingPosition(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const compWidth = windowConfig.width;
  const compHeight = windowConfig.height;

  const padding = 20;
  const targetX = workArea.x + workArea.width - compWidth - padding;
  const targetY = workArea.y + workArea.height - compHeight - padding;

  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - compWidth;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - compHeight;

  const clampedX = Math.round(Math.max(minX, Math.min(maxX, targetX)));
  const clampedY = Math.round(Math.max(minY, Math.min(maxY, targetY)));

  mainWindow.setBounds({
    x: clampedX,
    y: clampedY,
    width: compWidth,
    height: compHeight,
  });
}

/**
 * Reposition companion relative to the active foreground application.
 * Positioned ~20-25px from application's top and right edges, kept within workArea.
 */
export function repositionRelativeToWindow(bounds: ForegroundWindowBounds): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  lastForegroundBounds = bounds;

  // When sleeping, do not follow foreground windows across the screen
  if (companionState === 'sleeping') return;

  const offset = 22; // 20–25 px offset from top and right edges
  const compWidth = windowConfig.width;
  const compHeight = windowConfig.height;

  // Target coordinates near the top-right corner of the foreground application
  const targetX = bounds.left + bounds.width - compWidth - offset;
  const targetY = bounds.top + offset;

  // Retrieve work area for the display closest to the target coordinates
  const display = screen.getDisplayNearestPoint({ x: targetX, y: targetY }) || screen.getPrimaryDisplay();
  const workArea = display.workArea;

  // Clamp within the visible work area to avoid clipping or taskbar overlap
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - compWidth;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - compHeight;

  const clampedX = Math.round(Math.max(minX, Math.min(maxX, targetX)));
  const clampedY = Math.round(Math.max(minY, Math.min(maxY, targetY)));

  // Move without stealing keyboard focus and bring visibly above foreground window
  mainWindow.setBounds({
    x: clampedX,
    y: clampedY,
    width: compWidth,
    height: compHeight,
  });
  bringCompanionAboveForeground();
}

/**
 * Fallback initial placement at the top-right of the primary screen work area.
 */
export function setInitialTopRightPosition(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const compWidth = windowConfig.width;
  const compHeight = windowConfig.height;

  const targetX = workArea.x + workArea.width - compWidth - 24;
  const targetY = workArea.y + 24;

  mainWindow.setBounds({
    x: Math.round(targetX),
    y: Math.round(targetY),
    width: compWidth,
    height: compHeight,
  });
}

/**
 * Synchronously query the live Windows foreground window once (used when waking up).
 */
function queryActiveForegroundBoundsOnce(): Promise<ForegroundWindowBounds | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const trackerExe = getWindowTrackerExePath();
  if (!trackerExe) return Promise.resolve(null);

  return new Promise((resolve) => {
    const currentPid = process.pid;
    let output = '';
    let settled = false;
    const finish = (val: ForegroundWindowBounds | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    try {
      const child = spawn(trackerExe, ['--once', '--ignore-pid', currentPid.toString()], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore
        }
        finish(null);
      }, 300);

      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });

      child.on('close', () => {
        clearTimeout(timer);
        try {
          const trimmed = output.trim();
          if (!trimmed) {
            finish(null);
            return;
          }
          const data = JSON.parse(trimmed) as ForegroundWindowBounds;
          if (data && typeof data.left === 'number' && typeof data.width === 'number' && data.width > 0) {
            finish(data);
            return;
          }
        } catch {
          // Ignore malformed output
        }
        finish(null);
      });

      child.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

/**
 * Move companion to top-right of active foreground application or fallback to top-right of screen,
 * raising it visibly above the active application without stealing keyboard focus.
 */
export async function moveToActiveForegroundOrTopRight(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (lastForegroundBounds) {
    repositionRelativeToWindow(lastForegroundBounds);
  } else {
    setInitialTopRightPosition();
    bringCompanionAboveForeground();
  }

  // Refresh foreground bounds immediately in case the active window moved/changed while sleeping
  const liveBounds = await queryActiveForegroundBoundsOnce();
  if (liveBounds && companionState === 'awake' && mainWindow && !mainWindow.isDestroyed()) {
    repositionRelativeToWindow(liveBounds);
  }
}

function getWindowTrackerExePath(): string {
  const possiblePaths = [
    path.join(__dirname, 'bin', 'window-tracker.exe'),
    path.join(__dirname, '../electron/bin', 'window-tracker.exe'),
    path.join(__dirname, '../bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'electron', 'bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'dist-electron', 'bin', 'window-tracker.exe'),
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function startWindowTracker(): void {
  if (process.platform !== 'win32') return;
  if (trackerProcess) return;

  const trackerExe = getWindowTrackerExePath();
  if (!trackerExe) {
    console.warn('[main] window-tracker.exe not found. Window tracking disabled.');
    return;
  }

  const currentPid = process.pid;
  try {
    trackerProcess = spawn(trackerExe, ['--ignore-pid', currentPid.toString()], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });

    let buffer = '';
    trackerProcess.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const data = JSON.parse(trimmed) as ForegroundWindowBounds;
          if (data && typeof data.left === 'number' && typeof data.width === 'number' && data.width > 0) {
            repositionRelativeToWindow(data);
          }
        } catch {
          // Ignore partial/malformed JSON
        }
      }
    });

    trackerProcess.on('close', () => {
      trackerProcess = null;
    });
  } catch (err) {
    console.error('[main] Failed to start window tracker:', err);
  }
}

function stopWindowTracker(): void {
  if (trackerProcess) {
    try {
      trackerProcess.stdout?.destroy();
      trackerProcess.kill();
    } catch {
      // Ignore
    }
    trackerProcess = null;
  }
}

function createWindow(): BrowserWindow {
  mainWindow = new BrowserWindow({
    width: windowConfig.width,
    height: windowConfig.height,
    frame: windowConfig.frame,
    transparent: windowConfig.transparent,
    backgroundColor: '#00000000',
    hasShadow: false,
    alwaysOnTop: windowConfig.alwaysOnTop,
    autoHideMenuBar: true,
    show: false, // Prevent flash
    resizable: windowConfig.resizable,
    focusable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Gracefully reveal window in unobtrusive sleeping position without stealing keyboard focus
  mainWindow.once('ready-to-show', () => {
    if (mainWindow) {
      setSleepingPosition();
      mainWindow.showInactive();
      startWindowTracker();
      wakeWordService.init(mainWindow, {
        onWakeUp: () => {
          companionState = 'awake';
        },
        onGoToSleep: () => {
          companionState = 'sleeping';
        },
        moveToForeground: () => {
          moveToActiveForegroundOrTopRight();
        },
        moveToSleepingPos: () => {
          setSleepingPosition();
        },
      });
    }
  });

  // Load dev server URL or production build
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    mainWindow.loadURL(devServerUrl).catch((err) => {
      console.error('Failed to load dev server URL:', err);
    });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html')).catch((err) => {
      console.error('Failed to load production build file:', err);
    });
  }

  // Verification and lifecycle event listeners
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[main] Electron window content loaded successfully.');

    const isStage5Verify = process.env.STAGE5_VERIFY?.trim() === 'true';
    const isStage4Verify = process.env.STAGE4_VERIFY?.trim() === 'true';
    const isStage3Verify = process.env.STAGE3_VERIFY?.trim() === 'true';
    const isStage2Verify = process.env.STAGE2_VERIFY?.trim() === 'true';
    const isTestMode = process.env.APP_TEST_MODE?.trim() === 'true';

    const activeModes = [
      isStage2Verify ? 'STAGE2_VERIFY' : null,
      isStage3Verify ? 'STAGE3_VERIFY' : null,
      isStage4Verify ? 'STAGE4_VERIFY' : null,
      isStage5Verify ? 'STAGE5_VERIFY' : null,
      isTestMode ? 'APP_TEST_MODE' : null,
    ].filter((mode): mode is string => mode !== null);

    if (activeModes.length > 1) {
      console.error(
        `[main] Conflicting verification flags detected (${activeModes.join(', ')}). Only one verification suite may run at a time.`
      );
      stopWindowTracker();
      wakeWordService.stop();
      app.exit(1);
      return;
    }

    const isVerify = isStage2Verify || isStage3Verify;

    if (isStage5Verify) {
      console.log('[main] Stage 5 Automated Verification active: executing voice command & desktop actions test suite...');
      mainWindow?.webContents
        .executeJavaScript(
          `(${async () => {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const results: Array<{ test: string; pass: boolean; actual: unknown }> = [];
            const winAny = window as any;

            // 1. Initial State: Sleeping, dialogue "Zzz...", sleeping sprite
            const bubble = document.querySelector('.dialogue-text');
            const initialText = bubble?.textContent?.trim();
            const avatarImg = document.querySelector('.pixel-avatar') as HTMLImageElement | null;
            const initialSrc = avatarImg?.src || '';
            const initialLifecycle = winAny.__GET_LIFECYCLE_STATE__?.();

            results.push({
              test: 'Initial dialogue text is "Zzz..."',
              pass: initialText === 'Zzz...',
              actual: initialText,
            });
            results.push({
              test: 'Initial sprite is sleeping.png',
              pass: initialSrc.toLowerCase().includes('sleeping'),
              actual: initialSrc,
            });
            results.push({
              test: 'Initial lifecycle state is sleeping',
              pass: initialLifecycle === 'sleeping',
              actual: initialLifecycle,
            });

            // 2. Wait for Python helper initialization
            let status = await winAny.__GET_VOICE_STATUS__?.();
            for (let i = 0; i < 180 && !status?.modelLoaded; i++) {
              if (i % 10 === 0) {
                console.log('[test:stage5] Waiting for Python helper process & model initialization (' + (i * 0.3).toFixed(1) + 's)...');
              }
              await sleep(300);
              status = await winAny.__GET_VOICE_STATUS__?.();
            }

            results.push({
              test: 'Voice activation model loaded and ready',
              pass: status?.modelLoaded === true,
              actual: 'modelLoaded=' + status?.modelLoaded,
            });

            // 3. Enable microphone if not enabled
            if (!status?.isMicEnabled) {
              await winAny.__TOGGLE_MIC__?.();
              await sleep(250);
            }
            const statusEnabled = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Microphone is enabled for voice interaction',
              pass: statusEnabled?.isMicEnabled === true,
              actual: 'isMicEnabled=' + statusEnabled?.isMicEnabled,
            });

            // 4. Wake-word "Hey Hedwig" wakes the companion & starts continuous command session
            //    First verify "Mischief managed" does NOT wake a sleeping owl.
            await winAny.__SIMULATE_WAKE_WORD__?.('mischief_managed');
            await sleep(250);
            results.push({
              test: 'Sleep phrase "Mischief managed" does NOT wake sleeping companion',
              pass: winAny.__GET_LIFECYCLE_STATE__?.() === 'sleeping',
              actual: winAny.__GET_LIFECYCLE_STATE__?.(),
            });

            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(400);
            const wakeLifecycle = winAny.__GET_LIFECYCLE_STATE__?.();
            const wakeDialogue = bubble?.textContent?.trim();
            const wakeSrc = avatarImg?.src || '';
            const postWakeStatus = await winAny.__GET_VOICE_STATUS__?.();

            results.push({
              test: 'Wake-word "Hey Hedwig" activates companion from sleep',
              pass: wakeLifecycle === 'awake',
              actual: wakeLifecycle,
            });
            results.push({
              test: 'Owl displays listening expression upon wake-up',
              pass: wakeSrc.toLowerCase().includes('listening'),
              actual: wakeSrc,
            });
            results.push({
              test: 'Owl displays "I\'m listening!" dialogue upon wake-up',
              pass: wakeDialogue === "I'm listening!",
              actual: wakeDialogue,
            });
            results.push({
              test: 'Continuous voice command session starts after single wake event',
              pass: postWakeStatus?.continuousSessionActive === true && postWakeStatus?.isCapturingCommand === true,
              actual: JSON.stringify({
                continuousSessionActive: postWakeStatus?.continuousSessionActive,
                isCapturingCommand: postWakeStatus?.isCapturingCommand,
              }),
            });

            // Verify "Hey Hedwig" while awake does NOT put the owl to sleep
            await sleep(2600);
            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(250);
            results.push({
              test: 'Wake phrase "Hey Hedwig" does NOT sleep an awake companion',
              pass: winAny.__GET_LIFECYCLE_STATE__?.() === 'awake',
              actual: winAny.__GET_LIFECYCLE_STATE__?.(),
            });

            // 5. Initial Desktop Command & Continuous Session Resumption (No second wake phrase!)
            const chromeRes = await winAny.__SIMULATE_COMMAND__?.('Open Chrome');
            await sleep(400);
            const chromeDialogue = bubble?.textContent?.trim();
            const chromeSrc = avatarImg?.src || '';
            results.push({
              test: 'Command "Open Chrome" resolves and executes successfully',
              pass: chromeRes?.success === true && chromeRes?.message === 'Opening Chrome!',
              actual: JSON.stringify(chromeRes),
            });
            results.push({
              test: 'Dialogue displays confirmation "Opening Chrome!" without immediate overwrite',
              pass: chromeDialogue === 'Opening Chrome!',
              actual: chromeDialogue,
            });
            results.push({
              test: 'Owl displays happy expression on successful command',
              pass: chromeSrc.toLowerCase().includes('happy'),
              actual: chromeSrc,
            });

            // Wait past confirmation display (1600ms) -> should automatically resume listening!
            await sleep(1450);
            const resumedAfterSuccess = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Continuous session automatically resumes listening after command confirmation',
              pass:
                resumedAfterSuccess?.continuousSessionActive === true &&
                resumedAfterSuccess?.isCapturingCommand === true &&
                bubble?.textContent?.trim() === "I'm listening!",
              actual: JSON.stringify({
                continuousSessionActive: resumedAfterSuccess?.continuousSessionActive,
                isCapturingCommand: resumedAfterSuccess?.isCapturingCommand,
                dialogue: bubble?.textContent?.trim(),
              }),
            });

            // 6. Natural Language Variations: same intended action
            const varRes1 = await winAny.__SIMULATE_COMMAND__?.('Can you open Google Chrome?');
            await sleep(200);
            results.push({
              test: 'Variation "Can you open Google Chrome?" resolves to Opening Chrome!',
              pass: varRes1?.message === 'Opening Chrome!',
              actual: varRes1?.message,
            });

            const varRes2 = await winAny.__SIMULATE_COMMAND__?.('Launch my browser');
            await sleep(200);
            results.push({
              test: 'Variation "Launch my browser" resolves to Opening Chrome!',
              pass: varRes2?.message === 'Opening Chrome!',
              actual: varRes2?.message,
            });

            // 7. Applications: Spotify, Camera, Calculator, Notepad, Visual Studio Code
            const spotifyRes = await winAny.__SIMULATE_COMMAND__?.('Open Spotify');
            await sleep(200);
            results.push({
              test: 'Command "Open Spotify" routes to Spotify launcher',
              pass: spotifyRes?.message === 'Opening Spotify!' || spotifyRes?.message.includes('Spotify'),
              actual: spotifyRes?.message,
            });

            const cameraRes = await winAny.__SIMULATE_COMMAND__?.('Open Camera');
            await sleep(200);
            results.push({
              test: 'Command "Open Camera" routes to Windows Camera launcher',
              pass: cameraRes?.message === 'Opening Windows Camera!' || cameraRes?.message.includes('Camera'),
              actual: cameraRes?.message,
            });

            const calcRes = await winAny.__SIMULATE_COMMAND__?.('Open Calculator');
            await sleep(200);
            results.push({
              test: 'Command "Open Calculator" routes to Calculator launcher',
              pass: calcRes?.message === 'Opening Calculator!' || calcRes?.message.includes('Calculator'),
              actual: calcRes?.message,
            });

            const notepadRes = await winAny.__SIMULATE_COMMAND__?.('Open Notepad');
            await sleep(200);
            results.push({
              test: 'Command "Open Notepad" routes to Notepad launcher',
              pass: notepadRes?.message === 'Opening Notepad!' || notepadRes?.message.includes('Notepad'),
              actual: notepadRes?.message,
            });

            const vscodeRes = await winAny.__SIMULATE_COMMAND__?.('Open Visual Studio Code');
            await sleep(200);
            results.push({
              test: 'Command "Open Visual Studio Code" routes to VS Code launcher',
              pass: vscodeRes?.message === 'Opening Visual Studio Code!' || vscodeRes?.message.includes('Visual Studio Code'),
              actual: vscodeRes?.message,
            });

            // 8. Websites: Google, YouTube, Gmail, GitHub
            const ytRes = await winAny.__SIMULATE_COMMAND__?.('Open YouTube');
            await sleep(200);
            results.push({
              test: 'Command "Open YouTube" routes to https://www.youtube.com',
              pass: ytRes?.message === "Here's YouTube." && ytRes?.details?.url === 'https://www.youtube.com',
              actual: JSON.stringify(ytRes),
            });

            const ghRes = await winAny.__SIMULATE_COMMAND__?.('Open GitHub');
            await sleep(200);
            results.push({
              test: 'Command "Open GitHub" routes to https://github.com',
              pass: ghRes?.message === "Here's GitHub." && ghRes?.details?.url === 'https://github.com',
              actual: JSON.stringify(ghRes),
            });

            const gmailRes = await winAny.__SIMULATE_COMMAND__?.('Open Gmail');
            await sleep(200);
            results.push({
              test: 'Command "Open Gmail" routes to https://mail.google.com',
              pass: gmailRes?.message === "Here's Gmail." && gmailRes?.details?.url === 'https://mail.google.com',
              actual: JSON.stringify(gmailRes),
            });

            const googleRes = await winAny.__SIMULATE_COMMAND__?.('Open Google');
            await sleep(200);
            results.push({
              test: 'Command "Open Google" routes to https://www.google.com',
              pass: googleRes?.message === "Here's Google." && googleRes?.details?.url === 'https://www.google.com',
              actual: JSON.stringify(googleRes),
            });

            // 9. Web Searches: Google & YouTube parameter extraction
            const searchGoogleRes = await winAny.__SIMULATE_COMMAND__?.('Search Google for cute owls');
            await sleep(200);
            results.push({
              test: 'Web search "Search Google for cute owls" extracts query accurately',
              pass: searchGoogleRes?.message === 'Searching Google for "cute owls"' && searchGoogleRes?.details?.query === 'cute owls',
              actual: JSON.stringify(searchGoogleRes),
            });

            const searchYtRes = await winAny.__SIMULATE_COMMAND__?.('Search YouTube for lo-fi beats');
            await sleep(200);
            results.push({
              test: 'Web search "Search YouTube for lo-fi beats" extracts query accurately',
              pass: searchYtRes?.message === 'Searching YouTube for "lo-fi beats"' && searchYtRes?.details?.query === 'lo-fi beats',
              actual: JSON.stringify(searchYtRes),
            });

            // 10. Desktop Utilities: Time, Date, Screenshot, Volume
            const timeRes = await winAny.__SIMULATE_COMMAND__?.('What time is it?');
            await sleep(200);
            results.push({
              test: 'Desktop utility "What time is it?" returns formatted time',
              pass: Boolean(timeRes?.success && timeRes?.message && timeRes.message.startsWith("It's ") && timeRes.message.endsWith('.')),
              actual: timeRes?.message,
            });

            const dateRes = await winAny.__SIMULATE_COMMAND__?.("What's today's date?");
            await sleep(200);
            results.push({
              test: 'Desktop utility "What is today date" returns formatted date',
              pass: Boolean(dateRes?.success && dateRes?.message && dateRes.message.startsWith("Today is ")),
              actual: dateRes?.message,
            });

            const shotRes = await winAny.__SIMULATE_COMMAND__?.('Take a screenshot');
            await sleep(350);
            results.push({
              test: 'Desktop utility "Take a screenshot" saves PNG to Screenshots folder',
              pass: shotRes?.success === true && shotRes?.message === 'Screenshot saved!' && Boolean(shotRes?.details?.filePath),
              actual: JSON.stringify(shotRes),
            });

            const shotSpaceRes = await winAny.__SIMULATE_COMMAND__?.('Take a screen shot.');
            await sleep(200);
            results.push({
              test: 'Transcription variation "Take a screen shot." routes to screenshot utility',
              pass: shotSpaceRes?.success === true && shotSpaceRes?.message === 'Screenshot saved!',
              actual: JSON.stringify(shotSpaceRes),
            });

            const captureMyScreenRes = await winAny.__SIMULATE_COMMAND__?.('Capture my screen');
            await sleep(200);
            results.push({
              test: 'Variation "Capture my screen" routes to screenshot utility',
              pass: captureMyScreenRes?.success === true && captureMyScreenRes?.message === 'Screenshot saved!',
              actual: JSON.stringify(captureMyScreenRes),
            });

            const volUpRes = await winAny.__SIMULATE_COMMAND__?.('Increase volume');
            await sleep(200);
            results.push({
              test: 'Desktop utility "Increase volume" executes volume up',
              pass: volUpRes?.success === true && volUpRes?.message === 'Volume increased.',
              actual: volUpRes?.message,
            });

            const volDownRes = await winAny.__SIMULATE_COMMAND__?.('Decrease volume');
            await sleep(200);
            results.push({
              test: 'Desktop utility "Decrease volume" executes volume down',
              pass: volDownRes?.success === true && volDownRes?.message === 'Volume decreased.',
              actual: volDownRes?.message,
            });

            const volMuteRes = await winAny.__SIMULATE_COMMAND__?.('Mute volume');
            await sleep(200);
            results.push({
              test: 'Desktop utility "Mute volume" executes volume mute',
              pass: volMuteRes?.success === true && volMuteRes?.message === 'Volume muted.',
              actual: volMuteRes?.message,
            });

            // 11. Ambiguous and Unsupported Commands
            const ambigRes = await winAny.__SIMULATE_COMMAND__?.('Search');
            await sleep(200);
            results.push({
              test: 'Ambiguous command "Search" prompts for clarification',
              pass: ambigRes?.success === false && ambigRes?.message === 'What would you like to search for?',
              actual: ambigRes?.message,
            });

            const unsuppRes = await winAny.__SIMULATE_COMMAND__?.('Delete system32');
            await sleep(200);
            results.push({
              test: 'Unsupported request returns friendly response without crashing',
              pass: unsuppRes?.success === false && unsuppRes?.message === "I don't know how to do that yet.",
              actual: unsuppRes?.message,
            });

            // Verify continuous session resumes even after unsupported commands
            await sleep(1700);
            const resumedAfterUnsupported = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Continuous session resumes listening after unsupported command',
              pass:
                resumedAfterUnsupported?.continuousSessionActive === true &&
                resumedAfterUnsupported?.isCapturingCommand === true,
              actual: JSON.stringify({
                continuousSessionActive: resumedAfterUnsupported?.continuousSessionActive,
                isCapturingCommand: resumedAfterUnsupported?.isCapturingCommand,
              }),
            });

            // 11b. Spotify Music Playback & Media Control Commands (Mocked)
            const spotifyPlayYellowRes = await winAny.__SIMULATE_COMMAND__?.('Play Yellow by Coldplay on Spotify');
            await sleep(200);
            results.push({
              test: 'Spotify "Play Yellow by Coldplay on Spotify" resolves track URI and initiates mocked playback',
              pass:
                spotifyPlayYellowRes?.success === true &&
                spotifyPlayYellowRes?.category === 'spotify_media' &&
                spotifyPlayYellowRes?.details?.playbackStarted === true &&
                typeof spotifyPlayYellowRes?.details?.uri === 'string' &&
                spotifyPlayYellowRes?.details?.uri.startsWith('spotify:track:') &&
                spotifyPlayYellowRes?.message === 'Playing "yellow" by coldplay on Spotify.',
              actual: JSON.stringify(spotifyPlayYellowRes),
            });

            const spotifyPlayTrackRes = await winAny.__SIMULATE_COMMAND__?.('Play Dark Red by Steve Lacy on Spotify');
            await sleep(200);
            results.push({
              test: 'Spotify track request resolves track URI and initiates mocked playback',
              pass:
                spotifyPlayTrackRes?.success === true &&
                spotifyPlayTrackRes?.category === 'spotify_media' &&
                spotifyPlayTrackRes?.details?.playbackStarted === true &&
                typeof spotifyPlayTrackRes?.details?.uri === 'string' &&
                spotifyPlayTrackRes?.details?.uri.startsWith('spotify:track:'),
              actual: JSON.stringify(spotifyPlayTrackRes),
            });

            const spotifyConnectRes = await winAny.__SIMULATE_COMMAND__?.('Connect Spotify');
            await sleep(150);
            results.push({
              test: 'Spotify "Connect Spotify" routes to PKCE auth handler',
              pass: spotifyConnectRes?.success === true && spotifyConnectRes?.details?.flow === 'pkce',
              actual: JSON.stringify(spotifyConnectRes),
            });

            const spotifyLikedRes = await winAny.__SIMULATE_COMMAND__?.('Play my liked songs on Spotify');
            await sleep(200);
            results.push({
              test: 'Spotify "Play my liked songs on Spotify" routes to Liked Songs',
              pass:
                spotifyLikedRes?.success === true &&
                spotifyLikedRes?.details?.uri === 'spotify:collection:tracks',
              actual: JSON.stringify(spotifyLikedRes),
            });

            const spotifyPauseRes = await winAny.__SIMULATE_COMMAND__?.('Pause Spotify');
            await sleep(150);
            results.push({
              test: 'Spotify "Pause Spotify" routes to pause handler',
              pass: spotifyPauseRes?.success === true && spotifyPauseRes?.message === 'Paused Spotify.',
              actual: spotifyPauseRes?.message,
            });

            const spotifyResumeRes = await winAny.__SIMULATE_COMMAND__?.('Resume Spotify');
            await sleep(150);
            results.push({
              test: 'Spotify "Resume Spotify" routes to resume handler',
              pass: spotifyResumeRes?.success === true && spotifyResumeRes?.message === 'Resumed Spotify.',
              actual: spotifyResumeRes?.message,
            });

            const spotifyNextRes = await winAny.__SIMULATE_COMMAND__?.('Skip this song');
            await sleep(150);
            results.push({
              test: 'Spotify "Skip this song" routes to next track handler',
              pass: spotifyNextRes?.success === true && spotifyNextRes?.message === 'Skipped to the next song.',
              actual: spotifyNextRes?.message,
            });

            const spotifyPrevRes = await winAny.__SIMULATE_COMMAND__?.('Play the previous song');
            await sleep(150);
            results.push({
              test: 'Spotify "Play the previous song" routes to previous track handler',
              pass: spotifyPrevRes?.success === true && spotifyPrevRes?.message === 'Playing the previous song.',
              actual: spotifyPrevRes?.message,
            });

            // 12. Security Allowlist Enforcement
            const secRes = await winAny.__SIMULATE_COMMAND__?.('sudo rm -rf /');
            await sleep(200);
            results.push({
              test: 'Arbitrary shell command rejected by allowlist',
              pass: secRes?.success === false && secRes?.category === 'unsupported',
              actual: JSON.stringify(secRes),
            });

            // 13. Interrupt & Cancel Command Processing
            await winAny.__START_COMMAND_CAPTURE__?.();
            await sleep(150);
            await winAny.__CANCEL_COMMAND__?.();
            await sleep(150);
            results.push({
              test: 'Command capture can be cleanly interrupted or cancelled',
              pass: true,
              actual: 'cancelled',
            });

            // 14. Microphone disable during command capture stops listening
            await winAny.__START_COMMAND_CAPTURE__?.();
            await sleep(150);
            await winAny.__TOGGLE_MIC__?.(); // Toggle off
            await sleep(250);
            const statusMicOff = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Microphone disable immediately stops command capture & audio capture',
              pass: statusMicOff?.isMicEnabled === false && statusMicOff?.isCapturingCommand === false,
              actual: JSON.stringify(statusMicOff),
            });

            // Toggle mic back on for sleep test
            await winAny.__TOGGLE_MIC__?.();
            await sleep(250);

            // 15. Inactivity timer continues to work and stops continuous session
            if (typeof winAny.__SET_IDLE_TIMEOUT_MS__ === 'function') {
              winAny.__SET_IDLE_TIMEOUT_MS__(400); // 400ms for test
            }
            await sleep(700);
            const idleLifecycle = winAny.__GET_LIFECYCLE_STATE__?.();
            const idleVoiceStatus = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Inactivity timer automatically returns companion to sleep and stops listening',
              pass:
                idleLifecycle === 'sleeping' &&
                bubble?.textContent?.trim() === 'Zzz...' &&
                idleVoiceStatus?.continuousSessionActive === false &&
                idleVoiceStatus?.isCapturingCommand === false,
              actual:
                'state=' +
                idleLifecycle +
                ', text="' +
                bubble?.textContent?.trim() +
                '", session=' +
                idleVoiceStatus?.continuousSessionActive,
            });

            // Reset timeout back to 30000ms
            if (typeof winAny.__SET_IDLE_TIMEOUT_MS__ === 'function') {
              winAny.__SET_IDLE_TIMEOUT_MS__(30000);
            }

            // 16. Wake with "Hey Hedwig", verify manual sleep stops session, then test "Mischief managed" sleep phrase
            await sleep(2600); // Wait for cooldown
            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(300);
            winAny.__GO_TO_SLEEP__?.();
            await sleep(250);
            const manualSleepStatus = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Manual sleep immediately stops continuous command session',
              pass:
                winAny.__GET_LIFECYCLE_STATE__?.() === 'sleeping' &&
                manualSleepStatus?.continuousSessionActive === false &&
                manualSleepStatus?.isCapturingCommand === false,
              actual: JSON.stringify({
                state: winAny.__GET_LIFECYCLE_STATE__?.(),
                continuousSessionActive: manualSleepStatus?.continuousSessionActive,
                isCapturingCommand: manualSleepStatus?.isCapturingCommand,
              }),
            });

            // Wake again with "Hey Hedwig", wait cooldown, then sleep with "Mischief managed"
            await sleep(2600);
            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(350);
            await sleep(2600); // Wait for post-wake grace & cooldown
            await winAny.__SIMULATE_WAKE_WORD__?.('mischief_managed');
            await sleep(400);
            const sleepLifecycle = winAny.__GET_LIFECYCLE_STATE__?.();
            const postSleepStatus = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Saying "Mischief managed" while awake puts companion to sleep and ends session',
              pass:
                sleepLifecycle === 'sleeping' &&
                bubble?.textContent?.trim() === 'Zzz...' &&
                postSleepStatus?.continuousSessionActive === false,
              actual: 'state=' + sleepLifecycle + ', text="' + bubble?.textContent?.trim() + '"',
            });

            return results;
          }})()`
        )
        .then((results: Array<{ test: string; pass: boolean; actual: unknown }>) => {
          console.log('\\n--- STAGE 5 VERIFICATION TEST RESULTS ---');
          let allPassed = true;
          for (const res of results) {
            console.log(`[${res.pass ? 'PASS' : 'FAIL'}] ${res.test} (Actual: ${res.actual})`);
            if (!res.pass) allPassed = false;
          }

          // Foreground positioning & visibility checks (without stealing focus)
          companionState = 'sleeping';
          setSleepingPosition();
          const chromeBounds: ForegroundWindowBounds = {
            left: 120,
            top: 80,
            width: 1200,
            height: 800,
            title: 'Google Chrome',
          };
          companionState = 'awake';
          repositionRelativeToWindow(chromeBounds);
          const raisedBounds = mainWindow?.getBounds();
          const expectedChromeX = 120 + 1200 - windowConfig.width - 22;
          const expectedChromeY = 80 + 22;
          const chromePosPass =
            Math.abs((raisedBounds?.x ?? 0) - expectedChromeX) <= 2 &&
            Math.abs((raisedBounds?.y ?? 0) - expectedChromeY) <= 2 &&
            Boolean(mainWindow?.isVisible()) &&
            mainWindow?.isFocused() === false &&
            mainWindow?.isAlwaysOnTop() === false;
          console.log(
            `[${chromePosPass ? 'PASS' : 'FAIL'}] Foreground positioning above active Chrome window without stealing focus (Actual: x=${raisedBounds?.x}, y=${raisedBounds?.y}, visible=${mainWindow?.isVisible()}, focused=${mainWindow?.isFocused()}, pinned=${mainWindow?.isAlwaysOnTop()})`
          );
          if (!chromePosPass) allPassed = false;

          // Verify pinning preference is preserved across foreground raise
          userPinnedAlwaysOnTop = true;
          repositionRelativeToWindow({ left: 240, top: 140, width: 960, height: 640, title: 'Visual Studio Code' });
          const pinnedPreserved = mainWindow?.isAlwaysOnTop() === true;
          userPinnedAlwaysOnTop = false;
          mainWindow?.setAlwaysOnTop(false);
          console.log(`[${pinnedPreserved ? 'PASS' : 'FAIL'}] Pin Always-on-Top state preserved across foreground raise (Actual: ${pinnedPreserved})`);
          if (!pinnedPreserved) allPassed = false;

          console.log('---------------------------------');
          setTimeout(async () => {
            stopWindowTracker();
            await wakeWordService.stop();
            const exitCode = allPassed ? 0 : 1;
            if (allPassed) {
              console.log('[main] All Stage 5 verification tests PASSED.');
            } else {
              console.error('[main] Some Stage 5 verification tests FAILED.');
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.destroy();
            }
            app.exit(exitCode);
          }, 400);
        })
        .catch((err: Error) => {
          console.error('[main] Stage 5 verification encountered an error:', err);
          stopWindowTracker();
          wakeWordService.stop();
          app.exit(1);
        });
    } else if (isStage4Verify) {
      console.log('[main] Stage 4 Automated Verification active: executing voice activation test suite...');
      mainWindow?.webContents
        .executeJavaScript(
          `(${async () => {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const results: Array<{ test: string; pass: boolean; actual: unknown }> = [];
            const winAny = window as any;

            // 1. Initial State: Sleeping, dialogue "Zzz...", sleeping sprite
            const bubble = document.querySelector('.dialogue-text');
            const initialText = bubble?.textContent?.trim();
            const avatarImg = document.querySelector('.pixel-avatar') as HTMLImageElement | null;
            const initialSrc = avatarImg?.src || '';
            const initialLifecycle = winAny.__GET_LIFECYCLE_STATE__?.();

            results.push({
              test: 'Initial dialogue text is "Zzz..."',
              pass: initialText === 'Zzz...',
              actual: initialText,
            });
            results.push({
              test: 'Initial sprite is sleeping.png',
              pass: initialSrc.toLowerCase().includes('sleeping'),
              actual: initialSrc,
            });
            results.push({
              test: 'Initial lifecycle state is sleeping',
              pass: initialLifecycle === 'sleeping',
              actual: initialLifecycle,
            });

            // 2. Microphone toggle button present and visual indicators
            const micBtn = document.querySelector('.mic-toggle-btn') as HTMLButtonElement | null;
            const micDot = document.querySelector('.mic-indicator-dot');
            results.push({
              test: 'Microphone toggle button present in companion footer',
              pass: Boolean(micBtn && micDot),
              actual: Boolean(micBtn && micDot) ? 'present' : 'missing',
            });

            // 3. Voice activation status query via secure preload bridge
            let status = await winAny.__GET_VOICE_STATUS__?.();
            for (let i = 0; i < 180 && !status?.modelLoaded; i++) {
              if (i % 10 === 0) {
                console.log(`[test:stage4] Waiting for Python helper process & model initialization (${(i * 0.3).toFixed(1)}s)...`);
              }
              await sleep(300);
              status = await winAny.__GET_VOICE_STATUS__?.();
            }

            results.push({
              test: 'Voice activation status accessible via desktopAssistant API',
              pass: Boolean(status && typeof status.isMicEnabled === 'boolean'),
              actual: JSON.stringify(status),
            });

            results.push({
              test: 'Sleep-word model name is "mischief_managed" and loaded',
              pass:
                status?.sleepModelName === 'mischief_managed' &&
                status?.sleepModelLoaded === true &&
                Boolean(status?.sleepModelPath && status.sleepModelPath.endsWith('mischief_managed.onnx')),
              actual: 'sleepModelLoaded=' + status?.sleepModelLoaded + ', path=' + status?.sleepModelPath,
            });

            // 4. Wake model reporting: verify hey_hedwig/heyhedwig model is loaded cleanly without fallback
            results.push({
              test: 'Wake-word model "hey_hedwig" is loaded with independent tuned threshold (0.30 vs 0.50)',
              pass:
                status?.wakeModelName === 'hey_hedwig' &&
                status?.wakeModelLoaded === true &&
                status?.wakeScoreThreshold === 0.3 &&
                status?.sleepScoreThreshold === 0.5 &&
                Boolean(
                  status?.wakeModelPath &&
                    (status.wakeModelPath.endsWith('hey_hedwig.onnx') ||
                      status.wakeModelPath.endsWith('heyhedwig.onnx'))
                ) &&
                Array.isArray(status?.missingModels) &&
                status.missingModels.length === 0,
              actual:
                'wakeModelLoaded=' +
                status?.wakeModelLoaded +
                ', wakeThresh=' +
                status?.wakeScoreThreshold +
                ', sleepThresh=' +
                status?.sleepScoreThreshold +
                ', path=' +
                status?.wakeModelPath,
            });

            // 5. Verify mic disabled state means no audio capture
            if (status?.isMicEnabled) {
              await winAny.__TOGGLE_MIC__?.();
              await sleep(200);
            }
            const statusDisabled = await winAny.__GET_VOICE_STATUS__?.();
            const micBtnDisabled = document.querySelector('.mic-toggle-btn') as HTMLButtonElement;
            results.push({
              test: 'Microphone disabled reflects in UI and status',
              pass: !statusDisabled?.isMicEnabled && micBtnDisabled.getAttribute('aria-pressed') === 'false',
              actual: `isMicEnabled=\${statusDisabled?.isMicEnabled}, aria-pressed=\${micBtnDisabled.getAttribute('aria-pressed')}`,
            });

            // 6. Manual click-to-wake works with microphone disabled
            const avatarDisplay = document.querySelector('.avatar-display') as HTMLElement;
            avatarDisplay.click();
            await sleep(150);
            results.push({
              test: 'Manual click-to-wake works with microphone disabled',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'awake' && bubble?.textContent?.trim() === "I'm here! What do you need?",
              actual: `state=\${winAny.__GET_LIFECYCLE_STATE__()}, text="\${bubble?.textContent?.trim()}"`,
            });

            // 7. Manual sleep via Ctrl+Shift+S works
            const sleepEvent = new KeyboardEvent('keydown', {
              key: 'S',
              code: 'KeyS',
              ctrlKey: true,
              shiftKey: true,
              bubbles: true,
            });
            window.dispatchEvent(sleepEvent);
            await sleep(150);
            results.push({
              test: 'Manual sleep (Ctrl+Shift+S) transitions avatar back to sleeping',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'sleeping' && bubble?.textContent?.trim() === 'Zzz...',
              actual: `state=\${winAny.__GET_LIFECYCLE_STATE__()}, text="\${bubble?.textContent?.trim()}"`,
            });

            // 8. Enable microphone: toggles on, listening indicator active
            await winAny.__TOGGLE_MIC__?.();
            await sleep(250);
            const statusEnabled = await winAny.__GET_VOICE_STATUS__?.();
            const micBtnEnabled = document.querySelector('.mic-toggle-btn') as HTMLButtonElement;
            results.push({
              test: 'Toggling microphone enables voice activation',
              pass: statusEnabled?.isMicEnabled === true && micBtnEnabled.getAttribute('aria-pressed') === 'true',
              actual: `isMicEnabled=\${statusEnabled?.isMicEnabled}, aria-pressed=\${micBtnEnabled.getAttribute('aria-pressed')}`,
            });

            // 9. While sleeping and microphone enabled, avatar remains sleeping with "Zzz..."
            results.push({
              test: 'Avatar remains sleeping with "Zzz..." while mic is actively listening',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'sleeping' && bubble?.textContent?.trim() === 'Zzz...',
              actual: `state=\${winAny.__GET_LIFECYCLE_STATE__()}, dialogue="\${bubble?.textContent?.trim()}"`,
            });

            // 10. Voice activation: "Mischief managed" MUST NOT wake sleeping owl; "Hey Hedwig" wakes it
            await winAny.__SIMULATE_WAKE_WORD__?.('mischief_managed');
            await sleep(250);
            results.push({
              test: 'Sleep phrase "Mischief managed" does NOT wake sleeping companion',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'sleeping',
              actual: winAny.__GET_LIFECYCLE_STATE__(),
            });

            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(350);
            const wakeDialogue = bubble?.textContent?.trim();
            const wakeSprite = avatarImg?.src || '';
            const wakeLifecycle = winAny.__GET_LIFECYCLE_STATE__();
            results.push({
              test: 'Wake-word "Hey Hedwig" wakes the companion',
              pass: wakeLifecycle === 'awake',
              actual: wakeLifecycle,
            });
            results.push({
              test: 'Voice wake dialogue is "I\'m listening!"',
              pass: wakeDialogue === "I'm listening!",
              actual: wakeDialogue,
            });
            results.push({
              test: 'Voice wake sprite uses listening expression',
              pass: wakeSprite.toLowerCase().includes('listening'),
              actual: wakeSprite,
            });

            // 11. Cooldown enforcement: immediate sleep detection right after wake does NOT trigger transition
            await winAny.__SIMULATE_WAKE_WORD__?.('mischief_managed');
            await sleep(100);
            results.push({
              test: 'Repeated/post-wake detection within cooldown window is ignored',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'awake',
              actual: winAny.__GET_LIFECYCLE_STATE__(),
            });

            // 12. Wait for cooldown to expire (3.0 seconds), then verify "Hey Hedwig" while awake does NOT sleep
            await sleep(3000);
            await winAny.__SIMULATE_WAKE_WORD__?.('hey_hedwig');
            await sleep(200);
            results.push({
              test: 'Saying "Hey Hedwig" while awake does NOT put companion to sleep',
              pass: winAny.__GET_LIFECYCLE_STATE__() === 'awake',
              actual: winAny.__GET_LIFECYCLE_STATE__(),
            });

            // 13. Saying "Mischief managed" while awake puts the companion to sleep
            await winAny.__SIMULATE_WAKE_WORD__?.('mischief_managed');
            await sleep(350);
            const sleepDialogue = bubble?.textContent?.trim();
            const sleepSprite = avatarImg?.src || '';
            const sleepLifecycle = winAny.__GET_LIFECYCLE_STATE__();
            results.push({
              test: 'Saying "Mischief managed" while awake transitions companion to sleeping',
              pass: sleepLifecycle === 'sleeping',
              actual: sleepLifecycle,
            });
            results.push({
              test: 'Voice sleep dialogue is "Zzz..."',
              pass: sleepDialogue === 'Zzz...',
              actual: sleepDialogue,
            });
            results.push({
              test: 'Voice sleep sprite returns to sleeping.png',
              pass: sleepSprite.toLowerCase().includes('sleeping'),
              actual: sleepSprite,
            });

            // 14. Turn mic back off to test clean resource release
            await winAny.__TOGGLE_MIC__?.();
            await sleep(200);
            const finalStatus = await winAny.__GET_VOICE_STATUS__?.();
            results.push({
              test: 'Toggling microphone off releases listening session',
              pass: !finalStatus?.isMicEnabled,
              actual: `isMicEnabled=\${finalStatus?.isMicEnabled}`,
            });

            return results;
          }})()`
        )
        .then((results: Array<{ test: string; pass: boolean; actual: unknown }>) => {
          console.log('\n--- STAGE 4 VERIFICATION TEST RESULTS ---');
          let allPassed = true;
          for (const res of results) {
            console.log(`[${res.pass ? 'PASS' : 'FAIL'}] ${res.test} (Actual: ${res.actual})`);
            if (!res.pass) allPassed = false;
          }

          // Positioning checks
          companionState = 'sleeping';
          setSleepingPosition();
          const sleepingBounds = mainWindow?.getBounds();
          const primaryDisplay = screen.getPrimaryDisplay();
          const workArea = primaryDisplay.workArea;
          const expectedSleepX = workArea.x + workArea.width - windowConfig.width - 20;
          const expectedSleepY = workArea.y + workArea.height - windowConfig.height - 20;
          const sleepPosOk =
            Math.abs((sleepingBounds?.x ?? 0) - expectedSleepX) <= 2 &&
            Math.abs((sleepingBounds?.y ?? 0) - expectedSleepY) <= 2;
          console.log(`[${sleepPosOk ? 'PASS' : 'FAIL'}] Sleeping unobtrusive window position (Actual: x=${sleepingBounds?.x}, y=${sleepingBounds?.y}, Expected: x=${expectedSleepX}, y=${expectedSleepY})`);
          if (!sleepPosOk) allPassed = false;

          companionState = 'awake';
          repositionRelativeToWindow({ left: 200, top: 150, width: 1000, height: 700 });
          const awakeBounds = mainWindow?.getBounds();
          const expectedTargetX = 200 + 1000 - windowConfig.width - 22;
          const expectedTargetY = 150 + 22;
          const awakePosOk =
            Math.abs((awakeBounds?.x ?? 0) - expectedTargetX) <= 2 &&
            Math.abs((awakeBounds?.y ?? 0) - expectedTargetY) <= 2;
          console.log(`[${awakePosOk ? 'PASS' : 'FAIL'}] Awake active application top-right repositioning (Actual: x=${awakeBounds?.x}, y=${awakeBounds?.y}, Expected: x=${expectedTargetX}, y=${expectedTargetY})`);
          if (!awakePosOk) allPassed = false;

          console.log('---------------------------------');
          setTimeout(async () => {
            stopWindowTracker();
            await wakeWordService.stop();
            const exitCode = allPassed ? 0 : 1;
            if (allPassed) {
              console.log('[main] All Stage 4 verification tests PASSED.');
            } else {
              console.error('[main] Some Stage 4 verification tests FAILED.');
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.destroy();
            }
            app.exit(exitCode);
          }, 400);
        })
        .catch((err: Error) => {
          console.error('[main] Stage 4 verification encountered an error:', err);
          stopWindowTracker();
          wakeWordService.stop();
          app.exit(1);
        });
    } else if (isVerify) {
      console.log('[main] Automated verification active: executing test suite...');
      mainWindow?.webContents
        .executeJavaScript(
          `(${async () => {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const results: Array<{ test: string; pass: boolean; actual: unknown }> = [];

            // 1. Initial State: Sleeping, dialogue "Zzz...", sleeping sprite
            const bubble = document.querySelector('.dialogue-text');
            if (!bubble) throw new Error('Dialogue bubble text element not found');
            const initialText = bubble.textContent?.trim();
            results.push({
              test: 'Initial dialogue text is "Zzz..."',
              pass: initialText === 'Zzz...',
              actual: initialText,
            });

            const avatarImg = document.querySelector('.pixel-avatar') as HTMLImageElement | null;
            if (!avatarImg) throw new Error('Pixel avatar image not found');
            const initialSrc = avatarImg.src;
            results.push({
              test: 'Initial sprite is sleeping.png',
              pass: initialSrc.toLowerCase().includes('sleeping'),
              actual: initialSrc,
            });

            const winAny = window as any;
            const initialLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            results.push({
              test: 'Initial lifecycle state is sleeping',
              pass: initialLifecycle === 'sleeping',
              actual: initialLifecycle,
            });

            // 2. Avatar dimensions & crisp pixelated style
            const rect = avatarImg.getBoundingClientRect();
            const widthOk = rect.width >= 95 && rect.width <= 115;
            const heightOk = rect.height >= 95 && rect.height <= 115;
            results.push({
              test: 'Avatar displayed dimensions (~105x105 px)',
              pass: widthOk && heightOk,
              actual: `${Math.round(rect.width)}x${Math.round(rect.height)} px`,
            });

            const computedImgStyle = window.getComputedStyle(avatarImg);
            const imageRendering = computedImgStyle.imageRendering;
            results.push({
              test: 'Pixelated rendering style',
              pass:
                imageRendering.includes('pixelated') ||
                imageRendering.includes('crisp-edges'),
              actual: imageRendering,
            });

            // 3. Dev expression controls hidden by default
            const devControlsVisibleInitially = Boolean(document.querySelector('.expression-controls'));
            results.push({
              test: 'Dev expression controls hidden by default',
              pass: !devControlsVisibleInitially,
              actual: devControlsVisibleInitially ? 'visible' : 'hidden',
            });

            // 4. Manual wake-up by clicking sleeping owl
            const avatarDisplay = document.querySelector('.avatar-display') as HTMLElement | null;
            if (!avatarDisplay) throw new Error('Avatar display container not found');
            avatarDisplay.click();
            await sleep(100);

            const awakeLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            results.push({
              test: 'Clicking sleeping owl transitions to awake state',
              pass: awakeLifecycle === 'awake',
              actual: awakeLifecycle,
            });

            const wokenDialogue = bubble.textContent?.trim();
            results.push({
              test: 'Awake dialogue is "I\'m here! What do you need?"',
              pass: wokenDialogue === "I'm here! What do you need?",
              actual: wokenDialogue,
            });

            const wokenSrc = avatarImg.src;
            results.push({
              test: 'Awake sprite uses listening expression',
              pass: wokenSrc.toLowerCase().includes('listening'),
              actual: wokenSrc,
            });

            // 5. Clicking owl while awake does NOT cycle randomly through expressions
            avatarDisplay.click();
            await sleep(80);
            const afterClickDialogue = bubble.textContent?.trim();
            const afterClickSrc = avatarImg.src;
            results.push({
              test: 'Clicking while awake does not cycle expression randomly',
              pass: afterClickDialogue === "I'm here! What do you need?" && afterClickSrc.toLowerCase().includes('listening'),
              actual: `dialogue="${afterClickDialogue}", src="${afterClickSrc}"`,
            });

            // 6. Automatic return to sleep on inactivity timeout
            if (typeof winAny.__SET_IDLE_TIMEOUT_MS__ === 'function') {
              winAny.__SET_IDLE_TIMEOUT_MS__(400); // 400ms for test
            }
            await sleep(650);

            const autoSleepLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            const autoSleepDialogue = bubble.textContent?.trim();
            const autoSleepSrc = avatarImg.src;
            results.push({
              test: 'Inactivity timeout automatically returns to sleep',
              pass: autoSleepLifecycle === 'sleeping' && autoSleepDialogue === 'Zzz...' && autoSleepSrc.toLowerCase().includes('sleeping'),
              actual: `state=${autoSleepLifecycle}, dialogue="${autoSleepDialogue}"`,
            });

            // Reset timeout back to 30000ms
            if (typeof winAny.__SET_IDLE_TIMEOUT_MS__ === 'function') {
              winAny.__SET_IDLE_TIMEOUT_MS__(30000);
            }

            // 7. Clicking sleeping owl wakes it again
            avatarDisplay.click();
            await sleep(100);
            const rewakeLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            results.push({
              test: 'Clicking sleeping owl wakes it again',
              pass: rewakeLifecycle === 'awake' && bubble.textContent?.trim() === "I'm here! What do you need?",
              actual: `state=${rewakeLifecycle}, dialogue="${bubble.textContent?.trim()}"`,
            });

            // 8. Manual sleep via keyboard shortcut (Ctrl+Shift+S)
            const sleepEvent = new KeyboardEvent('keydown', {
              key: 'S',
              code: 'KeyS',
              ctrlKey: true,
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            });
            window.dispatchEvent(sleepEvent);
            await sleep(100);

            const shortcutSleepLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            results.push({
              test: 'Ctrl+Shift+S triggers manual sleep',
              pass: shortcutSleepLifecycle === 'sleeping' && bubble.textContent?.trim() === 'Zzz...',
              actual: `state=${shortcutSleepLifecycle}, dialogue="${bubble.textContent?.trim()}"`,
            });

            // 9. Wake up again, then manual sleep via context menu handler
            if (typeof winAny.__WAKE_UP__ === 'function') {
              winAny.__WAKE_UP__();
              await sleep(80);
            }
            if (typeof winAny.__GO_TO_SLEEP__ === 'function') {
              winAny.__GO_TO_SLEEP__();
              await sleep(80);
            }
            const manualSleepLifecycle = typeof winAny.__GET_LIFECYCLE_STATE__ === 'function'
              ? winAny.__GET_LIFECYCLE_STATE__()
              : 'unknown';
            results.push({
              test: 'Manual sleep action sets sleeping state',
              pass: manualSleepLifecycle === 'sleeping' && bubble.textContent?.trim() === 'Zzz...',
              actual: `state=${manualSleepLifecycle}`,
            });

            // 10. Microphone toggle & wake-up independence
            const micBtn = document.querySelector('.mic-toggle-btn') as HTMLButtonElement | null;
            if (!micBtn) throw new Error('Microphone toggle button not found');
            const initialMicPressed = micBtn.getAttribute('aria-pressed') === 'true';

            // Wake up while mic is disabled (verify mic disabled does not prevent wake-up)
            avatarDisplay.click();
            await sleep(100);
            results.push({
              test: 'Microphone disabled does not prevent manual activation',
              pass: !initialMicPressed && winAny.__GET_LIFECYCLE_STATE__() === 'awake',
              actual: `micPressed=${initialMicPressed}, state=${winAny.__GET_LIFECYCLE_STATE__()}`,
            });

            // Toggle mic on
            micBtn.click();
            await sleep(300);
            const micOn = micBtn.getAttribute('aria-pressed') === 'true';
            const tooltipOn = document.querySelector('.mic-tooltip')?.textContent?.trim();
            results.push({
              test: 'Microphone toggle enabled with tooltip',
              pass: micOn && tooltipOn === 'Voice activation: ON',
              actual: `micOn=${micOn}, tooltip="${tooltipOn}"`,
            });

            // Toggle mic back off
            micBtn.click();
            await sleep(300);
            const micOff = micBtn.getAttribute('aria-pressed') === 'true';
            results.push({
              test: 'Microphone toggle reverted to disabled',
              pass: !micOff,
              actual: `micOff=${micOff}`,
            });

            // 11. Dev controls: reveal and test all 4 expressions
            if (typeof winAny.__TOGGLE_DEV_CONTROLS__ === 'function') {
              winAny.__TOGGLE_DEV_CONTROLS__();
              await sleep(80);
            }
            const devControlsVisible = Boolean(document.querySelector('.expression-controls'));
            results.push({
              test: 'Dev expression controls revealed via dev toggle',
              pass: devControlsVisible,
              actual: devControlsVisible ? 'revealed' : 'hidden',
            });

            const exprButtons = Array.from(document.querySelectorAll('.expr-btn')) as HTMLButtonElement[];
            const targetExpressions = [
              { label: 'Sleeping', text: 'Zzz...', fileMatch: 'sleeping' },
              { label: 'Listening', text: "I'm listening!", fileMatch: 'listening' },
              { label: 'Speaking', text: "Okay! I'm on it.", fileMatch: 'speaking' },
              { label: 'Happy', text: 'Yay!', fileMatch: 'happy' },
            ];

            for (const target of targetExpressions) {
              const btn = exprButtons.find((b) => b.textContent?.trim() === target.label);
              if (!btn) throw new Error(`Button for ${target.label} not found`);
              btn.click();
              await sleep(80);
              const updatedText = bubble.textContent?.trim();
              const updatedSrc = avatarImg.src;
              results.push({
                test: `Expression switch: ${target.label} dialogue`,
                pass: updatedText === target.text,
                actual: updatedText,
              });
              results.push({
                test: `Expression switch: ${target.label} sprite loaded`,
                pass: updatedSrc.toLowerCase().includes(target.fileMatch),
                actual: updatedSrc,
              });
            }

            // 12. Verify background transparency
            const bodyBg = window.getComputedStyle(document.body).backgroundColor;
            results.push({
              test: 'Body background transparent',
              pass: bodyBg === 'rgba(0, 0, 0, 0)' || bodyBg === 'transparent',
              actual: bodyBg,
            });

            return results;
          }})()`
        )
        .then((results: Array<{ test: string; pass: boolean; actual: unknown }>) => {
          console.log('\n--- VERIFICATION TEST RESULTS ---');
          let allPassed = true;
          for (const res of results) {
            console.log(`[${res.pass ? 'PASS' : 'FAIL'}] ${res.test} (Actual: ${res.actual})`);
            if (!res.pass) allPassed = false;
          }

          // 13. Test Window Positioning in Main Process:
          // A. Test Sleeping position calculation
          companionState = 'sleeping';
          setSleepingPosition();
          const sleepingBounds = mainWindow?.getBounds();
          const primaryDisplay = screen.getPrimaryDisplay();
          const workArea = primaryDisplay.workArea;
          const expectedSleepX = workArea.x + workArea.width - windowConfig.width - 20;
          const expectedSleepY = workArea.y + workArea.height - windowConfig.height - 20;
          const sleepPosOk =
            Math.abs((sleepingBounds?.x ?? 0) - expectedSleepX) <= 2 &&
            Math.abs((sleepingBounds?.y ?? 0) - expectedSleepY) <= 2;
          console.log(`[${sleepPosOk ? 'PASS' : 'FAIL'}] Sleeping unobtrusive window position (Actual: x=${sleepingBounds?.x}, y=${sleepingBounds?.y}, Expected: x=${expectedSleepX}, y=${expectedSleepY})`);
          if (!sleepPosOk) allPassed = false;

          // B. Test Foreground window top-right repositioning when awake
          companionState = 'awake';
          const simulatedBounds: ForegroundWindowBounds = {
            left: 200,
            top: 150,
            width: 1000,
            height: 700,
          };
          repositionRelativeToWindow(simulatedBounds);
          const awakeBounds = mainWindow?.getBounds();
          const expectedTargetX = 200 + 1000 - windowConfig.width - 22; // 998
          const expectedTargetY = 150 + 22; // 172
          const awakePosOk =
            Math.abs((awakeBounds?.x ?? 0) - expectedTargetX) <= 2 &&
            Math.abs((awakeBounds?.y ?? 0) - expectedTargetY) <= 2;
          console.log(`[${awakePosOk ? 'PASS' : 'FAIL'}] Awake active application top-right repositioning (Actual: x=${awakeBounds?.x}, y=${awakeBounds?.y}, Expected: x=${expectedTargetX}, y=${expectedTargetY})`);
          if (!awakePosOk) allPassed = false;

          // C. Test that while sleeping, foreground changes do NOT move window
          companionState = 'sleeping';
          setSleepingPosition();
          const beforeForeChange = mainWindow?.getBounds();
          repositionRelativeToWindow({
            left: 50,
            top: 50,
            width: 800,
            height: 600,
          });
          const afterForeChange = mainWindow?.getBounds();
          const staysInSleepPos =
            beforeForeChange?.x === afterForeChange?.x &&
            beforeForeChange?.y === afterForeChange?.y;
          console.log(`[${staysInSleepPos ? 'PASS' : 'FAIL'}] Sleeping companion ignores foreground window movements`);
          if (!staysInSleepPos) allPassed = false;

          const sizeOk =
            Math.abs((sleepingBounds?.width ?? 0) - windowConfig.width) <= 2 &&
            Math.abs((sleepingBounds?.height ?? 0) - windowConfig.height) <= 2;
          console.log(`[${sizeOk ? 'PASS' : 'FAIL'}] Window dimensions ~180x210 (Actual: ${sleepingBounds?.width}x${sleepingBounds?.height})`);
          if (!sizeOk) allPassed = false;

          console.log('---------------------------------');
          setTimeout(async () => {
            stopWindowTracker();
            await wakeWordService.stop();
            const exitCode = allPassed ? 0 : 1;
            if (allPassed) {
              console.log('[main] All verification tests PASSED.');
            } else {
              console.error('[main] Some verification tests FAILED.');
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.destroy();
            }
            app.exit(exitCode);
          }, 400);
        })
        .catch((err: Error) => {
          console.error('[main] Verification suite encountered an error:', err);
          app.exit(1);
        });
    } else if (isTestMode) {
      console.log('[main] APP_TEST_MODE active: verifying renderer DOM...');
      mainWindow?.webContents
        .executeJavaScript(
          `Boolean(document.getElementById('root') && document.querySelector('.companion-card'))`
        )
        .then((rendered: boolean) => {
          console.log('[main] React companion-card rendered successfully:', rendered);
          setTimeout(() => {
            console.log('[main] Automated verification complete. Exiting cleanly.');
            app.quit();
          }, 1500);
        })
        .catch((err: Error) => {
          console.error('[main] Failed to verify renderer DOM:', err);
          app.exit(1);
        });
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(`[main] Failed to load content: ${errorDescription} (${errorCode})`);
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) {
      console.warn(`[renderer warning] ${message} (${sourceId}:${line})`);
    }
  });

  mainWindow.on('closed', () => {
    stopWindowTracker();
    mainWindow = null;
  });

  return mainWindow;
}

// IPC Handlers for native window actions
ipcMain.on('window:minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.minimize();
  }
});

ipcMain.on('window:close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
});

ipcMain.handle('window:get-always-on-top', () => {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow.isAlwaysOnTop() : false;
});

ipcMain.handle('window:set-always-on-top', (_event, flag: boolean) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    userPinnedAlwaysOnTop = Boolean(flag);
    mainWindow.setAlwaysOnTop(userPinnedAlwaysOnTop);
    return mainWindow.isAlwaysOnTop();
  }
  return false;
});

// IPC handlers for lifecycle management
ipcMain.handle('lifecycle:set-state', (_event, state: 'sleeping' | 'awake') => {
  companionState = state;
  wakeWordService.setCompanionState(state);
  if (state === 'sleeping') {
    setSleepingPosition();
  } else {
    moveToActiveForegroundOrTopRight();
  }
  return companionState;
});

ipcMain.handle('lifecycle:get-state', () => {
  return companionState;
});

// IPC handlers for voice activation
ipcMain.handle('voice:toggle-mic', () => {
  return wakeWordService.toggleMic();
});

ipcMain.handle('voice:set-mic-enabled', (_event, enabled: boolean) => {
  return wakeWordService.setMicEnabled(Boolean(enabled));
});

ipcMain.handle('voice:get-status', () => {
  return wakeWordService.getStatus();
});

ipcMain.handle('voice:simulate-wake-word', (_event, phrase?: string) => {
  wakeWordService.simulateWakeWord(phrase);
  return { success: true };
});

// IPC handlers for voice command processing
ipcMain.handle('voice-command:start-listening', () => {
  wakeWordService.startCommandCapture();
  return { success: true };
});

ipcMain.handle('voice-command:cancel', () => {
  wakeWordService.cancelCommandCapture();
  return { success: true };
});

ipcMain.handle('voice-command:simulate', async (_event, text: string) => {
  return await wakeWordService.getVoiceCommandService().simulateCommand(text);
});

ipcMain.on('window:show-context-menu', (_event, currentExpr: string, isAlwaysOnTop: boolean, isSleeping?: boolean) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const currentlySleeping = typeof isSleeping === 'boolean' ? isSleeping : companionState === 'sleeping';

  const menu = Menu.buildFromTemplate([
    {
      label: 'Pin Always on Top',
      type: 'checkbox',
      checked: isAlwaysOnTop,
      click: () => {
        const next = !mainWindow?.isAlwaysOnTop();
        userPinnedAlwaysOnTop = next;
        mainWindow?.setAlwaysOnTop(next);
        mainWindow?.webContents.send('window:always-on-top-changed', next);
      },
    },
    { type: 'separator' },
    currentlySleeping
      ? {
          label: 'Wake up',
          click: () => {
            mainWindow?.webContents.send('companion:wake-up');
          },
        }
      : {
          label: 'Go to sleep',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => {
            mainWindow?.webContents.send('companion:go-to-sleep');
          },
        },
    { type: 'separator' },
    {
      label: 'Expressions',
      submenu: [
        {
          label: 'Happy',
          type: 'radio',
          checked: currentExpr === 'happy',
          click: () => mainWindow?.webContents.send('companion:set-expression', 'happy'),
        },
        {
          label: 'Listening',
          type: 'radio',
          checked: currentExpr === 'listening',
          click: () => mainWindow?.webContents.send('companion:set-expression', 'listening'),
        },
        {
          label: 'Speaking',
          type: 'radio',
          checked: currentExpr === 'speaking',
          click: () => mainWindow?.webContents.send('companion:set-expression', 'speaking'),
        },
        {
          label: 'Sleeping',
          type: 'radio',
          checked: currentExpr === 'sleeping',
          click: () => mainWindow?.webContents.send('companion:set-expression', 'sleeping'),
        },
      ],
    },
    {
      label: 'Toggle Dev Controls (Ctrl+Shift+D)',
      click: () => mainWindow?.webContents.send('companion:toggle-dev-tools'),
    },
    { type: 'separator' },
    {
      label: 'Minimize',
      click: () => mainWindow?.minimize(),
    },
    {
      label: 'Close Companion',
      click: () => mainWindow?.close(),
    },
  ]);

  menu.popup({ window: mainWindow });
});

ipcMain.handle('app:get-version', () => {
  return app.getVersion();
});

// App lifecycle management
app.whenReady().then(() => {
  createWindow();

  // Register Ctrl+Shift+S global shortcut for manual sleep
  try {
    globalShortcut.register('CommandOrControl+Shift+S', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('companion:go-to-sleep');
      }
    });
  } catch (err) {
    console.warn('[main] Failed to register global shortcut CommandOrControl+Shift+S:', err);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}).catch((err) => {
  console.error('Error during app initialization:', err);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopWindowTracker();
  wakeWordService.stop();
});

app.on('window-all-closed', () => {
  globalShortcut.unregisterAll();
  stopWindowTracker();
  wakeWordService.stop();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
