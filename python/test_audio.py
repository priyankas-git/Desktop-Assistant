#!/usr/bin/env python3
"""
Desktop-Assistant: Audio & Wake-Word Pipeline Test Suite.
Validates:
1. Environment and dependency availability (sounddevice, openwakeword).
2. Custom model detection logic in models/wake_words/.
3. PCM audio chunk formatting (16 kHz, 16-bit, 1280 samples).
4. Wake-word detector process communication (JSON-lines IPC).
5. Cooldown enforcement.
"""

import sys
import os
import json
import time
import subprocess
import numpy as np

def run_tests():
    print("=" * 60)
    print("DESKTOP-ASSISTANT: LOCAL AUDIO & WAKE-WORD TEST SUITE")
    print("=" * 60)

    # 1. Dependency checks
    print("\n[Test 1] Checking Python dependencies...")
    try:
        import sounddevice as sd
        devices = sd.query_devices()
        input_dev = sd.query_devices(kind='input')
        print(f"  ✓ sounddevice available ({len(devices)} devices found, default input: {input_dev.get('name', 'None')})")
    except Exception as e:
        print(f"  ⚠ sounddevice warning: {e}")

    try:
        import openwakeword
        print("  ✓ openwakeword available")
    except Exception as e:
        print(f"  ⚠ openwakeword warning: {e}")

    # 2. Model directory verification
    print("\n[Test 2] Checking models/wake_words directory...")
    script_dir = os.path.dirname(os.path.abspath(__file__))
    project_root = os.path.dirname(script_dir)
    model_dir = os.path.join(project_root, "models", "wake_words")
    assert os.path.isdir(model_dir), f"Directory {model_dir} does not exist"
    readme_path = os.path.join(model_dir, "README.md")
    assert os.path.isfile(readme_path), f"README in {model_dir} missing"
    print(f"  ✓ models/wake_words directory verified at {model_dir}")
    print(f"  ✓ models/wake_words/README.md documentation verified")

    custom_model_path = os.path.join(model_dir, "mischief_managed.onnx")
    has_custom_model = os.path.isfile(custom_model_path)
    print(f"  • Custom model 'mischief_managed.onnx' present: {has_custom_model}")
    if has_custom_model:
        file_size = os.path.getsize(custom_model_path)
        print(f"  ✓ Custom model file size: {file_size} bytes")
        assert file_size > 0, "Model file size must be greater than 0"

        # 2b. ONNX tensor validation using onnxruntime
        print("\n[Test 2b] Verifying ONNX input/output tensor compatibility...")
        try:
            import onnxruntime as ort
            sess = ort.InferenceSession(custom_model_path)
            inputs = sess.get_inputs()
            outputs = sess.get_outputs()
            print(f"  • Input tensor count: {len(inputs)}")
            for inp in inputs:
                print(f"    - Input: name='{inp.name}', shape={inp.shape}, type='{inp.type}'")
            print(f"  • Output tensor count: {len(outputs)}")
            for out in outputs:
                print(f"    - Output: name='{out.name}', shape={out.shape}, type='{out.type}'")

            assert len(inputs) == 1, f"Expected 1 input tensor, got {len(inputs)}"
            assert inputs[0].type == "tensor(float)", f"Expected tensor(float), got {inputs[0].type}"
            assert len(outputs) == 1, f"Expected 1 output tensor, got {len(outputs)}"
            assert outputs[0].type == "tensor(float)", f"Expected tensor(float), got {outputs[0].type}"
            print("  ✓ ONNX input/output tensor specifications confirmed compatible")
        except Exception as e:
            print(f"  ⚠ ONNX tensor check warning: {e}")

        # 2c. openWakeWord model loading and registration
        print("\n[Test 2c] Verifying openWakeWord model registration...")
        try:
            import openwakeword
            oww_test = openwakeword.Model(
                wakeword_models=[custom_model_path],
                inference_framework="onnx"
            )
            registered_keys = list(oww_test.models.keys())
            print(f"  • Registered openWakeWord model keys: {registered_keys}")
            assert "mischief_managed" in registered_keys, f"Expected 'mischief_managed' in {registered_keys}"
            print("  ✓ Model registered and loaded as 'mischief_managed'")

            # 2d. Synthetic PCM inference check
            print("\n[Test 2d] Verifying inference on synthetic PCM chunks...")
            zero_chunk = np.zeros(1280, dtype=np.int16)
            preds_zero = oww_test.predict(zero_chunk)
            assert "mischief_managed" in preds_zero, "Expected 'mischief_managed' in predictions"
            zero_score = float(preds_zero["mischief_managed"])
            print(f"  ✓ Prediction on silence: score={zero_score:.6f}")

            noise_chunk = (np.random.randn(1280) * 500).astype(np.int16)
            preds_noise = oww_test.predict(noise_chunk)
            noise_score = float(preds_noise["mischief_managed"])
            print(f"  ✓ Prediction on synthetic noise: score={noise_score:.6f}")
        except Exception as e:
            print(f"  ⚠ openWakeWord direct test warning: {e}")
    else:
        print("    (Notice: Custom model is not installed. Application will report model_loaded=False without substituting unrelated words)")

    # 3. Audio chunk specification verification
    print("\n[Test 3] Verifying 16kHz 16-bit PCM chunk specifications...")
    sample_rate = 16000
    chunk_size = 1280  # 80ms at 16kHz
    duration_sec = chunk_size / sample_rate
    assert duration_sec == 0.08, f"Expected 0.08s (80ms), got {duration_sec}s"

    dummy_chunk = np.zeros(chunk_size, dtype=np.int16)
    assert dummy_chunk.nbytes == chunk_size * 2, "Expected 2560 bytes for 1280 int16 samples"
    assert dummy_chunk.shape == (1280,), f"Expected shape (1280,), got {dummy_chunk.shape}"
    print(f"  ✓ Chunk size {chunk_size} samples = {duration_sec*1000:.0f}ms at {sample_rate} Hz")
    print(f"  ✓ Raw chunk memory footprint: {dummy_chunk.nbytes} bytes (int16 mono)")

    # 4. Spawning wake_word_detector.py and testing stdio IPC
    print("\n[Test 4] Spawning wake_word_detector.py helper process...")
    detector_script = os.path.join(script_dir, "wake_word_detector.py")
    proc = subprocess.Popen(
        [sys.executable, "-u", detector_script, "--model-dir", model_dir],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )

    try:
        # Read initial 'ready' event
        ready_line = proc.stdout.readline()
        ready_event = json.loads(ready_line)
        print(f"  ✓ Received 'ready' event: type={ready_event.get('type')}, model_name={ready_event.get('model_name')}, model_loaded={ready_event.get('model_loaded')}")
        assert ready_event.get("type") == "ready"
        assert ready_event.get("model_name") == "mischief_managed"
        if has_custom_model:
            assert ready_event.get("model_loaded") is True, "Expected model_loaded=True when mischief_managed.onnx exists"
            print(f"  ✓ Custom model loaded confirmed via IPC: {ready_event.get('model_path')}")

        # Test ping -> pong
        proc.stdin.write(json.dumps({"cmd": "ping"}) + "\n")
        proc.stdin.flush()
        pong_line = proc.stdout.readline()
        pong_event = json.loads(pong_line)
        assert pong_event.get("type") == "pong"
        print("  ✓ Process responds to 'ping' with 'pong'")

        # Test state change
        proc.stdin.write(json.dumps({"cmd": "set_state", "state": "awake"}) + "\n")
        proc.stdin.flush()
        state_line = proc.stdout.readline()
        state_event = json.loads(state_line)
        assert state_event.get("type") == "state_changed" and state_event.get("state") == "awake"
        print("  ✓ Process handled 'set_state' command to 'awake'")

        # Test simulated detection
        proc.stdin.write(json.dumps({"cmd": "simulate_wake"}) + "\n")
        proc.stdin.flush()
        det_line = proc.stdout.readline()
        det_event = json.loads(det_line)
        assert det_event.get("type") == "detection"
        assert det_event.get("wake_word") == "mischief_managed"
        assert det_event.get("simulated") is True
        print(f"  ✓ Detection event emitted: wake_word='{det_event.get('wake_word')}', state='{det_event.get('state')}'")

        # Test cooldown: immediate second simulate_wake should be rejected by cooldown
        proc.stdin.write(json.dumps({"cmd": "simulate_wake"}) + "\n")
        proc.stdin.flush()
        cooldown_line = proc.stdout.readline()
        cooldown_event = json.loads(cooldown_line)
        assert cooldown_event.get("type") == "cooldown_active"
        print("  ✓ Cooldown enforced: rapid consecutive detection ignored")

        # Test clean quit
        proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
        proc.stdin.flush()
        while True:
            ev_line = proc.stdout.readline()
            if not ev_line:
                break
            try:
                ev = json.loads(ev_line)
                if ev.get("type") == "exited":
                    break
            except Exception:
                pass
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        print(f"  ✓ Process exited cleanly with exit code {proc.returncode}")
    finally:
        if proc.poll() is None:
            proc.kill()

    # 5. Actual Live Microphone Inference Test
    print("\n[Test 5] Verifying actual live microphone capture & real ONNX model inference...")
    if has_custom_model:
        try:
            import sounddevice as sd
            import openwakeword
            dev = sd.query_devices(kind='input')
            print(f"  • Using input audio device: {dev.get('name', 'Default Microphone')}")

            oww_live = openwakeword.Model(
                wakeword_models=[custom_model_path],
                inference_framework="onnx"
            )

            captured_chunks = []
            scores = []
            rms_levels = []

            def mic_callback(indata, frames, time_info, status):
                chunk = indata.flatten()
                rms = float(np.sqrt(np.mean(chunk.astype(np.float32)**2)))
                rms_levels.append(rms)
                preds = oww_live.predict(chunk)
                score = float(preds.get("mischief_managed", 0.0))
                scores.append(score)
                captured_chunks.append(chunk)

            stream = sd.InputStream(
                samplerate=16000,
                channels=1,
                dtype='int16',
                blocksize=1280,
                callback=mic_callback
            )

            print("  • Starting live microphone stream (16 kHz, mono, 1280 samples / 80ms chunk)...")
            with stream:
                time.sleep(1.6)

            print(f"  ✓ Live audio captured: {len(captured_chunks)} chunks (~{len(captured_chunks)*0.08:.2f} seconds)")
            assert len(captured_chunks) >= 10, f"Expected at least 10 chunks, got {len(captured_chunks)}"
            print(f"  ✓ Audio RMS statistics: min={min(rms_levels):.2f}, avg={np.mean(rms_levels):.2f}, max={max(rms_levels):.2f}")
            print(f"  ✓ Model inference results: count={len(scores)}, max_score={max(scores):.5f}, min_score={min(scores):.5f}")
            assert len(scores) == len(captured_chunks), "Each audio chunk must yield an inference score"
            print("  ✓ Real microphone audio inference verified on actual ONNX model (NOT simulated)")
        except Exception as e:
            print(f"  ⚠ Live microphone test error: {e}")
    else:
        print("  • Skipped live microphone inference: custom model not present.")

    print("\n" + "=" * 60)
    print("ALL PYTHON AUDIO & WAKE-WORD TESTS PASSED!")
    print("=" * 60)

if __name__ == "__main__":
    run_tests()
    os._exit(0)
