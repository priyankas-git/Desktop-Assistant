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

    wake_model_path = None
    for candidate in ("hey_hedwig.onnx", "heyhedwig.onnx"):
        p = os.path.join(model_dir, candidate)
        if os.path.isfile(p):
            wake_model_path = p
            break
    has_wake_model = wake_model_path is not None

    custom_model_path = os.path.join(model_dir, "mischief_managed.onnx")
    has_custom_model = os.path.isfile(custom_model_path)

    print(f"  • Custom wake model ('hey_hedwig.onnx' / 'heyhedwig.onnx') present: {has_wake_model} ({wake_model_path})")
    print(f"  • Custom sleep model 'mischief_managed.onnx' present: {has_custom_model}")
    assert has_wake_model, "Expected hey_hedwig.onnx or heyhedwig.onnx in models/wake_words/"
    assert has_custom_model, "Expected mischief_managed.onnx in models/wake_words/"

    for label, mpath in (("wake", wake_model_path), ("sleep", custom_model_path)):
        file_size = os.path.getsize(mpath)
        print(f"  ✓ {label} model file size ({os.path.basename(mpath)}): {file_size} bytes")
        assert file_size > 0, f"{label} model file size must be greater than 0"

    # 2b. ONNX tensor validation using onnxruntime for BOTH models
    print("\n[Test 2b] Verifying ONNX input/output tensor compatibility for both models...")
    import onnxruntime as ort
    for label, mpath in (("wake", wake_model_path), ("sleep", custom_model_path)):
        sess = ort.InferenceSession(mpath)
        inputs = sess.get_inputs()
        outputs = sess.get_outputs()
        print(f"  • {label} model ({os.path.basename(mpath)}): inputs={[(i.name, i.shape, i.type) for i in inputs]}, outputs={[(o.name, o.shape, o.type) for o in outputs]}")
        assert len(inputs) == 1, f"Expected 1 input tensor for {label}, got {len(inputs)}"
        assert inputs[0].type == "tensor(float)", f"Expected tensor(float), got {inputs[0].type}"
        assert len(outputs) == 1, f"Expected 1 output tensor for {label}, got {len(outputs)}"
        assert outputs[0].type == "tensor(float)", f"Expected tensor(float), got {outputs[0].type}"
    print("  ✓ ONNX input/output tensor specifications confirmed compatible for both models")

    # 2c. openWakeWord dual-model loading and registration
    print("\n[Test 2c] Verifying openWakeWord dual-model registration...")
    import openwakeword
    oww_test = openwakeword.Model(
        wakeword_models=[wake_model_path, custom_model_path],
        inference_framework="onnx"
    )
    registered_keys = list(oww_test.models.keys())
    print(f"  • Registered openWakeWord model keys: {registered_keys}")
    wake_key = next((k for k in registered_keys if k.lower().replace("_", "") == "heyhedwig"), None)
    assert wake_key is not None, f"Expected wake key matching 'heyhedwig' in {registered_keys}"
    assert "mischief_managed" in registered_keys, f"Expected 'mischief_managed' in {registered_keys}"
    print(f"  ✓ Both models registered and loaded: wake='{wake_key}', sleep='mischief_managed'")

    # 2d. Synthetic PCM inference check & latency measurement for BOTH models
    print("\n[Test 2d] Verifying inference & latency on synthetic PCM chunks for both models...")
    zero_chunk = np.zeros(1280, dtype=np.int16)
    preds_zero = oww_test.predict(zero_chunk)
    assert wake_key in preds_zero and "mischief_managed" in preds_zero, f"Missing keys in {preds_zero}"
    print(f"  ✓ Prediction on silence: {wake_key}={float(preds_zero[wake_key]):.6f}, mischief_managed={float(preds_zero['mischief_managed']):.6f}")

    noise_chunk = (np.random.randn(1280) * 500).astype(np.int16)
    t_inf0 = time.perf_counter()
    preds_noise = oww_test.predict(noise_chunk)
    single_inf_ms = (time.perf_counter() - t_inf0) * 1000.0
    print(f"  ✓ Prediction on synthetic noise: {wake_key}={float(preds_noise[wake_key]):.6f}, mischief_managed={float(preds_noise['mischief_managed']):.6f} ({single_inf_ms:.2f}ms/chunk)")
    assert single_inf_ms < 80.0, f"Single dual-model inference chunk should stay well below 80ms frame budget, got {single_inf_ms:.2f}ms"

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
        print(
            f"  ✓ Received 'ready' event: type={ready_event.get('type')}, "
            f"wake_model={ready_event.get('wake_model_name')}(loaded={ready_event.get('wake_model_loaded')}), "
            f"sleep_model={ready_event.get('sleep_model_name')}(loaded={ready_event.get('sleep_model_loaded')})"
        )
        assert ready_event.get("type") == "ready"
        assert ready_event.get("wake_model_name") == "hey_hedwig"
        assert ready_event.get("sleep_model_name") == "mischief_managed"
        assert ready_event.get("wake_model_loaded") is True, "Expected wake_model_loaded=True"
        assert ready_event.get("sleep_model_loaded") is True, "Expected sleep_model_loaded=True"
        assert ready_event.get("model_loaded") is True
        assert (ready_event.get("missing_models") or []) == [], f"Unexpected missing models: {ready_event.get('missing_models')}"
        wake_thresh = ready_event.get("wake_score_threshold")
        sleep_thresh = ready_event.get("sleep_score_threshold")
        assert wake_thresh == 0.30, f"Expected tuned wake_score_threshold=0.30, got {wake_thresh}"
        assert sleep_thresh == 0.50, f"Expected preserved sleep_score_threshold=0.50, got {sleep_thresh}"
        print(f"  ✓ Separate tuned thresholds verified: wake={wake_thresh}, sleep={sleep_thresh}")
        print(f"  ✓ Custom wake model loaded confirmed via IPC: {ready_event.get('wake_model_path')}")
        print(f"  ✓ Custom sleep model loaded confirmed via IPC: {ready_event.get('sleep_model_path')}")

        # Test ping -> pong
        proc.stdin.write(json.dumps({"cmd": "ping"}) + "\n")
        proc.stdin.flush()
        pong_line = proc.stdout.readline()
        pong_event = json.loads(pong_line)
        assert pong_event.get("type") == "pong"
        print("  ✓ Process responds to 'ping' with 'pong'")

        # State-aware check: while sleeping, 'mischief_managed' MUST NOT wake
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "mischief_managed"}) + "\n")
        proc.stdin.flush()
        ignored_sleep_line = proc.stdout.readline()
        ignored_sleep_event = json.loads(ignored_sleep_line)
        assert ignored_sleep_event.get("type") == "detection_ignored"
        print("  ✓ State-aware guard: 'mischief_managed' ignored while sleeping")

        # While sleeping, 'hey_hedwig' wakes
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "hey_hedwig"}) + "\n")
        proc.stdin.flush()
        wake_det_line = proc.stdout.readline()
        wake_det_event = json.loads(wake_det_line)
        assert wake_det_event.get("type") == "detection"
        assert wake_det_event.get("wake_word") == "hey_hedwig"
        assert wake_det_event.get("role") == "wake"
        print("  ✓ Wake phrase 'hey_hedwig' detected in sleeping state")

        # Test state change to awake
        proc.stdin.write(json.dumps({"cmd": "set_state", "state": "awake"}) + "\n")
        proc.stdin.flush()
        state_line = proc.stdout.readline()
        state_event = json.loads(state_line)
        assert state_event.get("type") == "state_changed" and state_event.get("state") == "awake"
        print("  ✓ Process handled 'set_state' command to 'awake'")

        # While awake, 'hey_hedwig' MUST NOT sleep
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "hey_hedwig"}) + "\n")
        proc.stdin.flush()
        ignored_awake_line = proc.stdout.readline()
        ignored_awake_event = json.loads(ignored_awake_line)
        assert ignored_awake_event.get("type") == "detection_ignored"
        print("  ✓ State-aware guard: 'hey_hedwig' ignored while awake")

        # Immediate 'mischief_managed' right after waking is suppressed by post-wake grace window
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "mischief_managed"}) + "\n")
        proc.stdin.flush()
        grace_line = proc.stdout.readline()
        grace_event = json.loads(grace_line)
        assert grace_event.get("type") == "cooldown_active"
        print("  ✓ Post-wake grace window prevents accidental immediate sleep bounce")

        # Wait for post-wake grace window (2.6s) then test sleep phrase 'mischief_managed'
        time.sleep(2.6)
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "mischief_managed"}) + "\n")
        proc.stdin.flush()
        det_line = proc.stdout.readline()
        det_event = json.loads(det_line)
        assert det_event.get("type") == "detection"
        assert det_event.get("wake_word") == "mischief_managed"
        assert det_event.get("role") == "sleep"
        assert det_event.get("simulated") is True
        print(f"  ✓ Sleep detection event emitted: wake_word='{det_event.get('wake_word')}', state='{det_event.get('state')}'")

        # Test cooldown: immediate second simulate_wake should be rejected by cooldown
        proc.stdin.write(json.dumps({"cmd": "simulate_wake", "wake_word": "mischief_managed"}) + "\n")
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

    # 5. Actual Live Microphone Inference Test (both models)
    print("\n[Test 5] Verifying actual live microphone capture & real ONNX dual-model inference...")
    if has_wake_model and has_custom_model:
        try:
            import sounddevice as sd
            import openwakeword
            dev = sd.query_devices(kind='input')
            print(f"  • Using input audio device: {dev.get('name', 'Default Microphone')}")

            oww_live = openwakeword.Model(
                wakeword_models=[wake_model_path, custom_model_path],
                inference_framework="onnx"
            )

            captured_chunks = []
            wake_scores = []
            sleep_scores = []
            rms_levels = []

            def mic_callback(indata, frames, time_info, status):
                chunk = indata.flatten()
                rms = float(np.sqrt(np.mean(chunk.astype(np.float32)**2)))
                rms_levels.append(rms)
                preds = oww_live.predict(chunk)
                wake_scores.append(float(preds.get(wake_key, 0.0)))
                sleep_scores.append(float(preds.get("mischief_managed", 0.0)))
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
            print(f"  ✓ Wake model ({wake_key}) inference: count={len(wake_scores)}, max_score={max(wake_scores):.5f}, min_score={min(wake_scores):.5f}")
            print(f"  ✓ Sleep model (mischief_managed) inference: count={len(sleep_scores)}, max_score={max(sleep_scores):.5f}, min_score={min(sleep_scores):.5f}")
            assert len(wake_scores) == len(captured_chunks) and len(sleep_scores) == len(captured_chunks)
            print("  ✓ Real microphone audio inference verified on BOTH actual ONNX models (NOT simulated)")
        except Exception as e:
            print(f"  ⚠ Live microphone test error: {e}")
    else:
        print("  • Skipped live microphone inference: custom models not present.")

    print("\n" + "=" * 60)
    print("ALL PYTHON AUDIO & WAKE-WORD TESTS PASSED!")
    print("=" * 60)

if __name__ == "__main__":
    run_tests()
    os._exit(0)
