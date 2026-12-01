import { app, BrowserWindow } from 'electron';
import path from 'path';
import fs from 'fs';
import { PythonProcess } from './pythonProcess';
import { voiceCommandService, VoiceCommandService } from './voiceCommandService';

export interface VoiceActivationStatus {
  isMicEnabled: boolean;
  isListening: boolean;
  modelLoaded: boolean;
  modelName: string;
  modelPath: string | null;
  error?: string | null;
  wakeModelName: string;
  wakeModelLoaded: boolean;
  wakeModelPath: string | null;
  wakeModelError?: string | null;
  sleepModelName: string;
  sleepModelLoaded: boolean;
  sleepModelPath: string | null;
  sleepModelError?: string | null;
  missingModels?: string[];
  wakeScoreThreshold?: number;
  sleepScoreThreshold?: number;
  activeDevice?: string;
  isCapturingCommand?: boolean;
  continuousSessionActive?: boolean;
}

export interface WakeWordDetection {
  wakeWord: string;
  role?: 'wake' | 'sleep';
  score: number;
  threshold?: number;
  inferenceMs?: number;
  latencyMs?: number | null;
  state: 'sleeping' | 'awake';
  simulated?: boolean;
  timestamp: number;
}

export interface WakeWordServiceCallbacks {
  onWakeUp: () => void;
  onGoToSleep: () => void;
  moveToForeground: () => void;
  moveToSleepingPos: () => void;
  onResetInactivityTimer?: () => void;
}

export const WAKE_PHRASE_MODEL = 'hey_hedwig';
export const SLEEP_PHRASE_MODEL = 'mischief_managed';

function findExistingModelFile(modelDir: string, modelName: string): string | null {
  const compact = modelName.replace(/_/g, '');
  const names = compact === modelName ? [modelName] : [modelName, compact];
  for (const name of names) {
    for (const ext of ['.onnx', '.tflite']) {
      const candidate = path.join(modelDir, `${name}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export class WakeWordService {
  private pythonProcess: PythonProcess;
  private mainWindow: BrowserWindow | null = null;
  private isMicEnabled: boolean = false;
  private isListening: boolean = false;
  private isCapturingCommand: boolean = false;
  private companionState: 'sleeping' | 'awake' = 'sleeping';
  private modelLoaded: boolean = false;
  private modelName: string = WAKE_PHRASE_MODEL;
  private modelPath: string | null = null;
  private lastError: string | null = null;

  private wakeModelName: string = WAKE_PHRASE_MODEL;
  private wakeModelLoaded: boolean = false;
  private wakeModelPath: string | null = null;
  private wakeModelError: string | null = null;

  private sleepModelName: string = SLEEP_PHRASE_MODEL;
  private sleepModelLoaded: boolean = false;
  private sleepModelPath: string | null = null;
  private sleepModelError: string | null = null;

  private missingModels: string[] = [];
  private wakeScoreThreshold: number = 0.3;
  private sleepScoreThreshold: number = 0.5;
  private activeDevice: string = 'Default';
  private lastDetectionTime: number = 0;
  private lastWakeTime: number = 0;
  private readonly cooldownMs: number = 2500;
  private callbacks: WakeWordServiceCallbacks | null = null;
  private settingsFilePath: string;

  constructor() {
    this.pythonProcess = new PythonProcess();

    const modelDir = path.join(process.cwd(), 'models', 'wake_words');
    const candidateWakePath = findExistingModelFile(modelDir, WAKE_PHRASE_MODEL);
    const candidateSleepPath = findExistingModelFile(modelDir, SLEEP_PHRASE_MODEL);

    if (candidateWakePath) {
      this.wakeModelPath = candidateWakePath;
    } else {
      this.missingModels.push(`${WAKE_PHRASE_MODEL}.onnx`);
      this.wakeModelError = `Missing wake-word model '${WAKE_PHRASE_MODEL}.onnx' in ${modelDir}. Train 'Hey Hedwig' with openWakeWord.`;
    }

    if (candidateSleepPath) {
      this.sleepModelPath = candidateSleepPath;
    } else {
      this.missingModels.push(`${SLEEP_PHRASE_MODEL}.onnx`);
      this.sleepModelError = `Missing sleep-word model '${SLEEP_PHRASE_MODEL}.onnx' in ${modelDir}.`;
    }

    this.modelPath = this.wakeModelPath || this.sleepModelPath;
    this.modelName = this.wakeModelPath ? WAKE_PHRASE_MODEL : SLEEP_PHRASE_MODEL;

    try {
      this.settingsFilePath = path.join(app.getPath('userData'), 'voice-settings.json');
    } catch {
      this.settingsFilePath = path.join(process.cwd(), '.voice-settings.json');
    }
    this.loadPersistedPreference();
    this.setupPythonProcess();
  }

  private isVerificationMode(): boolean {
    return (
      process.env.STAGE2_VERIFY?.trim() === 'true' ||
      process.env.STAGE3_VERIFY?.trim() === 'true' ||
      process.env.STAGE4_VERIFY?.trim() === 'true' ||
      process.env.STAGE5_VERIFY?.trim() === 'true' ||
      process.env.APP_TEST_MODE?.trim() === 'true'
    );
  }

  private loadPersistedPreference(): void {
    if (this.isVerificationMode()) {
      this.isMicEnabled = false;
      return;
    }
    try {
      if (fs.existsSync(this.settingsFilePath)) {
        const raw = fs.readFileSync(this.settingsFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed?.isMicEnabled === 'boolean') {
          this.isMicEnabled = parsed.isMicEnabled;
          console.log(`[WakeWordService] Loaded persisted mic preference: isMicEnabled=${this.isMicEnabled}`);
        }
      }
    } catch (err) {
      console.warn('[WakeWordService] Failed to load persisted mic preference:', err);
      this.isMicEnabled = false;
    }
  }

  private persistPreference(): void {
    if (this.isVerificationMode()) {
      return;
    }
    try {
      const data = {
        isMicEnabled: this.isMicEnabled,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(this.settingsFilePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
      console.warn('[WakeWordService] Failed to persist mic preference:', err);
    }
  }

  private setupPythonProcess(): void {
    this.pythonProcess.onEvent((event: Record<string, unknown>) => {
      this.handlePythonEvent(event);
    });

    this.pythonProcess.onError((err: Error | string) => {
      console.error('[WakeWordService] Python process error:', err);
      this.lastError = typeof err === 'string' ? err : err.message;
      this.broadcastStatus();
    });

    this.pythonProcess.onExit((code: number | null) => {
      console.warn(`[WakeWordService] Python process exited with code ${code}`);
      this.isListening = false;
      this.isCapturingCommand = false;
      this.broadcastStatus();
    });
  }

  private handlePythonEvent(event: Record<string, unknown>): void {
    const type = event.type as string;

    if (type === 'ready' || type === 'status') {
      this.wakeModelName = (event.wake_model_name as string) || WAKE_PHRASE_MODEL;
      this.wakeModelLoaded = Boolean(event.wake_model_loaded);
      this.wakeModelPath = (event.wake_model_path as string) || null;
      this.wakeModelError = (event.wake_model_error as string) || null;

      this.sleepModelName = (event.sleep_model_name as string) || SLEEP_PHRASE_MODEL;
      this.sleepModelLoaded = Boolean(event.sleep_model_loaded);
      this.sleepModelPath = (event.sleep_model_path as string) || null;
      this.sleepModelError = (event.sleep_model_error as string) || null;

      this.missingModels = Array.isArray(event.missing_models)
        ? (event.missing_models as string[])
        : [];
      if (typeof event.wake_score_threshold === 'number') {
        this.wakeScoreThreshold = event.wake_score_threshold;
      }
      if (typeof event.sleep_score_threshold === 'number') {
        this.sleepScoreThreshold = event.sleep_score_threshold;
      }

      this.modelLoaded = Boolean(event.model_loaded);
      this.modelName = (event.model_name as string) || (this.wakeModelLoaded ? WAKE_PHRASE_MODEL : SLEEP_PHRASE_MODEL);
      this.modelPath = (event.model_path as string) || null;
      this.isListening = Boolean(event.is_listening);
      this.isCapturingCommand = Boolean(event.is_capturing_command);
      this.lastError = (event.error as string) || null;

      console.log(
        `[WakeWordService] Event ${type}: wakeLoaded=${this.wakeModelLoaded} (${this.wakeModelName}), sleepLoaded=${this.sleepModelLoaded} (${this.sleepModelName})`
      );
      if (this.wakeModelError) {
        console.warn(`[WakeWordService] Setup requirement: ${this.wakeModelError}`);
      }
      this.broadcastStatus();
    } else if (type === 'listening_started') {
      this.isListening = true;
      this.activeDevice = (event.device as string) || 'Default Microphone';
      this.lastError = this.wakeModelError || null;
      this.broadcastStatus();
    } else if (type === 'listening_stopped') {
      this.isListening = false;
      this.isCapturingCommand = false;
      this.broadcastStatus();
    } else if (type === 'detection') {
      this.handleWakeWordDetection({
        wakeWord: (event.wake_word as string) || WAKE_PHRASE_MODEL,
        role: event.role as 'wake' | 'sleep' | undefined,
        score: Number(event.score) || 1.0,
        threshold: typeof event.threshold === 'number' ? event.threshold : undefined,
        inferenceMs: typeof event.inference_ms === 'number' ? event.inference_ms : undefined,
        latencyMs: typeof event.latency_ms === 'number' ? event.latency_ms : null,
        state: (event.state as 'sleeping' | 'awake') || this.companionState,
        simulated: Boolean(event.simulated),
        timestamp: Number(event.timestamp) || Date.now(),
      });
    } else if (
      type === 'command_capture_started' ||
      type === 'speech_started' ||
      type === 'command_capture_ended' ||
      type === 'command_capture_cancelled' ||
      type === 'command_transcribed'
    ) {
      if (type === 'command_capture_started') {
        this.isCapturingCommand = true;
      } else if (type === 'command_capture_ended' || type === 'command_capture_cancelled') {
        this.isCapturingCommand = false;
      }
      this.broadcastStatus();
      voiceCommandService.handlePythonEvent(event);
    } else if (type === 'error') {
      this.lastError = (event.message as string) || 'Audio device error';
      console.error(`[WakeWordService] Python reported error [${event.code}]: ${event.message}`);
      this.broadcastStatus();
    }
  }

  /**
   * Handle state-aware wake ('Hey Hedwig') and sleep ('Mischief managed') detections:
   * - While sleeping: ONLY 'hey_hedwig' wakes the owl and initiates a continuous command session.
   *   'mischief_managed' does NOT wake a sleeping owl.
   * - While awake: ONLY 'mischief_managed' puts the owl to sleep and stops the continuous session.
   *   'hey_hedwig' does NOT sleep an awake owl or restart another session.
   * - Enforces cooldown & post-wake sleep grace period to prevent accidental state bouncing.
   */
  public handleWakeWordDetection(detection: WakeWordDetection): void {
    const phrase = (detection.wakeWord || '').trim().toLowerCase();
    const now = Date.now();

    if (this.companionState === 'sleeping') {
      if (phrase !== WAKE_PHRASE_MODEL) {
        console.log(
          `[WakeWordService] Ignoring "${phrase}" while sleeping (only "${WAKE_PHRASE_MODEL}" can wake)`
        );
        return;
      }

      if (now - this.lastDetectionTime < this.cooldownMs) {
        console.log(
          `[WakeWordService] Wake detection ignored due to cooldown (${now - this.lastDetectionTime}ms < ${this.cooldownMs}ms)`
        );
        return;
      }

      this.lastDetectionTime = now;
      this.lastWakeTime = now;
      console.log(
        `[WakeWordService] Wake phrase "${phrase}" detected in state "sleeping" ` +
          `(score=${detection.score.toFixed(3)}, threshold=${detection.threshold ?? this.wakeScoreThreshold}, latencyMs=${detection.latencyMs ?? 'n/a'})`
      );

      this.sendToRenderer('voice:wake-word-detected', detection);

      // WAKE UP SEQUENCE
      this.companionState = 'awake';
      this.pythonProcess.sendCommand({ cmd: 'set_state', state: 'awake' });

      // 1. Position relative to active foreground window & bring visibly above it without stealing focus
      if (this.callbacks?.moveToForeground) {
        this.callbacks.moveToForeground();
      }

      // 2. Trigger wake-up in avatar state machine
      if (this.callbacks?.onWakeUp) {
        this.callbacks.onWakeUp();
      }
      this.sendToRenderer('companion:wake-up', { voiceActivated: true });

      // 3. Start continuous voice command session
      if (!this.isMicEnabled) {
        this.setMicEnabled(true);
      }
      voiceCommandService.startContinuousSession();
    } else {
      if (phrase !== SLEEP_PHRASE_MODEL) {
        console.log(
          `[WakeWordService] Ignoring "${phrase}" while awake (only "${SLEEP_PHRASE_MODEL}" can sleep)`
        );
        return;
      }

      if (now - this.lastWakeTime < this.cooldownMs) {
        console.log(
          `[WakeWordService] Sleep detection ignored during post-wake grace window (${now - this.lastWakeTime}ms < ${this.cooldownMs}ms)`
        );
        return;
      }

      if (now - this.lastDetectionTime < this.cooldownMs) {
        console.log(
          `[WakeWordService] Sleep detection ignored due to cooldown (${now - this.lastDetectionTime}ms < ${this.cooldownMs}ms)`
        );
        return;
      }

      this.lastDetectionTime = now;
      console.log(`[WakeWordService] Sleep phrase "${phrase}" detected in state "awake"`);

      this.sendToRenderer('voice:wake-word-detected', detection);

      // GO TO SLEEP SEQUENCE
      this.companionState = 'sleeping';
      this.pythonProcess.sendCommand({ cmd: 'set_state', state: 'sleeping' });
      voiceCommandService.endSession();
      this.cancelCommandCapture();

      if (this.callbacks?.moveToSleepingPos) {
        this.callbacks.moveToSleepingPos();
      }
      if (this.callbacks?.onGoToSleep) {
        this.callbacks.onGoToSleep();
      }
      this.sendToRenderer('companion:go-to-sleep', { voiceActivated: true });
    }
  }

  public init(mainWindow: BrowserWindow, callbacks: WakeWordServiceCallbacks): void {
    this.mainWindow = mainWindow;
    this.callbacks = callbacks;

    voiceCommandService.init(mainWindow, this.pythonProcess, {
      onGoToSleep: () => {
        this.setCompanionState('sleeping');
        if (this.callbacks?.moveToSleepingPos) {
          this.callbacks.moveToSleepingPos();
        }
        if (this.callbacks?.onGoToSleep) {
          this.callbacks.onGoToSleep();
        }
        this.sendToRenderer('companion:go-to-sleep', { voiceActivated: false });
      },
      onWakeUp: () => {
        this.setCompanionState('awake');
        if (this.callbacks?.moveToForeground) {
          this.callbacks.moveToForeground();
        }
        if (this.callbacks?.onWakeUp) {
          this.callbacks.onWakeUp();
        }
        this.sendToRenderer('companion:wake-up', { voiceActivated: false });
      },
      onResetInactivityTimer: () => {
        if (this.callbacks?.onResetInactivityTimer) {
          this.callbacks.onResetInactivityTimer();
        }
        this.sendToRenderer('companion:record-activity');
      },
      onResumeListening: (silentReArm?: boolean) => {
        this.startCommandCapture(Boolean(silentReArm));
      },
      canResumeListening: () => {
        return this.companionState === 'awake' && this.isMicEnabled;
      },
    });

    const started = this.pythonProcess.start();
    if (started) {
      this.pythonProcess.sendCommand({ cmd: 'set_state', state: this.companionState });

      if (this.isMicEnabled) {
        console.log('[WakeWordService] Starting audio capture according to saved user preference.');
        setTimeout(() => {
          this.pythonProcess.sendCommand({ cmd: 'start_listening' });
        }, 300);
      }
    }
  }

  public startCommandCapture(silentReArm: boolean = false): void {
    if (this.companionState !== 'awake' && !silentReArm) {
      // Allow explicit test start only if mic is enabled
      if (!this.isMicEnabled) {
        this.setMicEnabled(true);
      }
    } else if (!this.isMicEnabled) {
      this.setMicEnabled(true);
    }
    voiceCommandService.startCommandCapture(silentReArm);
  }

  public cancelCommandCapture(): void {
    voiceCommandService.cancelCommandCapture();
    this.isCapturingCommand = false;
    this.broadcastStatus();
  }

  public setAssistantSpeaking(speaking: boolean): void {
    voiceCommandService.setAssistantSpeaking(speaking);
  }

  public getStatus(): VoiceActivationStatus {
    return {
      isMicEnabled: this.isMicEnabled,
      isListening: this.isListening,
      modelLoaded: this.modelLoaded,
      modelName: this.modelName,
      modelPath: this.modelPath,
      error: this.lastError,
      wakeModelName: this.wakeModelName,
      wakeModelLoaded: this.wakeModelLoaded,
      wakeModelPath: this.wakeModelPath,
      wakeModelError: this.wakeModelError,
      sleepModelName: this.sleepModelName,
      sleepModelLoaded: this.sleepModelLoaded,
      sleepModelPath: this.sleepModelPath,
      sleepModelError: this.sleepModelError,
      missingModels: [...this.missingModels],
      wakeScoreThreshold: this.wakeScoreThreshold,
      sleepScoreThreshold: this.sleepScoreThreshold,
      activeDevice: this.activeDevice,
      isCapturingCommand: this.isCapturingCommand,
      continuousSessionActive: voiceCommandService.isSessionActive(),
    };
  }

  public toggleMic(): boolean {
    return this.setMicEnabled(!this.isMicEnabled);
  }

  public setMicEnabled(enabled: boolean): boolean {
    this.isMicEnabled = Boolean(enabled);
    this.persistPreference();

    if (this.isMicEnabled) {
      if (!this.pythonProcess.isRunning()) {
        this.pythonProcess.start();
      }
      this.pythonProcess.sendCommand({ cmd: 'start_listening' });
    } else {
      voiceCommandService.endSession();
      this.cancelCommandCapture();
      this.pythonProcess.sendCommand({ cmd: 'stop_listening' });
      this.isListening = false;
      this.isCapturingCommand = false;
    }

    this.broadcastStatus();
    return this.isMicEnabled;
  }

  public setCompanionState(state: 'sleeping' | 'awake'): void {
    const prevState = this.companionState;
    this.companionState = state;
    if (state === 'awake' && prevState !== 'awake') {
      this.lastWakeTime = Date.now();
    }
    this.pythonProcess.sendCommand({ cmd: 'set_state', state });
    if (state === 'sleeping') {
      voiceCommandService.endSession();
      this.cancelCommandCapture();
      this.isCapturingCommand = false;
      this.broadcastStatus();
    }
  }

  /**
   * Programmatic simulation for automated tests / verification.
   */
  public simulateWakeWord(phrase?: string): void {
    const targetPhrase =
      phrase || (this.companionState === 'sleeping' ? WAKE_PHRASE_MODEL : SLEEP_PHRASE_MODEL);
    this.handleWakeWordDetection({
      wakeWord: targetPhrase,
      role: targetPhrase === WAKE_PHRASE_MODEL ? 'wake' : 'sleep',
      score: 0.99,
      state: this.companionState,
      simulated: true,
      timestamp: Date.now(),
    });
  }

  public getVoiceCommandService(): VoiceCommandService {
    return voiceCommandService;
  }

  public broadcastStatus(): void {
    const status = this.getStatus();
    this.sendToRenderer('voice:status-changed', status);
  }

  private sendToRenderer(channel: string, ...args: unknown[]): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, ...args);
    }
  }

  public async stop(): Promise<void> {
    voiceCommandService.endSession();
    if (this.isListening) {
      this.pythonProcess.sendCommand({ cmd: 'stop_listening' });
      this.isListening = false;
      this.isCapturingCommand = false;
    }
    await this.pythonProcess.stop();
  }
}

export const wakeWordService = new WakeWordService();
