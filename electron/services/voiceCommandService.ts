/**
 * Desktop-Assistant: Voice Command Service
 * Bridges Python speech-to-text transcripts, intent interpretation, continuous voice sessions,
 * and safe desktop action execution.
 */

import { BrowserWindow } from 'electron';
import { PythonProcess } from './pythonProcess';
import { interpretCommand, formatCommandIntent, ParsedCommand } from './commandInterpreter';
import { executeAction, ActionResult } from './actionExecutor';

export interface CommandState {
  status: 'idle' | 'listening' | 'transcribing' | 'executing' | 'responded';
  lastTranscript?: string;
  lastResult?: ActionResult;
  continuousSessionActive?: boolean;
  timestamp: number;
}

export interface VoiceCommandCallbacks {
  onGoToSleep?: () => void;
  onWakeUp?: () => void;
  onResetInactivityTimer?: () => void;
  onResumeListening?: (silentReArm?: boolean) => void;
  canResumeListening?: () => boolean;
}

export const COMMAND_CONFIRMATION_DISPLAY_MS = 1600;

export class VoiceCommandService {
  private pythonProcess: PythonProcess | null = null;
  private mainWindow: BrowserWindow | null = null;
  private callbacks: VoiceCommandCallbacks = {};
  private continuousSessionActive: boolean = false;
  private isAssistantSpeaking: boolean = false;
  private resumeListeningTimer: NodeJS.Timeout | null = null;
  private currentState: CommandState = {
    status: 'idle',
    continuousSessionActive: false,
    timestamp: Date.now(),
  };

  public init(
    mainWindow: BrowserWindow,
    pythonProcess: PythonProcess,
    callbacks: VoiceCommandCallbacks = {}
  ): void {
    this.mainWindow = mainWindow;
    this.pythonProcess = pythonProcess;
    this.callbacks = callbacks;
  }

  /**
   * Start a continuous voice command session after wake-word activation.
   */
  public startContinuousSession(): void {
    this.clearResumeTimer();
    this.continuousSessionActive = true;
    this.updateState({ continuousSessionActive: true });
    this.startCommandCapture(false);
  }

  /**
   * Immediately terminate the continuous voice command session (sleep / mic off / cancel).
   */
  public endSession(): void {
    this.clearResumeTimer();
    this.continuousSessionActive = false;
    this.updateState({ status: 'idle', continuousSessionActive: false });
  }

  public isSessionActive(): boolean {
    return this.continuousSessionActive;
  }

  /**
   * Guard against the assistant capturing/transcribing its own future speech output.
   */
  public setAssistantSpeaking(speaking: boolean): void {
    this.isAssistantSpeaking = Boolean(speaking);
    if (this.pythonProcess) {
      this.pythonProcess.sendCommand({
        cmd: 'set_assistant_speaking',
        speaking: this.isAssistantSpeaking,
      });
    }
    if (this.isAssistantSpeaking) {
      this.clearResumeTimer();
    } else if (this.continuousSessionActive) {
      this.scheduleResumeListening(300);
    }
  }

  private clearResumeTimer(): void {
    if (this.resumeListeningTimer !== null) {
      clearTimeout(this.resumeListeningTimer);
      this.resumeListeningTimer = null;
    }
  }

  /**
   * Schedule automatic return to listening after displaying command confirmation dialogue.
   */
  private scheduleResumeListening(delayMs: number = COMMAND_CONFIRMATION_DISPLAY_MS): void {
    this.clearResumeTimer();
    if (!this.continuousSessionActive || this.isAssistantSpeaking) {
      return;
    }

    this.resumeListeningTimer = setTimeout(() => {
      this.resumeListeningTimer = null;
      if (!this.continuousSessionActive || this.isAssistantSpeaking) {
        return;
      }
      if (this.callbacks.canResumeListening && !this.callbacks.canResumeListening()) {
        return;
      }
      if (this.callbacks.onResumeListening) {
        this.callbacks.onResumeListening(false);
      } else {
        this.startCommandCapture(false);
      }
    }, delayMs);
  }

  /**
   * Handle events from the Python audio & wake-word process.
   */
  public handlePythonEvent(event: Record<string, unknown>): void {
    const type = event.type as string;

    if (type === 'command_capture_started') {
      this.updateState({ status: 'listening' });
      this.sendToRenderer('voice-command:state-changed', this.currentState);
    } else if (type === 'speech_started') {
      // Actual user speech resets the existing 30s inactivity timer
      if (this.callbacks.onResetInactivityTimer) {
        this.callbacks.onResetInactivityTimer();
      }
      this.sendToRenderer('voice-command:speech-started', { rms: event.rms });
    } else if (type === 'command_capture_ended') {
      this.updateState({ status: 'transcribing' });
      this.sendToRenderer('voice-command:state-changed', this.currentState);
    } else if (type === 'command_capture_cancelled') {
      this.updateState({ status: 'idle' });
      this.sendToRenderer('voice-command:state-changed', this.currentState);
    } else if (type === 'command_transcribed') {
      if (this.isAssistantSpeaking) {
        console.log('[VoiceCommandService] Ignoring transcript received while assistant is speaking.');
        return;
      }
      const text = (event.text as string) || '';
      const empty = Boolean(event.empty) || !text.trim();
      const error = event.error as string | undefined;
      const reason = event.reason as string | undefined;

      this.processSpokenTranscript(text, empty, error, reason);
    }
  }

  /**
   * Process recognized speech transcript: interpret intent and execute action.
   */
  public async processSpokenTranscript(
    rawText: string,
    isEmpty: boolean = false,
    error?: string,
    sttReason?: string
  ): Promise<ActionResult> {
    this.clearResumeTimer();
    this.updateState({ status: 'executing', lastTranscript: rawText });
    this.sendToRenderer('voice-command:state-changed', this.currentState);

    // 1. Handle silent no-speech timeout cleanly without resetting the 30s idle timer
    //    or overwriting the listening UI; quietly keep listening if session is active.
    if ((isEmpty || !rawText.trim()) && sttReason === 'no_speech' && !error) {
      console.log(
        '[VoiceCommandService] Transcription: "" | Normalized: "" | Intent: no_speech | Action: silent re-arm without resetting idle timer'
      );
      const silentResult: ActionResult = {
        success: false,
        message: "I'm listening!",
        expression: 'listening',
        category: 'no_speech',
      };
      this.updateState({ status: 'idle' });
      this.sendToRenderer('voice-command:state-changed', this.currentState);

      if (
        this.continuousSessionActive &&
        !this.isAssistantSpeaking &&
        (!this.callbacks.canResumeListening || this.callbacks.canResumeListening())
      ) {
        if (this.callbacks.onResumeListening) {
          this.callbacks.onResumeListening(true);
        } else {
          this.startCommandCapture(true);
        }
      }
      return silentResult;
    }

    // 2. Handle empty / unintelligible speech or STT error
    if (isEmpty || !rawText.trim()) {
      const rejectionReason = error ? `STT error: ${error}` : 'Empty or unintelligible audio transcript';
      console.log(
        `[VoiceCommandService] Transcription: "${rawText}" | Normalized: "" | Intent: unintelligible | Rejection reason: ${rejectionReason}`
      );
      const emptyResult: ActionResult = {
        success: false,
        message: error ? 'Speech recognition is currently unavailable.' : "I didn't quite catch that. Try again?",
        expression: 'speaking',
        category: 'unintelligible',
      };
      this.dispatchActionResult(emptyResult);
      return emptyResult;
    }

    // 3. Interpret command
    const parsedCommand: ParsedCommand = interpretCommand(rawText);
    const matchedIntent = formatCommandIntent(parsedCommand);
    const rejectionReason =
      parsedCommand.category === 'unsupported'
        ? parsedCommand.reason
        : parsedCommand.category === 'ambiguous'
        ? parsedCommand.clarificationPrompt
        : null;

    console.log(
      `[VoiceCommandService] Transcription: "${rawText}" | Normalized: "${parsedCommand.normalizedText}" | Intent: ${matchedIntent}` +
        (rejectionReason ? ` | Rejection reason: ${rejectionReason}` : '')
    );

    // 4. Execute desktop action
    const result: ActionResult = await executeAction(parsedCommand);
    this.dispatchActionResult(result);

    return result;
  }

  /**
   * Dispatch action result to companion UI, reset inactivity timer, and continue session if active.
   */
  private dispatchActionResult(result: ActionResult): void {
    this.updateState({ status: 'responded', lastResult: result });

    // Check if result requested sleep transition (e.g. "Mischief managed" or "Go to sleep")
    if (result.shouldSleep) {
      this.endSession();
      if (this.callbacks.onGoToSleep) {
        this.callbacks.onGoToSleep();
      }
      return;
    }

    // Reset existing 30s inactivity timer on recognized/attempted spoken interaction
    if (this.callbacks.onResetInactivityTimer) {
      this.callbacks.onResetInactivityTimer();
    }

    // Send result to renderer dialogue bubble and expression
    this.sendToRenderer('voice-command:result', result);
    this.sendToRenderer('companion:command-result', result);

    // Continue session after displaying confirmation (even on failed actions or unsupported commands)
    if (this.continuousSessionActive) {
      this.scheduleResumeListening(COMMAND_CONFIRMATION_DISPLAY_MS);
    } else {
      setTimeout(() => {
        if (this.currentState.status === 'responded') {
          this.updateState({ status: 'idle' });
          this.sendToRenderer('voice-command:state-changed', this.currentState);
        }
      }, 3500);
    }
  }

  /**
   * Start listening for voice command.
   */
  public startCommandCapture(silentReArm: boolean = false): void {
    if (this.isAssistantSpeaking) {
      return;
    }
    if (this.pythonProcess) {
      this.pythonProcess.sendCommand({ cmd: 'start_command_capture' });
      this.updateState({ status: 'listening' });
      this.sendToRenderer('companion:command-listening', { silentReArm });
    }
  }

  /**
   * Cancel active command capture.
   */
  public cancelCommandCapture(): void {
    this.clearResumeTimer();
    if (this.pythonProcess) {
      this.pythonProcess.sendCommand({ cmd: 'cancel_command_capture' });
    }
    this.updateState({ status: 'idle' });
    this.sendToRenderer('companion:command-cancelled');
  }

  /**
   * Simulate voice command execution directly for testing and verification.
   */
  public async simulateCommand(text: string): Promise<ActionResult> {
    console.log(`[VoiceCommandService] Simulating voice command: "${text}"`);
    return await this.processSpokenTranscript(text, false);
  }

  public getState(): CommandState {
    return { ...this.currentState };
  }

  private updateState(partial: Partial<CommandState>): void {
    this.currentState = {
      ...this.currentState,
      ...partial,
      timestamp: Date.now(),
    };
  }

  private sendToRenderer(channel: string, ...args: unknown[]): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, ...args);
    }
  }
}

export const voiceCommandService = new VoiceCommandService();
