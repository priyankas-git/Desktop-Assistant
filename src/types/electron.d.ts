export interface LifecycleActions {
  setState: (state: 'sleeping' | 'awake') => Promise<void>;
  getState: () => Promise<'sleeping' | 'awake'>;
  onGoToSleep: (callback: (info?: { voiceActivated?: boolean }) => void) => () => void;
  onWakeUp: (callback: (info?: { voiceActivated?: boolean }) => void) => () => void;
  onRecordActivity?: (callback: () => void) => () => void;
}

export interface WindowActions {
  minimize: () => void;
  close: () => void;
  isAlwaysOnTop: () => Promise<boolean>;
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>;
  showContextMenu: (currentExpression: string, isAlwaysOnTop: boolean, isSleeping?: boolean) => void;
  onSetExpression: (callback: (expr: string) => void) => () => void;
  onAlwaysOnTopChanged: (callback: (pinned: boolean) => void) => () => void;
  onToggleDevControls: (callback: () => void) => () => void;
  onManualSleep: (callback: () => void) => () => void;
}

export interface VoiceActivationStatus {
  isMicEnabled: boolean;
  isListening: boolean;
  modelLoaded: boolean;
  modelName: string;
  modelPath: string | null;
  error?: string | null;
  wakeModelName?: string;
  wakeModelLoaded?: boolean;
  wakeModelPath?: string | null;
  wakeModelError?: string | null;
  sleepModelName?: string;
  sleepModelLoaded?: boolean;
  sleepModelPath?: string | null;
  sleepModelError?: string | null;
  missingModels?: string[];
  wakeScoreThreshold?: number;
  sleepScoreThreshold?: number;
  activeDevice?: string;
  isCapturingCommand?: boolean;
  continuousSessionActive?: boolean;
}

export interface WakeWordDetectionData {
  wakeWord: string;
  score: number;
  state: 'sleeping' | 'awake';
  simulated?: boolean;
  timestamp: number;
}

export interface ActionResult {
  success: boolean;
  message: string;
  expression: 'happy' | 'listening' | 'speaking' | 'sleeping';
  category: string;
  details?: Record<string, unknown>;
  shouldSleep?: boolean;
}

export interface VoiceActivationActions {
  toggleMic: () => Promise<boolean>;
  setMicEnabled: (enabled: boolean) => Promise<boolean>;
  getStatus: () => Promise<VoiceActivationStatus>;
  simulateWakeWord: (phrase?: string) => Promise<{ success: boolean }>;
  onStatusChanged: (callback: (status: VoiceActivationStatus) => void) => () => void;
  onWakeWordDetected: (callback: (data: WakeWordDetectionData) => void) => () => void;
}

export interface VoiceCommandActions {
  startListening: () => Promise<void>;
  cancelCommand: () => Promise<void>;
  simulateCommand: (text: string) => Promise<ActionResult>;
  onCommandListening: (callback: (info?: { silentReArm?: boolean }) => void) => () => void;
  onCommandResult: (callback: (result: ActionResult) => void) => () => void;
  onCommandCancelled: (callback: () => void) => () => void;
}

export interface DesktopAssistantAPI {
  version: string;
  platform: string;
  windowActions: WindowActions;
  lifecycle: LifecycleActions;
  voiceActivation: VoiceActivationActions;
  voiceCommand: VoiceCommandActions;
  getAppVersion: () => Promise<string>;
}

declare global {
  interface Window {
    desktopAssistant?: DesktopAssistantAPI;
    __TOGGLE_DEV_CONTROLS__?: () => void;
    __SET_EXPRESSION__?: (expr: string) => void;
    __SET_IDLE_TIMEOUT_MS__?: (ms: number) => void;
    __GET_LIFECYCLE_STATE__?: () => string;
    __WAKE_UP__?: (voiceActivated?: boolean) => void;
    __GO_TO_SLEEP__?: () => void;
    __RESET_IDLE_TIMER__?: () => void;
    __SIMULATE_WAKE_WORD__?: (phrase?: string) => Promise<unknown>;
    __GET_VOICE_STATUS__?: () => Promise<VoiceActivationStatus | undefined>;
    __TOGGLE_MIC__?: () => Promise<boolean | undefined>;
    __SIMULATE_COMMAND__?: (text: string) => Promise<ActionResult | undefined>;
    __START_COMMAND_CAPTURE__?: () => Promise<void>;
    __CANCEL_COMMAND__?: () => Promise<void>;
    __GET_DIALOGUE_TEXT__?: () => string;
  }
}
