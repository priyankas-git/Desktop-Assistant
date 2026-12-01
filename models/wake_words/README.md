# Wake-Word Models Directory

This directory stores local wake-word and sleep-word detection models for the desktop companion.

## Target Phrases & Models

The assistant uses two separate custom models for state-aware transitions:

1. **Wake Phrase: `"Hey Hedwig"`** (only active while sleeping)
   - Expected file: `hey_hedwig.onnx` (or `hey_hedwig.tflite`)
   - Target location: `models/wake_words/hey_hedwig.onnx`
2. **Sleep Phrase: `"Mischief managed"`** (only active while awake)
   - Expected file: `mischief_managed.onnx` (or `mischief_managed.tflite`)
   - Target location: `models/wake_words/mischief_managed.onnx`

---

## Model Specifications

- **Engine:** [openWakeWord](https://github.com/dscripka/openWakeWord)
- **Input Tensor:**
  - Name: `onnx::Flatten_0` (or `input`)
  - Shape: `[1, 16, 96]` (float32)
  - Description: 16 time frames of 96-dimensional audio feature embeddings computed by openWakeWord's shared audio backbone from 16 kHz 16-bit mono audio.
- **Output Tensor:**
  - Shape: `[1, 1]` (float32)
  - Description: Confidence probability in the range `[0.0, 1.0]`. Threshold: `0.5`.

---

## How to Train / Generate Custom Models (`"Hey Hedwig"` and `"Mischief managed"`)

Both phrases are custom phrases and must be generated using openWakeWord's synthetic text-to-speech training pipeline:

1. **Open the Official openWakeWord Google Colab Training Notebook:**
   - [openWakeWord Automated Model Training Notebook](https://colab.research.google.com/github/dscripka/openWakeWord/blob/main/notebooks/automatic_model_training.ipynb)
2. **Configure Wake-Word Parameters:**
   - For the wake phrase `"Hey Hedwig"`:
     - Set `target_phrase = "Hey Hedwig"`
     - Set `model_name = "hey_hedwig"`
   - For the sleep phrase `"Mischief managed"`:
     - Set `target_phrase = "Mischief managed"`
     - Set `model_name = "mischief_managed"`
3. **Execute Dataset Generation & Training:**
   - The notebook uses Piper TTS to generate thousands of synthetic clips with various speaker accents, pitches, and speeds.
   - Clips are augmented with background noise, room impulse responses (RIR), and hard-negative speech samples.
   - A lightweight binary classification head is trained on top of the shared 96-dimensional embedding features.
4. **Export ONNX Model:**
   - Download the generated `hey_hedwig.onnx` (and `mischief_managed.onnx`) file from the Colab session.
5. **Install into Application:**
   - Place the `.onnx` files into this directory:
     ```text
     Desktop-Assistant/models/wake_words/hey_hedwig.onnx
     Desktop-Assistant/models/wake_words/mischief_managed.onnx
     ```
   - When Desktop-Assistant is launched and Voice Activation is toggled ON, it will automatically detect and load both models.

---

## Status When a Model Is Missing

If `hey_hedwig.onnx` or `mischief_managed.onnx` is not placed in this directory:
- The application reports the exact missing model status (`wakeModelLoaded: false` / `sleepModelLoaded: false`) with a clear diagnostic message.
- The application will **never** silently substitute `"Mischief managed"` as the wake phrase or load an unrelated model.
- Automated verification tests continue functioning to validate dual-model loading, state-aware transitions, cooldowns, and audio pipeline mechanics.
