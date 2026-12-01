#!/usr/bin/env python3
"""
Desktop-Assistant: Local Voice Activation & Wake-Word Detector Helper Process.
Uses openWakeWord for local on-device wake-word detection for "Mischief managed"
and faster-whisper for offline speech-to-text command processing.

Communication with Electron:
- Inbound: JSON Lines via standard input (sys.stdin)
- Outbound: JSON Lines via standard output (sys.stdout)
- Diagnostics: Standard error (sys.stderr)
"""

import sys
import os
import json
import time
import queue
import argparse
import threading
from typing import Optional, Dict, Any, List
import numpy as np

# Ensure stdout uses UTF-8 and auto-flushes
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', line_buffering=True)
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8', line_buffering=True)

# Global State
companion_state = "sleeping"
is_listening = False
audio_stream = None
stream_lock = threading.Lock()
WAKE_MODEL_NAME = "hey_hedwig"
SLEEP_MODEL_NAME = "mischief_managed"
TARGET_WAKE_WORD = WAKE_MODEL_NAME

WAKE_SCORE_THRESHOLD = float(os.environ.get("WAKE_WORD_THRESHOLD", "0.30"))
SLEEP_SCORE_THRESHOLD = float(os.environ.get("SLEEP_WORD_THRESHOLD", "0.50"))
WAKE_COOLDOWN_SEC = 2.0
SLEEP_COOLDOWN_SEC = 2.0
POST_WAKE_SLEEP_GRACE_SEC = 2.5
DIAGNOSTIC_LOG_MIN_SCORE = 0.10
DIAGNOSTIC_LOG_INTERVAL_SEC = 0.35

last_wake_detection_time = 0.0
last_sleep_detection_time = 0.0
last_wake_transition_time = 0.0
last_diagnostic_log_time = 0.0
speech_onset_time: Optional[float] = None
audio_queue: "queue.Queue[Optional[np.ndarray]]" = queue.Queue(maxsize=128)
audio_worker_thread: Optional[threading.Thread] = None
audio_worker_stop = threading.Event()

# Check optional dependencies
HAS_SOUNDDEVICE = False
try:
    import sounddevice as sd
    HAS_SOUNDDEVICE = True
except Exception as e:
    sys.stderr.write(f"[wake_word_detector] sounddevice not available: {e}\n")

HAS_OPENWAKEWORD = False
oww_models: Dict[str, Any] = {}
wake_model_loaded = False
wake_model_path: Optional[str] = None
wake_model_error: Optional[str] = None
sleep_model_loaded = False
sleep_model_path: Optional[str] = None
sleep_model_error: Optional[str] = None

# Aggregate legacy status flags (true if at least one custom model loaded)
model_loaded = False
loaded_model_path: Optional[str] = None
model_load_error: Optional[str] = None

try:
    import openwakeword
    HAS_OPENWAKEWORD = True
except Exception as e:
    sys.stderr.write(f"[wake_word_detector] openwakeword not available: {e}\n")
    model_load_error = f"openwakeword import failed: {e}"
    wake_model_error = model_load_error
    sleep_model_error = model_load_error

# faster-whisper for Offline Speech-to-Text
HAS_FASTER_WHISPER = False
whisper_model = None
whisper_loaded = False
whisper_load_error: Optional[str] = None

try:
    import faster_whisper
    HAS_FASTER_WHISPER = True
except Exception as e:
    sys.stderr.write(f"[wake_word_detector] faster_whisper not available: {e}\n")
    whisper_load_error = f"faster_whisper import failed: {e}"

# Voice Command Capture & VAD State
is_capturing_command = False
is_transcribing = False
assistant_speaking = False
command_audio_chunks: List[np.ndarray] = []
command_lock = threading.Lock()
transcribe_lock = threading.Lock()
speech_started = False
silence_chunks = 0
SPEECH_RMS_THRESHOLD = 350.0       # Threshold for detecting active speech
SILENCE_RMS_THRESHOLD = 280.0      # Threshold for detecting silence after speech
SILENCE_CHUNKS_THRESHOLD = 15      # 15 * 80ms = 1.20s silence ends utterance
MAX_COMMAND_CHUNKS = 100           # 100 * 80ms = 8.0s maximum command duration
INITIAL_SILENCE_CHUNKS = 50        # 50 * 80ms = 4.0s timeout if user never spoke


def emit_event(event_type: str, data: Optional[Dict[str, Any]] = None) -> None:
    """Emit a JSON line to sys.stdout."""
    payload = {"type": event_type}
    if data:
        payload.update(data)
    try:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()
    except Exception as e:
        sys.stderr.write(f"[wake_word_detector] Failed to write event: {e}\n")


def find_model_path(model_dir: str, model_name: str = SLEEP_MODEL_NAME) -> Optional[str]:
    """Look for <model_name>.onnx/.tflite or underscore-stripped variant (e.g. heyhedwig.onnx)."""
    compact_name = model_name.replace("_", "")
    names = [model_name] if compact_name == model_name else [model_name, compact_name]
    for name in names:
        for ext in (".onnx", ".tflite"):
            candidate = os.path.join(model_dir, f"{name}{ext}")
            if os.path.isfile(candidate):
                return os.path.abspath(candidate)
    return None


def _load_single_oww_model(model_path: str, label: str) -> Any:
    """Instantiate an openWakeWord Model for a single custom model file."""
    framework = "tflite" if model_path.endswith(".tflite") else "onnx"
    sys.stderr.write(f"[wake_word_detector] Loading {label} model from {model_path} ({framework})...\n")
    model = openwakeword.Model(
        wakeword_models=[model_path],
        inference_framework=framework,
    )
    sys.stderr.write(f"[wake_word_detector] {label} model loaded successfully: {list(model.models.keys())}\n")
    return model


def init_wake_word_model(model_dir: str) -> None:
    """Initialize separate openWakeWord models for wake ('Hey Hedwig') and sleep ('Mischief managed')."""
    global oww_models, model_loaded, loaded_model_path, model_load_error
    global wake_model_loaded, wake_model_path, wake_model_error
    global sleep_model_loaded, sleep_model_path, sleep_model_error

    oww_models = {}
    wake_model_loaded = False
    wake_model_path = None
    wake_model_error = None
    sleep_model_loaded = False
    sleep_model_path = None
    sleep_model_error = None

    if not HAS_OPENWAKEWORD:
        model_loaded = False
        return

    found_wake_path = find_model_path(model_dir, WAKE_MODEL_NAME)
    found_sleep_path = find_model_path(model_dir, SLEEP_MODEL_NAME)

    # Share a single openWakeWord Model when both ONNX models exist so MelSpectrogram/embedding
    # computation runs once per 80ms chunk and feature buffers remain warm across state transitions.
    if found_wake_path and found_sleep_path and (
        found_wake_path.endswith(".onnx") == found_sleep_path.endswith(".onnx")
    ):
        try:
            framework = "tflite" if found_wake_path.endswith(".tflite") else "onnx"
            sys.stderr.write(
                f"[wake_word_detector] Loading shared dual-model openWakeWord ({framework}): "
                f"{os.path.basename(found_wake_path)} + {os.path.basename(found_sleep_path)}...\n"
            )
            shared_model = openwakeword.Model(
                wakeword_models=[found_wake_path, found_sleep_path],
                inference_framework=framework,
            )
            oww_models[WAKE_MODEL_NAME] = shared_model
            oww_models[SLEEP_MODEL_NAME] = shared_model
            wake_model_loaded = True
            wake_model_path = found_wake_path
            sleep_model_loaded = True
            sleep_model_path = found_sleep_path
            sys.stderr.write(
                f"[wake_word_detector] Shared dual-model loaded successfully: {list(shared_model.models.keys())}\n"
            )
        except Exception as e:
            sys.stderr.write(f"[wake_word_detector] Shared dual-model load failed ({e}), falling back to separate instances...\n")

    # Fallback / individual loading if only one model exists or shared load failed
    if not wake_model_loaded:
        if not found_wake_path:
            wake_model_error = (
                f"Custom wake-word model '{WAKE_MODEL_NAME}.onnx' not found in '{model_dir}'. "
                "Train 'Hey Hedwig' with openWakeWord and place hey_hedwig.onnx in models/wake_words/."
            )
            sys.stderr.write(f"[wake_word_detector] {wake_model_error}\n")
        else:
            try:
                oww_models[WAKE_MODEL_NAME] = _load_single_oww_model(found_wake_path, "wake")
                wake_model_loaded = True
                wake_model_path = found_wake_path
            except Exception as e:
                wake_model_error = f"Failed to instantiate wake model '{WAKE_MODEL_NAME}': {e}"
                sys.stderr.write(f"[wake_word_detector] {wake_model_error}\n")

    if not sleep_model_loaded:
        if not found_sleep_path:
            sleep_model_error = (
                f"Custom sleep-word model '{SLEEP_MODEL_NAME}.onnx' not found in '{model_dir}'. "
                "See models/wake_words/README.md for training instructions."
            )
            sys.stderr.write(f"[wake_word_detector] {sleep_model_error}\n")
        else:
            try:
                oww_models[SLEEP_MODEL_NAME] = _load_single_oww_model(found_sleep_path, "sleep")
                sleep_model_loaded = True
                sleep_model_path = found_sleep_path
            except Exception as e:
                sleep_model_error = f"Failed to instantiate sleep model '{SLEEP_MODEL_NAME}': {e}"
                sys.stderr.write(f"[wake_word_detector] {sleep_model_error}\n")

    model_loaded = wake_model_loaded or sleep_model_loaded
    loaded_model_path = wake_model_path or sleep_model_path
    missing_errors = [err for err in (wake_model_error, sleep_model_error) if err]
    model_load_error = "; ".join(missing_errors) if missing_errors else None


def get_whisper_model():
    """Lazy load faster-whisper model on CPU."""
    global whisper_model, whisper_loaded, whisper_load_error
    if whisper_model is not None:
        return whisper_model
    if not HAS_FASTER_WHISPER:
        return None
    try:
        sys.stderr.write("[wake_word_detector] Loading faster-whisper tiny.en model on CPU...\n")
        whisper_model = faster_whisper.WhisperModel("tiny.en", device="cpu", compute_type="int8")
        whisper_loaded = True
        whisper_load_error = None
        sys.stderr.write("[wake_word_detector] faster-whisper tiny.en model loaded successfully.\n")
        return whisper_model
    except Exception as e:
        whisper_loaded = False
        whisper_load_error = str(e)
        sys.stderr.write(f"[wake_word_detector] Failed to load faster-whisper model: {e}\n")
        return None


def get_current_status() -> Dict[str, Any]:
    """Return dictionary of current detector status."""
    missing_models: List[str] = []
    if not wake_model_loaded:
        missing_models.append(f"{WAKE_MODEL_NAME}.onnx")
    if not sleep_model_loaded:
        missing_models.append(f"{SLEEP_MODEL_NAME}.onnx")

    return {
        "openwakeword_installed": HAS_OPENWAKEWORD,
        "sounddevice_installed": HAS_SOUNDDEVICE,
        "faster_whisper_installed": HAS_FASTER_WHISPER,
        "model_loaded": model_loaded,
        "stt_loaded": whisper_loaded,
        "model_name": WAKE_MODEL_NAME if wake_model_loaded else SLEEP_MODEL_NAME,
        "model_path": loaded_model_path,
        "error": model_load_error,
        "wake_model_name": WAKE_MODEL_NAME,
        "wake_model_loaded": wake_model_loaded,
        "wake_model_path": wake_model_path,
        "wake_model_error": wake_model_error,
        "sleep_model_name": SLEEP_MODEL_NAME,
        "sleep_model_loaded": sleep_model_loaded,
        "sleep_model_path": sleep_model_path,
        "sleep_model_error": sleep_model_error,
        "missing_models": missing_models,
        "is_listening": is_listening,
        "is_capturing_command": is_capturing_command,
        "is_transcribing": is_transcribing,
        "assistant_speaking": assistant_speaking,
        "companion_state": companion_state,
        "score_threshold": WAKE_SCORE_THRESHOLD,
        "cooldown_sec": WAKE_COOLDOWN_SEC,
        "wake_score_threshold": WAKE_SCORE_THRESHOLD,
        "sleep_score_threshold": SLEEP_SCORE_THRESHOLD,
        "wake_cooldown_sec": WAKE_COOLDOWN_SEC,
        "sleep_cooldown_sec": SLEEP_COOLDOWN_SEC,
    }


def _normalize_model_key(value: str) -> str:
    return value.lower().replace("_", "").replace("-", "").replace(" ", "")


def _match_model_prediction(predictions: Dict[str, Any], target_name: str) -> float:
    """Extract highest prediction score matching target_name from openWakeWord output."""
    best = 0.0
    norm_target = _normalize_model_key(target_name)
    for name, score in predictions.items():
        norm_name = _normalize_model_key(name)
        if norm_target in norm_name or norm_name in norm_target:
            best = max(best, float(score))
    return best


def process_audio_chunk(chunk: np.ndarray, chunk_rms: Optional[float] = None) -> Optional[str]:
    """
    State-aware wake/sleep model inference on a 16kHz 1280-sample PCM chunk.
    Keeps the shared openWakeWord model buffer continuously warm across states,
    logs diagnostic confidence scores/latency, and enforces state-aware thresholds & cooldowns.
    Returns detected model name ('hey_hedwig' or 'mischief_managed') if triggered, else None.
    """
    global last_wake_detection_time, last_sleep_detection_time
    global last_diagnostic_log_time, speech_onset_time

    if not is_listening or assistant_speaking:
        return None

    now = time.time()
    rms = chunk_rms if chunk_rms is not None else float(np.sqrt(np.mean(chunk.astype(np.float32) ** 2)))

    if companion_state == "sleeping":
        if rms > SPEECH_RMS_THRESHOLD:
            if speech_onset_time is None or (now - speech_onset_time > 2.5):
                speech_onset_time = now
        elif speech_onset_time is not None and (now - speech_onset_time > 2.5):
            speech_onset_time = None

    try:
        t_inf_start = time.perf_counter()
        wake_mdl = oww_models.get(WAKE_MODEL_NAME)
        sleep_mdl = oww_models.get(SLEEP_MODEL_NAME)

        # Run single inference pass when both models share an openWakeWord instance
        if wake_mdl is not None and wake_mdl is sleep_mdl:
            predictions = wake_mdl.predict(chunk)
            wake_score = _match_model_prediction(predictions, WAKE_MODEL_NAME)
            sleep_score = _match_model_prediction(predictions, SLEEP_MODEL_NAME)
        else:
            wake_score = 0.0
            sleep_score = 0.0
            if companion_state == "sleeping" and wake_model_loaded and wake_mdl is not None:
                wake_score = _match_model_prediction(wake_mdl.predict(chunk), WAKE_MODEL_NAME)
            elif companion_state == "awake" and sleep_model_loaded and sleep_mdl is not None:
                sleep_score = _match_model_prediction(sleep_mdl.predict(chunk), SLEEP_MODEL_NAME)

        inference_ms = round((time.perf_counter() - t_inf_start) * 1000.0, 2)

        if companion_state == "sleeping":
            if not wake_model_loaded:
                return None

            if wake_score >= WAKE_SCORE_THRESHOLD and (now - last_wake_detection_time >= WAKE_COOLDOWN_SEC):
                last_wake_detection_time = now
                latency_ms = int((now - speech_onset_time) * 1000) if speech_onset_time is not None else None
                speech_onset_time = None
                sys.stderr.write(
                    f"[wake_word_detector] WAKE DETECTED ({WAKE_MODEL_NAME}): "
                    f"score={wake_score:.4f} >= threshold={WAKE_SCORE_THRESHOLD:.2f}, "
                    f"inference_ms={inference_ms}, latency_ms={latency_ms}\n"
                )
                emit_event("detection", {
                    "wake_word": WAKE_MODEL_NAME,
                    "role": "wake",
                    "score": float(wake_score),
                    "threshold": WAKE_SCORE_THRESHOLD,
                    "inference_ms": inference_ms,
                    "latency_ms": latency_ms,
                    "state": companion_state,
                    "simulated": False,
                    "timestamp": int(now * 1000),
                })
                return WAKE_MODEL_NAME

            if wake_score >= DIAGNOSTIC_LOG_MIN_SCORE and (now - last_diagnostic_log_time >= DIAGNOSTIC_LOG_INTERVAL_SEC):
                last_diagnostic_log_time = now
                sys.stderr.write(
                    f"[wake_word_detector] diag (sleeping) {WAKE_MODEL_NAME}={wake_score:.4f} "
                    f"(threshold={WAKE_SCORE_THRESHOLD:.2f}, {SLEEP_MODEL_NAME}={sleep_score:.4f}, inf={inference_ms}ms)\n"
                )

        elif companion_state == "awake":
            # Prevent immediate bounce back to sleep right after a wake transition
            if now - last_wake_transition_time < POST_WAKE_SLEEP_GRACE_SEC:
                return None
            if not sleep_model_loaded:
                return None

            if sleep_score >= SLEEP_SCORE_THRESHOLD and (now - last_sleep_detection_time >= SLEEP_COOLDOWN_SEC):
                last_sleep_detection_time = now
                sys.stderr.write(
                    f"[wake_word_detector] SLEEP DETECTED ({SLEEP_MODEL_NAME}): "
                    f"score={sleep_score:.4f} >= threshold={SLEEP_SCORE_THRESHOLD:.2f}, "
                    f"inference_ms={inference_ms}\n"
                )
                emit_event("detection", {
                    "wake_word": SLEEP_MODEL_NAME,
                    "role": "sleep",
                    "score": float(sleep_score),
                    "threshold": SLEEP_SCORE_THRESHOLD,
                    "inference_ms": inference_ms,
                    "state": companion_state,
                    "simulated": False,
                    "timestamp": int(now * 1000),
                })
                return SLEEP_MODEL_NAME

            if sleep_score >= DIAGNOSTIC_LOG_MIN_SCORE and (now - last_diagnostic_log_time >= DIAGNOSTIC_LOG_INTERVAL_SEC):
                last_diagnostic_log_time = now
                sys.stderr.write(
                    f"[wake_word_detector] diag (awake) {SLEEP_MODEL_NAME}={sleep_score:.4f} "
                    f"(threshold={SLEEP_SCORE_THRESHOLD:.2f}, {WAKE_MODEL_NAME}={wake_score:.4f}, inf={inference_ms}ms)\n"
                )
    except Exception as e:
        sys.stderr.write(f"[wake_word_detector] Error during wake-word inference: {e}\n")

    return None


def transcribe_audio_thread(chunks: List[np.ndarray], reason: str) -> None:
    """Background thread to transcribe captured audio and emit result."""
    global is_transcribing
    if not chunks or reason == "timeout_no_speech":
        emit_event("command_transcribed", {
            "text": "",
            "empty": True,
            "reason": "no_speech",
            "timestamp": int(time.time() * 1000)
        })
        return

    with transcribe_lock:
        is_transcribing = True
        try:
            # Concatenate PCM int16 chunks and normalize to [-1.0, 1.0] float32
            audio_int16 = np.concatenate(chunks)
            audio_float = audio_int16.astype(np.float32) / 32768.0

            model = get_whisper_model()
            if model is None:
                emit_event("command_transcribed", {
                    "text": "",
                    "error": whisper_load_error or "STT model unavailable",
                    "empty": True,
                    "timestamp": int(time.time() * 1000)
                })
                return

            start_t = time.time()
            segments, info = model.transcribe(audio_float, language="en", temperature=0.0, beam_size=1)
            transcript = " ".join([seg.text for seg in segments]).strip()
            duration_ms = int((time.time() - start_t) * 1000)

            emit_event("command_transcribed", {
                "text": transcript,
                "empty": not bool(transcript),
                "duration_ms": duration_ms,
                "audio_duration_sec": round(len(audio_float) / 16000.0, 2),
                "simulated": False,
                "timestamp": int(time.time() * 1000),
            })
        except Exception as e:
            sys.stderr.write(f"[wake_word_detector] STT transcription failed: {e}\n")
            emit_event("command_transcribed", {
                "text": "",
                "error": str(e),
                "empty": True,
                "timestamp": int(time.time() * 1000)
            })
        finally:
            is_transcribing = False


def finalize_command_capture(reason: str) -> None:
    """End audio capture and launch transcription (without spawning overlapping Whisper sessions)."""
    global is_capturing_command, command_audio_chunks, speech_started, silence_chunks
    chunks_to_process = list(command_audio_chunks)
    is_capturing_command = False
    command_audio_chunks = []
    speech_started = False
    silence_chunks = 0

    emit_event("command_capture_ended", {
        "reason": reason,
        "chunks_captured": len(chunks_to_process)
    })

    if not chunks_to_process or reason == "timeout_no_speech":
        emit_event("command_transcribed", {
            "text": "",
            "empty": True,
            "reason": "no_speech",
            "timestamp": int(time.time() * 1000)
        })
        return

    threading.Thread(
        target=transcribe_audio_thread,
        args=(chunks_to_process, reason),
        daemon=True
    ).start()


def _process_queued_chunk(chunk: np.ndarray) -> None:
    """Process a single 80ms PCM chunk off the real-time PortAudio callback thread."""
    global is_capturing_command, command_audio_chunks, speech_started, silence_chunks

    if not is_listening or assistant_speaking:
        return

    rms = float(np.sqrt(np.mean(chunk.astype(np.float32) ** 2)))

    # While awake, continuously monitor for the sleep phrase ('Mischief managed')
    # even during command capture so the user can end a continuous session anytime.
    if companion_state == "awake":
        detected = process_audio_chunk(chunk, chunk_rms=rms)
        if detected == SLEEP_MODEL_NAME:
            with command_lock:
                if is_capturing_command:
                    is_capturing_command = False
                    command_audio_chunks = []
                    speech_started = False
                    silence_chunks = 0
                    emit_event("command_capture_cancelled", {
                        "reason": "sleep_phrase",
                        "timestamp": int(time.time() * 1000)
                    })
            return

    with command_lock:
        if is_capturing_command:
            command_audio_chunks.append(chunk)

            if not speech_started:
                if rms > SPEECH_RMS_THRESHOLD:
                    speech_started = True
                    silence_chunks = 0
                    emit_event("speech_started", {"rms": rms})
                elif len(command_audio_chunks) >= INITIAL_SILENCE_CHUNKS:
                    finalize_command_capture("timeout_no_speech")
            else:
                if rms < SILENCE_RMS_THRESHOLD:
                    silence_chunks += 1
                    if silence_chunks >= SILENCE_CHUNKS_THRESHOLD:
                        finalize_command_capture("silence_timeout")
                else:
                    silence_chunks = 0

                if len(command_audio_chunks) >= MAX_COMMAND_CHUNKS:
                    finalize_command_capture("max_duration")
            return

    # When sleeping, evaluate the wake model ('Hey Hedwig')
    if companion_state == "sleeping":
        process_audio_chunk(chunk, chunk_rms=rms)


def audio_worker_loop() -> None:
    """Dedicated worker thread draining audio_queue without blocking PortAudio."""
    while not audio_worker_stop.is_set():
        try:
            chunk = audio_queue.get(timeout=0.1)
        except queue.Empty:
            continue
        if chunk is None:
            break
        try:
            _process_queued_chunk(chunk)
        except Exception as e:
            sys.stderr.write(f"[wake_word_detector] Audio worker error: {e}\n")


def _ensure_audio_worker_started() -> None:
    global audio_worker_thread
    if audio_worker_thread is not None and audio_worker_thread.is_alive():
        return
    audio_worker_stop.clear()
    audio_worker_thread = threading.Thread(target=audio_worker_loop, daemon=True)
    audio_worker_thread.start()


def audio_callback(indata, frames, time_info, status):
    """Non-blocking callback from sounddevice InputStream."""
    if status:
        sys.stderr.write(f"[wake_word_detector] Audio callback status: {status}\n")

    if not is_listening or assistant_speaking:
        return

    # Copy buffer and hand off immediately to worker queue to prevent input overflows
    chunk = indata.flatten().copy()
    try:
        audio_queue.put_nowait(chunk)
    except queue.Full:
        try:
            audio_queue.get_nowait()
            audio_queue.put_nowait(chunk)
        except Exception:
            pass


def start_audio_capture() -> bool:
    """Start capturing microphone audio using sounddevice."""
    global audio_stream, is_listening

    with stream_lock:
        if is_listening and audio_stream is not None:
            return True

        if not HAS_SOUNDDEVICE:
            emit_event("error", {
                "code": "DEPENDENCY_MISSING",
                "message": "sounddevice library is not installed."
            })
            return False

        try:
            _ensure_audio_worker_started()
            # 16000 Hz, mono, 16-bit int, 1280 samples (80 ms chunk)
            audio_stream = sd.InputStream(
                samplerate=16000,
                channels=1,
                dtype='int16',
                blocksize=1280,
                callback=audio_callback,
            )
            audio_stream.start()
            is_listening = True
            device_info = sd.query_devices(kind='input')
            emit_event("listening_started", {
                "device": device_info.get("name", "Default Microphone") if device_info else "Default"
            })
            emit_event("status", get_current_status())

            # Warm up STT model in background
            if HAS_FASTER_WHISPER and whisper_model is None:
                threading.Thread(target=get_whisper_model, daemon=True).start()

            return True
        except Exception as e:
            is_listening = False
            audio_stream = None
            emit_event("error", {
                "code": "MIC_OPEN_FAILED",
                "message": f"Failed to open microphone: {e}"
            })
            emit_event("status", get_current_status())
            return False


def stop_audio_capture() -> None:
    """Stop audio capture and release microphone device."""
    global audio_stream, is_listening, is_capturing_command, command_audio_chunks

    with stream_lock:
        is_listening = False
        with command_lock:
            is_capturing_command = False
            command_audio_chunks = []

        while not audio_queue.empty():
            try:
                audio_queue.get_nowait()
            except queue.Empty:
                break

        if audio_stream is not None:
            try:
                audio_stream.stop()
                audio_stream.close()
            except Exception as e:
                sys.stderr.write(f"[wake_word_detector] Error closing stream: {e}\n")
            finally:
                audio_stream = None

        emit_event("listening_stopped")
        emit_event("status", get_current_status())


def start_command_capture() -> None:
    """Switch audio stream to command capture mode without opening duplicate streams."""
    global is_capturing_command, command_audio_chunks, speech_started, silence_chunks

    if assistant_speaking:
        emit_event("command_capture_cancelled", {
            "reason": "assistant_speaking",
            "timestamp": int(time.time() * 1000)
        })
        return

    # Ensure single audio stream is capturing
    if not is_listening:
        start_audio_capture()

    with command_lock:
        is_capturing_command = True
        command_audio_chunks = []
        speech_started = False
        silence_chunks = 0

    emit_event("command_capture_started", {"timestamp": int(time.time() * 1000)})


def cancel_command_capture() -> None:
    """Cancel command capture and clear buffer."""
    global is_capturing_command, command_audio_chunks, speech_started, silence_chunks

    with command_lock:
        is_capturing_command = False
        command_audio_chunks = []
        speech_started = False
        silence_chunks = 0

    emit_event("command_capture_cancelled", {"timestamp": int(time.time() * 1000)})


def trigger_simulated_detection(wake_word: Optional[str] = None) -> None:
    """Simulate state-aware wake/sleep phrase detection for testing."""
    global last_wake_detection_time, last_sleep_detection_time

    phrase = wake_word or (WAKE_MODEL_NAME if companion_state == "sleeping" else SLEEP_MODEL_NAME)
    now = time.time()

    if companion_state == "sleeping":
        if phrase != WAKE_MODEL_NAME:
            emit_event("detection_ignored", {
                "wake_word": phrase,
                "state": companion_state,
                "reason": "wrong_state_for_model",
                "timestamp": int(now * 1000),
            })
            return
        if now - last_wake_detection_time >= WAKE_COOLDOWN_SEC:
            last_wake_detection_time = now
            emit_event("detection", {
                "wake_word": phrase,
                "role": "wake",
                "score": 0.99,
                "state": companion_state,
                "simulated": True,
                "timestamp": int(now * 1000),
            })
        else:
            emit_event("cooldown_active", {
                "wake_word": phrase,
                "time_remaining_ms": int((WAKE_COOLDOWN_SEC - (now - last_wake_detection_time)) * 1000)
            })
    else:
        if phrase != SLEEP_MODEL_NAME:
            emit_event("detection_ignored", {
                "wake_word": phrase,
                "state": companion_state,
                "reason": "wrong_state_for_model",
                "timestamp": int(now * 1000),
            })
            return
        if now - last_wake_transition_time < POST_WAKE_SLEEP_GRACE_SEC:
            emit_event("cooldown_active", {
                "wake_word": phrase,
                "reason": "post_wake_grace",
                "time_remaining_ms": int((POST_WAKE_SLEEP_GRACE_SEC - (now - last_wake_transition_time)) * 1000)
            })
            return
        if now - last_sleep_detection_time >= SLEEP_COOLDOWN_SEC:
            last_sleep_detection_time = now
            emit_event("detection", {
                "wake_word": phrase,
                "role": "sleep",
                "score": 0.99,
                "state": companion_state,
                "simulated": True,
                "timestamp": int(now * 1000),
            })
        else:
            emit_event("cooldown_active", {
                "wake_word": phrase,
                "time_remaining_ms": int((SLEEP_COOLDOWN_SEC - (now - last_sleep_detection_time)) * 1000)
            })


def handle_command(cmd_obj: Dict[str, Any]) -> bool:
    """Handle a command received via sys.stdin. Return False to terminate."""
    global companion_state, assistant_speaking, last_wake_transition_time

    cmd = cmd_obj.get("cmd")
    if not cmd:
        return True

    if cmd == "start_listening":
        start_audio_capture()
    elif cmd == "stop_listening":
        stop_audio_capture()
    elif cmd == "start_command_capture":
        start_command_capture()
    elif cmd == "cancel_command_capture":
        cancel_command_capture()
    elif cmd == "set_assistant_speaking":
        assistant_speaking = bool(cmd_obj.get("speaking", False))
        if assistant_speaking and is_capturing_command:
            cancel_command_capture()
    elif cmd == "simulate_command":
        if assistant_speaking:
            return True
        text = cmd_obj.get("text", "")
        emit_event("command_transcribed", {
            "text": text,
            "empty": not bool(text),
            "simulated": True,
            "timestamp": int(time.time() * 1000)
        })
    elif cmd == "set_state":
        next_state = cmd_obj.get("state", "sleeping")
        if next_state in ("sleeping", "awake"):
            if next_state == "awake" and companion_state != "awake":
                last_wake_transition_time = time.time()
            companion_state = next_state
            emit_event("state_changed", {"state": companion_state})
    elif cmd == "get_status":
        emit_event("status", get_current_status())
    elif cmd == "simulate_wake" or cmd == "simulate_detection":
        ww = cmd_obj.get("wake_word")
        trigger_simulated_detection(ww)
    elif cmd == "ping":
        emit_event("pong", {"timestamp": int(time.time() * 1000)})
    elif cmd == "quit":
        emit_event("exited")
        sys.stderr.write("[wake_word_detector] Quit command received. Exiting.\n")
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(0)
    return True


def stdin_reader_loop() -> None:
    """Continuously read commands from sys.stdin line-by-line without read-ahead buffering."""
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            cmd_data = json.loads(line)
            if not handle_command(cmd_data):
                break
        except json.JSONDecodeError as err:
            emit_event("error", {"code": "MALFORMED_JSON", "message": str(err)})
        except Exception as err:
            emit_event("error", {"code": "COMMAND_ERROR", "message": str(err)})

    stop_audio_capture()


def main():
    parser = argparse.ArgumentParser(description="Desktop-Assistant Wake Word & Voice Command Detector")
    parser.add_argument("--model-dir", type=str, default=None, help="Directory containing wake-word models")
    parser.add_argument("--start-listening", action="store_true", help="Start listening immediately on launch")
    parser.add_argument("--test-mode", action="store_true", help="Run self-test and output status")
    args = parser.parse_args()

    # Determine model directory
    script_dir = os.path.dirname(os.path.abspath(__file__))
    project_root = os.path.dirname(script_dir)
    default_model_dir = os.path.join(project_root, "models", "wake_words")
    model_dir = args.model_dir if args.model_dir else default_model_dir

    init_wake_word_model(model_dir)

    # Initial ready notification
    emit_event("ready", get_current_status())

    if args.test_mode:
        emit_event("status", get_current_status())
        return

    if args.start_listening:
        start_audio_capture()

    try:
        stdin_reader_loop()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        stop_audio_capture()
        sys.stderr.write("[wake_word_detector] Exiting cleanly.\n")


if __name__ == "__main__":
    main()
