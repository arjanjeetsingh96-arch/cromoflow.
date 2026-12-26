/* ==========================================================
   ChronoFlow — Web Audio API Synthesized Sound Engine
   + Custom Song / Ringtone Studio (IndexedDB + WAV Exporter)
   Works 100% offline on every device.
   ========================================================== */

const RINGTONE_DB = 'chronoflow_ringtones_v1';
const RINGTONE_STORE = 'ringtones';

class RingtoneStore {
  constructor() {
    this._dbPromise = null;
  }

  _open() {
    if (this._dbPromise) return this._dbPromise;
    this._dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(RINGTONE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RINGTONE_STORE)) {
          db.createObjectStore(RINGTONE_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._dbPromise;
  }

  async getAll() {
    try {
      const db = await this._open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(RINGTONE_STORE, 'readonly');
        const req = tx.objectStore(RINGTONE_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    }
  }

  async get(id) {
    try {
      const db = await this._open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(RINGTONE_STORE, 'readonly');
        const req = tx.objectStore(RINGTONE_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  }

  async save(item) {
    const db = await this._open();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(RINGTONE_STORE, 'readwrite');
      tx.objectStore(RINGTONE_STORE).put(item);
      tx.oncomplete = () => resolve(item);
      tx.onerror = () => reject(tx.error);
    });
  }

  async remove(id) {
    const db = await this._open();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(RINGTONE_STORE, 'readwrite');
      tx.objectStore(RINGTONE_STORE).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
}

/* Pure-JS AudioBuffer -> 16-bit PCM WAV Blob converter with optional trim & fades */
function audioBufferToWavBlob(buffer, startSec = 0, endSec = null, fadeIn = false, fadeOut = false) {
  const sr = buffer.sampleRate;
  const totalSec = buffer.duration;
  const sSec = Math.max(0, Math.min(startSec, totalSec));
  const eSec = Math.max(sSec + 0.1, Math.min(endSec == null ? totalSec : endSec, totalSec));
  const startSample = Math.floor(sSec * sr);
  const endSample = Math.min(buffer.length, Math.floor(eSec * sr));
  const frameCount = Math.max(1, endSample - startSample);
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const fadeInSamples = fadeIn ? Math.min(Math.floor(1.5 * sr), Math.floor(frameCount * 0.35)) : 0;
  const fadeOutSamples = fadeOut ? Math.min(Math.floor(2.0 * sr), Math.floor(frameCount * 0.35)) : 0;

  const chData = [];
  for (let c = 0; c < numChannels; c++) chData.push(buffer.getChannelData(c));

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    let env = 1;
    if (fadeInSamples > 0 && i < fadeInSamples) {
      env *= i / fadeInSamples;
    }
    if (fadeOutSamples > 0 && i > frameCount - fadeOutSamples) {
      env *= (frameCount - i) / fadeOutSamples;
    }
    for (let c = 0; c < numChannels; c++) {
      let sample = chData[c][startSample + i] * env;
      sample = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.loopTimer = null;
    this.isLooping = false;
    this.activeAudioEl = null;
    this.activeAudioUrl = null;
    this.activePreviewSource = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  async decodeAudioFile(file) {
    const ctx = this.ensureContext();
    if (!ctx) throw new Error('Web Audio API unavailable');
    const arr = await file.arrayBuffer();
    return await ctx.decodeAudioData(arr);
  }

  stopCustomAudio() {
    if (this.activeAudioEl) {
      try { this.activeAudioEl.pause(); this.activeAudioEl.src = ''; } catch { /* noop */ }
      this.activeAudioEl = null;
    }
    if (this.activeAudioUrl) {
      try { URL.revokeObjectURL(this.activeAudioUrl); } catch { /* noop */ }
      this.activeAudioUrl = null;
    }
    if (this.activePreviewSource) {
      try { this.activePreviewSource.stop(); } catch { /* noop */ }
      this.activePreviewSource = null;
    }
  }

  playBufferSlice(buffer, startSec, endSec, fadeIn, fadeOut, volume = 0.75, onEnded = null) {
    this.stopCustomAudio();
    const ctx = this.ensureContext();
    if (!ctx || volume <= 0) return;

    const now = ctx.currentTime;
    const dur = Math.max(0.1, endSec - startSec);
    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const gain = ctx.createGain();
    const vol = Math.min(Math.max(volume, 0), 1);
    const fIn = fadeIn ? Math.min(1.5, dur * 0.35) : 0;
    const fOut = fadeOut ? Math.min(2.0, dur * 0.35) : 0;

    if (fIn > 0) {
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(vol, now + fIn);
    } else {
      gain.gain.setValueAtTime(vol, now);
    }
    if (fOut > 0) {
      gain.gain.setValueAtTime(vol, Math.max(now + fIn, now + dur - fOut));
      gain.gain.linearRampToValueAtTime(0.0001, now + dur);
    }

    src.connect(gain);
    gain.connect(ctx.destination);
    src.onended = () => {
      if (this.activePreviewSource === src) this.activePreviewSource = null;
      if (onEnded) onEnded();
    };
    this.activePreviewSource = src;
    src.start(now, startSec, dur);
  }

  async playTone(tone = 'chime', volume = 0.75) {
    this.stopCustomAudio();
    if (String(tone).startsWith('custom:')) {
      const id = tone.slice(7);
      const record = await window.ringtoneStore.get(id);
      if (record && record.blob) {
        const url = URL.createObjectURL(record.blob);
        const audio = new Audio(url);
        audio.volume = Math.min(Math.max(volume, 0), 1);
        this.activeAudioUrl = url;
        this.activeAudioEl = audio;
        audio.onended = () => {
          if (this.activeAudioEl === audio) this.stopCustomAudio();
        };
        audio.play().catch(() => {});
        return;
      }
      tone = 'chime';
    }

    const ctx = this.ensureContext();
    if (!ctx || volume <= 0) return;

    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(Math.min(Math.max(volume, 0), 1) * 0.45, now);
    masterGain.connect(ctx.destination);

    switch (tone) {
      case 'chime':
        this._playNote(ctx, masterGain, 523.25, now, 0.45, 'sine', 0.9);
        this._playNote(ctx, masterGain, 659.25, now + 0.16, 0.5, 'sine', 0.85);
        this._playNote(ctx, masterGain, 783.99, now + 0.32, 0.75, 'sine', 0.9);
        this._playNote(ctx, masterGain, 1046.5, now + 0.48, 0.95, 'triangle', 0.45);
        break;

      case 'sunrise':
        [392.0, 493.88, 587.33, 783.99, 987.77].forEach((freq, i) => {
          this._playNote(ctx, masterGain, freq, now + i * 0.14, 0.9, 'sine', 0.55);
        });
        break;

      case 'beep':
        [0, 0.16, 0.5, 0.66].forEach((offset) => {
          this._playNote(ctx, masterGain, 880, now + offset, 0.11, 'square', 0.38);
        });
        break;

      case 'zen':
        this._playNote(ctx, masterGain, 261.63, now, 1.8, 'sine', 0.95);
        this._playNote(ctx, masterGain, 523.25, now, 1.35, 'sine', 0.45);
        this._playNote(ctx, masterGain, 783.99, now, 0.9, 'sine', 0.2);
        break;

      case 'radar':
        for (let i = 0; i < 4; i++) {
          this._playNote(ctx, masterGain, i % 2 === 0 ? 960 : 1240, now + i * 0.2, 0.16, 'sawtooth', 0.35);
        }
        break;

      default:
        this._playNote(ctx, masterGain, 659.25, now, 0.5, 'sine', 0.8);
        break;
    }
  }

  _playNote(ctx, destination, freq, startTime, duration, type = 'sine', peak = 0.8) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peak, startTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(destination);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.04);
  }

  async startAlarmLoop(tone = 'chime', volume = 0.75) {
    this.stopAlarmLoop();
    this.isLooping = true;

    if (String(tone).startsWith('custom:')) {
      const id = tone.slice(7);
      const record = await window.ringtoneStore.get(id);
      if (record && record.blob && this.isLooping) {
        const url = URL.createObjectURL(record.blob);
        const audio = new Audio(url);
        audio.loop = true;
        audio.volume = Math.min(Math.max(volume, 0), 1);
        this.activeAudioUrl = url;
        this.activeAudioEl = audio;
        audio.play().catch(() => {});
        return;
      }
      tone = 'chime';
    }

    const intervalMs = tone === 'zen' ? 2100 : tone === 'radar' ? 1200 : tone === 'beep' ? 1300 : 1750;
    this.playTone(tone, volume);
    this.loopTimer = setInterval(() => {
      if (!this.isLooping) return;
      this.playTone(tone, volume);
    }, intervalMs);
  }

  stopAlarmLoop() {
    this.isLooping = false;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    this.stopCustomAudio();
  }

  playFocusComplete(tone = 'zen', volume = 0.75) {
    this.playTone(tone, volume);
  }

  playDistractionAlert(volume = 0.65) {
    const ctx = this.ensureContext();
    if (!ctx || volume <= 0) return;
    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(Math.min(Math.max(volume, 0), 1) * 0.3, now);
    masterGain.connect(ctx.destination);
    this._playNote(ctx, masterGain, 440, now, 0.18, 'triangle', 0.8);
    this._playNote(ctx, masterGain, 330, now + 0.2, 0.28, 'triangle', 0.8);
  }
}

window.ringtoneStore = new RingtoneStore();
window.audioBufferToWavBlob = audioBufferToWavBlob;
window.soundEngine = new SoundEngine();
