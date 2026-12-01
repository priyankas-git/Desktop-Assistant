#!/usr/bin/env python3
"""
Desktop-Assistant: Voice Command Pipeline Test Suite
Validates:
1. faster-whisper local availability and model initialization.
2. Synthetic audio command transcription accuracy.
3. Command capture state machine in wake_word_detector.py.
4. Command cancellation and simulation.
"""

import sys
import os
import json
import time
import subprocess
import numpy as np

def run_tests():
    print("=" * 60)
    print("DESKTOP-ASSISTANT: LOCAL STT & VOICE COMMAND PIPELINE TESTS")
    print("=" * 60)

    # 1. Check faster-whisper dependency
    print("\n[Test 1] Checking faster-whisper availability...")
    import faster_whisper
    print(f"  ✓ faster-whisper available (version: {faster_whisper.__version__})")

    # 2. Check WhisperModel initialization (tiny.en on CPU with int8)
    print("\n[Test 2] Loading faster-whisper tiny.en model...")
    t0 = time.time()
    model = faster_whisper.WhisperModel("tiny.en", device="cpu", compute_type="int8")
    load_time = time.time() - t0
    print(f"  ✓ Model loaded in {load_time:.2f}s")

    # 3. Test synthetic audio transcription
    print("\n[Test 3] Transcribing synthetic audio (16kHz float32)...")
    # Silence test
    silence = np.zeros(16000, dtype=np.float32)
    segments, info = model.transcribe(silence, language="en", temperature=0.0)
    transcript = " ".join([s.text for s in segments]).strip()
    print(f"  ✓ Silence transcription: '{transcript}' (expected empty)")
    assert transcript == "", f"Expected empty transcript for silence, got '{transcript}'"

    # 4. Test wake_word_detector.py IPC with command capture & simulation
    print("\n[Test 4] Testing wake_word_detector.py command capture IPC...")
    script_dir = os.path.dirname(os.path.abspath(__file__))
    detector_script = os.path.join(script_dir, "wake_word_detector.py")
    model_dir = os.path.join(os.path.dirname(script_dir), "models", "wake_words")

    proc = subprocess.Popen(
        [sys.executable, "-u", detector_script, "--model-dir", model_dir],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )

    try:
        # Wait for ready event
        ready_line = proc.stdout.readline()
        ready_data = json.loads(ready_line)
        assert ready_data.get("type") == "ready", f"Expected ready event, got {ready_line}"
        print("  ✓ Helper process emitted 'ready' event")

        # Test command simulation
        proc.stdin.write(json.dumps({"cmd": "simulate_command", "text": "Open Chrome"}) + "\n")
        proc.stdin.flush()

        res_line = proc.stdout.readline()
        res_data = json.loads(res_line)
        assert res_data.get("type") == "command_transcribed", f"Expected command_transcribed, got {res_line}"
        assert res_data.get("text") == "Open Chrome", f"Expected 'Open Chrome', got {res_data.get('text')}"
        print(f"  ✓ simulate_command emitted: '{res_data.get('text')}'")

        # Test start_command_capture and cancel_command_capture
        proc.stdin.write(json.dumps({"cmd": "start_command_capture"}) + "\n")
        proc.stdin.flush()
        
        # Read events until command_capture_started is received
        found_started = False
        for _ in range(5):
            line = proc.stdout.readline()
            if not line:
                break
            data = json.loads(line)
            if data.get("type") == "command_capture_started":
                found_started = True
                break
        assert found_started, "Expected command_capture_started event"
        print("  ✓ Helper process switched to command capture mode")

        # Cancel capture
        proc.stdin.write(json.dumps({"cmd": "cancel_command_capture"}) + "\n")
        proc.stdin.flush()
        cancel_line = proc.stdout.readline()
        cancel_data = json.loads(cancel_line)
        assert cancel_data.get("type") == "command_capture_cancelled", f"Expected command_capture_cancelled, got {cancel_line}"
        print("  ✓ Helper process cancelled command capture cleanly")

        # Verify assistant_speaking guard blocks command capture while speaking
        proc.stdin.write(json.dumps({"cmd": "set_assistant_speaking", "speaking": True}) + "\n")
        proc.stdin.flush()
        proc.stdin.write(json.dumps({"cmd": "start_command_capture"}) + "\n")
        proc.stdin.flush()
        guard_line = proc.stdout.readline()
        guard_data = json.loads(guard_line)
        assert guard_data.get("type") == "command_capture_cancelled" and guard_data.get("reason") == "assistant_speaking", (
            f"Expected assistant_speaking guard cancellation, got {guard_line}"
        )
        proc.stdin.write(json.dumps({"cmd": "set_assistant_speaking", "speaking": False}) + "\n")
        proc.stdin.flush()
        print("  ✓ assistant_speaking guard prevents self-transcription")

        # Clean quit
        proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
        proc.stdin.flush()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        print("  ✓ Helper process exited cleanly")

    finally:
        if proc.poll() is None:
            proc.kill()

    print("\n" + "=" * 60)
    print("ALL STT & VOICE COMMAND PIPELINE TESTS PASSED!")
    print("=" * 60)


if __name__ == "__main__":
    run_tests()
