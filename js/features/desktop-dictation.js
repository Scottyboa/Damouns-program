import { DESKTOP_DICTATION_DEFAULTS, sanitizeDesktopDictationConfig } from '../core/desktop-dictation-settings.js?v=dictation-capture-recovery';
import { createScopedStorage } from '../core/workspace-context.js';

export function createDesktopDictation(view, { isWorkspaceRecording, onStateChange = () => {}, onSettingsChange = () => {} }) {

  const RATE = 16000;
  const PRE_ROLL = RATE * 1.5;
  const SILENCE_LIMIT = RATE * 5;
  const MIN_SPEECH = Math.ceil(RATE * .096);
  const MAX_QUEUE = RATE * 12;
  const FRAME_STALL_MS = 4000;
  const RESUME_TIMEOUT_MS = 2500;
  const REBUILD_TIMEOUT_MS = 10000;
  const ENDPOINTS = {
    eu: 'wss://stt-rt.eu.soniox.com/transcribe-websocket',
    global: 'wss://stt-rt.soniox.com/transcribe-websocket',
  };
  const el = id => view.querySelector('#' + id);
  const copyWorkspaceId = 'desktop-dictation';
  let visible = false;
  let extensionAvailable = false;
  let extensionNoticeTimer;
  let extensionCheckTimer;
  let extensionFailed = false;
  let autoCopyWanted = true;
  let autoCopyQueue = Promise.resolve();
  const pendingCopies = new Map();

  let mic = null;
  let detector = null;
  let generation = 0;
  let captureEpoch = 0;
  let captureWatchdog;
  let lastAudioFrameAt = 0;
  let recovery = null;
  let starting = false;
  let armed = false;
  let listeningStartedAt = 0;
  let copiedFeedback = '';
  let copiedAt = 0;
  let call = null;
  let status = { text: 'Microphone off.', tone: '' };
  let lastText = '';
  let lastCopy = '';
  let copySequence = 0;
  let config = null;
  let preRoll = [];
  let preRollSamples = 0;
  let voicedSamples = 0;
  let pauseSamples = 0;
  let deferred = null;
  let draft = '';
  let pending = '';
  let begun = false;

  function words(value) {
    return value.normalize('NFC').match(/[\p{L}\p{N}]+/gu) || [];
  }

  function command(value) {
    const list = words(value);
    if (!list.length) throw new Error('Enter a start phrase and a stop phrase.');
    // Require a real word boundary on both sides. A trailing partial token
    // cannot trigger a command until the next token or utterance boundary.
    return new RegExp('(?<![\\p{L}\\p{N}])' + list.join('[\\s\\p{P}]+') +
      '(?=[^\\p{L}\\p{N}])', 'iu');
  }

  function getSonioxSettings() {
    const workspaceId = window.__workspacePresets?.activeId;
    const storage = workspaceId ? createScopedStorage(sessionStorage, workspaceId) : sessionStorage;
    const region = storage.getItem('soniox_region') === 'us' ? 'global' : 'eu';
    return { region, key: sessionStorage.getItem('soniox_api_key')?.trim() || '' };
  }

  function refreshConnectionStatus() {
    const { key, region } = getSonioxSettings();
    const provider = region === 'eu' ? 'Soniox Realtime · EU' : 'Soniox Realtime · US';
    el('provider-status').textContent = key
      ? provider + ' · Using this tab’s API key'
      : provider + ' · Add a Soniox key in the app’s key setup.';
  }

  function updateExtensionStatus() {
    const status = el('extension-status');
    status.replaceChildren();
    if (extensionAvailable) {
      status.textContent = 'Auto-Copy extension connected. Clipboard and desktop notifications work in the background.';
      return;
    }
    status.append('For background clipboard and desktop notifications, load the ');
    const link = document.createElement('a');
    link.href = './div/autocopy1.zip';
    link.download = 'autocopy1.zip';
    link.textContent = 'Auto-Copy extension';
    status.append(link, '. You can also use Copy here.');
  }

  function setExtensionAvailable(available) {
    if (extensionAvailable === available) return;
    extensionAvailable = available;
    updateExtensionStatus();
    render();
  }

  function checkExtension() {
    clearTimeout(extensionNoticeTimer);
    extensionNoticeTimer = setTimeout(() => {
      setExtensionAvailable(false);
      updateExtensionStatus();
    }, 2500);
    window.postMessage({ type: 'AUTO_COPY_EXTENSION_PING', checkDesktopCopy: true }, location.origin);
  }

  function isAutoCopyOn() {
    return extensionAvailable && autoCopyWanted;
  }

  function requestExtensionCopy(text, requestId) {
    const sourceEvent = 'desktop-dictation:' + requestId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingCopies.delete(sourceEvent);
        reject(new Error('The Auto-Copy extension did not respond.'));
      }, 5000);
      pendingCopies.set(sourceEvent, result => {
        clearTimeout(timeout);
        pendingCopies.delete(sourceEvent);
        if (result.ok) resolve();
        else reject(new Error('The Auto-Copy extension could not write to the clipboard.'));
      });
      window.postMessage({ type: 'AUTO_COPY_APP_EVENT', copyKind: 'transcript', text, sourceEvent, workspaceId: copyWorkspaceId }, location.origin);
    });
  }

  function receiveExtensionMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.source !== 'note-autocopy-extension') return;
    if (data.type === 'AUTO_COPY_EXTENSION_PRESENT' && visible && Array.isArray(data.capabilities) && data.capabilities.includes('copy')) {
      // Older extensions announce presence without probing their background worker.
      const healthCapable = data.capabilities.includes('copy-health');
      if (healthCapable && typeof data.copyHealthy !== 'boolean') return;
      if (!healthCapable && extensionFailed) return;
      clearTimeout(extensionNoticeTimer);
      if (data.copyHealthy === true) extensionFailed = false;
      setExtensionAvailable(data.copyHealthy !== false);
      updateExtensionStatus();
    } else if (data.type === 'AUTO_COPY_EXTENSION_COPY_RESULT' && data.workspaceId === copyWorkspaceId) {
      // Keep desktop clipboard results out of the clinical workspace's status.
      event.stopImmediatePropagation();
      pendingCopies.get(data.sourceEvent)?.(data);
    }
  }

  function getSettings() {
    return sanitizeDesktopDictationConfig({
      startPhrase: el('start-phrase').value,
      stopPhrase: el('stop-phrase').value,
      languageHints: el('language').value,
      startChime: el('start-chime').checked,
    });
  }

  function applySettings(settings) {
    const { startPhrase, stopPhrase, languageHints, startChime } = sanitizeDesktopDictationConfig(settings);
    el('start-phrase').value = startPhrase;
    el('stop-phrase').value = stopPhrase;
    el('language').value = languageHints;
    el('start-chime').checked = startChime;
    renderCommands();
  }

  function readConfig() {
    const { startPhrase: start, stopPhrase: copy, languageHints } = getSettings();
    const startRe = command(start);
    const copyRe = command(copy);
    const a = words(start).join(' ').toLowerCase();
    const b = words(copy).join(' ').toLowerCase();
    if ((' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ')) {
      throw new Error('Choose two distinct phrases with no overlap.');
    }
    return { start, copy, startRe, copyRe,
      languages: languageHints.split(',').filter(Boolean) };
  }

  function show(text, tone = '') {
    status = { text, tone };
    render();
  }

  function waitingStatus() {
    return begun ? 'Draft open. Speak to continue or say “' + config.copy + '”. Soniox disconnected.'
      : 'Listening for speech. Soniox disconnected.';
  }

  function setValue(node, value) {
    if (node.value === value) return;
    node.value = value;
    if (node !== node.getRootNode().activeElement) node.scrollTop = node.scrollHeight;
  }

  function isSonioxConnected() {
    return Boolean(call?.configured && call.socket.readyState === WebSocket.OPEN);
  }

  function getState() {
    return {
      canStart: !starting && !armed,
      canStop: starting || armed,
      hasTranscript: Boolean(lastText),
      statusText: recovery ? 'Restoring microphone…' : status.text,
      desktopDraftOpen: begun,
      desktopSonioxConnected: isSonioxConnected(),
      miniPanelStatusPhase: armed && !recovery ? 'recording' : status.tone === 'error' ? 'error' : 'idle',
      recordingStartedAt: listeningStartedAt,
      recordingSequence: generation,
      miniPanelCopiedState: copiedFeedback,
      miniPanelCopiedAt: copiedAt,
      autoCopyExtensionAvailable: extensionAvailable,
      autoCopyMode: isAutoCopyOn() ? 'transcript' : 'off',
    };
  }

  function render() {
    const mainStatus = el('status');
    mainStatus.textContent = recovery ? 'Restoring microphone…' : status.text;
    mainStatus.dataset.tone = recovery ? 'warn' : status.tone;
    const soniox = el('soniox-realtime');
    const connected = isSonioxConnected();
    if (soniox.dataset.active !== String(connected)) {
      soniox.dataset.active = String(connected);
      soniox.textContent = connected ? 'Soniox Realtime On' : 'Soniox Realtime Off';
    }
    el('arm').disabled = starting || armed;
    el('stop').disabled = !starting && !armed;
    el('sample').disabled = starting || armed;
    el('copy').disabled = !lastText;
    for (const id of ['language', 'start-phrase', 'stop-phrase']) {
      el(id).disabled = starting || armed;
    }
    setValue(el('draft'), displayDraft());
    setValue(el('last'), lastText);
    if (visible) onStateChange();
  }

  function renderCommands() {
    const { startPhrase: start, stopPhrase: copy } = getSettings();
    el('commands').textContent = 'Say “' + start + '”, speak your text, then say “' + copy + '”.';
  }

  function displayDraft() {
    return begun ? tidy(draft + pending) : '';
  }

  function tidy(text) {
    return text.replace(/^\s*[,;:.!?—–-]+\s*/, '').replace(/[,;:]\s*$/, '').trim();
  }

  function resetParser() {
    begun = false;
    pending = '';
    draft = '';
  }

  function playStartChime() {
    const context = detector?.audioContext;
    if (!el('start-chime').checked || context?.state !== 'running') return;
    try {
      const tone = context.createOscillator();
      const gain = context.createGain();
      const now = context.currentTime;
      tone.frequency.value = 620;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.04, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      tone.connect(gain).connect(context.destination);
      tone.addEventListener('ended', () => { tone.disconnect(); gain.disconnect(); }, { once: true });
      tone.start(now);
      tone.stop(now + 0.12);
    } catch { /* A chime is optional. Dictation can continue without it. */ }
  }

  function consumeConfirmed(text, boundary = false) {
    if (!config) return;
    pending += text;
    if (boundary && pending && !/\s$/u.test(pending)) pending += ' ';
    while (pending) {
      if (begun && !draft) {
        const repeated = config.startRe.exec(pending);
        if (repeated && !words(pending.slice(0, repeated.index)).length) {
          pending = pending.slice(repeated.index + repeated[0].length);
          continue;
        }
      }
      const match = (begun ? config.copyRe : config.startRe).exec(pending);
      if (match) {
        const before = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        if (begun) {
          const completed = tidy(draft + before);
          begun = false;
          draft = '';
          if (completed) {
            lastText = completed;
            copiedFeedback = '';
            lastCopy = isAutoCopyOn() ? 'Trying to copy…' : 'Dictation ready. Click Copy to write it to the clipboard.';
            show(lastCopy, 'active');
            if (isAutoCopyOn()) void copyLatest(false);
          } else show('Nothing to copy. Say your start phrase to try again.');
        } else {
          begun = true;
          draft = '';
          playStartChime();
          show('Collecting your dictation.', 'active');
        }
        continue;
      }
      // Keep an undecided tail so keywords may span Soniox responses.
      if (pending.length > 360) {
        let cut = pending.lastIndexOf(' ', pending.length - 240);
        if (cut < 0) cut = pending.length - 240;
        if (begun) draft += pending.slice(0, cut);
        pending = pending.slice(cut);
      }
      break;
    }
    render();
  }

  async function copyLatest(manual) {
    if (!lastText) return;
    const request = ++copySequence;
    const text = lastText;
    try {
      if (manual) {
        await navigator.clipboard.writeText(text);
      } else {
        const copyTask = autoCopyQueue.then(async () => {
          if (!visible || request !== copySequence || !isAutoCopyOn()) return false;
          await requestExtensionCopy(text, request);
          return true;
        });
        autoCopyQueue = copyTask.catch(() => {});
        if (!await copyTask) return;
      }
    } catch {
      if (!manual && visible) {
        extensionFailed = true;
        setExtensionAvailable(false);
      }
      // A focused user click may still allow the legacy clipboard command.
      let copied = false;
      if (manual && el('last').ownerDocument.hasFocus()) {
        const output = el('last');
        output.focus();
        output.select();
        try { copied = output.ownerDocument.execCommand('copy'); } catch {}
      }
      if (!copied) {
        if (request !== copySequence) return;
        copiedFeedback = 'copyFailed';
        copiedAt = Date.now();
        lastCopy = manual ? 'Copy blocked. Select the last dictation and press Ctrl+C.'
          : 'Dictation ready. Click Copy to write it to the clipboard.';
        show(lastCopy, 'warn');
        if (manual) { el('last').focus(); el('last').select(); }
        return;
      }
    }
    if (request !== copySequence) return;
    copiedFeedback = 'copied';
    copiedAt = Date.now();
    lastCopy = 'Copied to clipboard.';
    show(armed && !call ? lastCopy + ' Listening for speech.' : lastCopy, 'active');
  }

  function pcm16(frame) {
    const buffer = new ArrayBuffer(frame.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < frame.length; i++) {
      const value = Math.max(-1, Math.min(1, frame[i]));
      view.setInt16(i * 2, value < 0 ? value * 32768 : value * 32767, true);
    }
    return buffer;
  }

  function remember(buffer) {
    preRoll.push(buffer);
    preRollSamples += buffer.byteLength / 2;
    while (preRollSamples > PRE_ROLL && preRoll.length > 1) {
      preRollSamples -= preRoll.shift().byteLength / 2;
    }
  }

  function takePreRoll() {
    const buffers = preRoll;
    preRoll = [];
    preRollSamples = 0;
    return buffers;
  }

  function receiveFrame(probability, frame) {
    if (!armed || !frame || !frame.length) return;
    const buffer = pcm16(frame);
    const level = probability.isSpeech;
    if (level >= .48) voicedSamples += frame.length;
    else if (level < .34) voicedSamples = 0;

    if (call && !call.draining) {
      if (!submitAudio(call, buffer)) return;
      pauseSamples = level >= .34 ? 0 : pauseSamples + frame.length;
      if (pauseSamples >= SILENCE_LIMIT) void finishStream(call);
      return;
    }

    if (deferred) {
      deferred.push(buffer);
      if (deferred.length * frame.length > MAX_QUEUE) {
        deferred = null;
        transportFailure(call, 'The previous stream could not close in time.');
      }
      return;
    }

    remember(buffer);
    if (voicedSamples < MIN_SPEECH) return;
    if (call) deferred = takePreRoll();
    else openStream(takePreRoll());
  }

  function submitAudio(active, buffer) {
    if (active.socket.readyState === WebSocket.OPEN && active.configured) {
      if (active.socket.bufferedAmount > MAX_QUEUE * 2) {
        transportFailure(active, 'The Soniox connection is too slow.');
        return false;
      }
      try { active.socket.send(buffer); return true; }
      catch { transportFailure(active, 'The Soniox connection was interrupted.'); return false; }
    }
    active.queue.push(buffer);
    active.queuedSamples += buffer.byteLength / 2;
    if (active.queuedSamples > MAX_QUEUE) {
      transportFailure(active, 'Soniox took too long to connect.');
      return false;
    }
    return true;
  }

  function disposeStream(active) {
    if (call === active) call = null;
    clearTimeout(active.connectTimer);
    clearTimeout(active.endTimer);
    active.queue = [];
    try { active.socket.close(); } catch {}
  }

  function transportFailure(active, message) {
    if (active && call !== active) return;
    if (recovery && active) {
      completeStream(active, false);
      return;
    }
    stopListening(message + ' Click Start listening to retry.', 'error');
  }

  function completeStream(active, confirmed = true) {
    if (call !== active) return;
    disposeStream(active);
    consumeConfirmed('', true);
    pauseSamples = 0;
    const next = deferred;
    deferred = null;
    if (next && armed) { openStream(next); return; }
    if (!armed || recovery) return;
    if (begun && !confirmed) {
      show('Soniox didn’t confirm the last words. Your draft is still open. Speak to continue.', 'warn');
    } else if (begun || !lastCopy) {
      show(waitingStatus(), 'active');
    } else if (lastCopy === 'Copied to clipboard.') {
      show(lastCopy + ' Listening for speech.', 'active');
    } else if (lastCopy !== 'Trying to copy…') {
      show(lastCopy, 'warn');
    }
  }

  function sendEnd(active) {
    if (!active.configured || active.endSent || call !== active) return;
    active.endSent = true;
    try {
      // Soniox ends a stream on an empty text frame. Binary frames are audio.
      active.socket.send('');
      active.endTimer = setTimeout(() => completeStream(active, false), 10000);
    } catch { completeStream(active, false); }
  }

  function finishStream(active) {
    if (call !== active || active.draining) return;
    active.draining = true;
    voicedSamples = 0;
    takePreRoll();
    if (begun) show('Finishing the current audio…', 'active');
    else render();
    sendEnd(active);
  }

  function openStream(buffers) {
    if (!armed || call) return;
    let socket;
    try { socket = new WebSocket(ENDPOINTS[config.region], ['soniox-api-key', config.key]); }
    catch {
      stopListening('Check the format of your Soniox API key.', 'error');
      return;
    }
    const active = {
      socket, queue: buffers, queuedSamples: buffers.reduce((n, b) => n + b.byteLength / 2, 0),
      configured: false, draining: false, endSent: false,
      connectTimer: 0, endTimer: 0,
    };
    call = active;
    pauseSamples = 0;
    if (!begun) lastCopy = '';
    show(config.region === 'eu' ? 'Connecting to Soniox EU…' : 'Connecting to Soniox…', 'active');
    active.connectTimer = setTimeout(() => transportFailure(active,
      'Soniox took too long to connect.'), 8000);
    socket.addEventListener('open', () => {
      if (call !== active || !armed) return;
      clearTimeout(active.connectTimer);
      const settings = {
        model: 'stt-rt-v6', audio_format: 'pcm_s16le',
        sample_rate: RATE, num_channels: 1, enable_endpoint_detection: true,
      };
      if (config.languages.length) settings.language_hints = config.languages;
      try {
        socket.send(JSON.stringify(settings));
        active.configured = true;
        for (const buffer of active.queue) socket.send(buffer);
        active.queue = [];
        active.queuedSamples = 0;
      } catch {
        transportFailure(active, 'Could not send audio to Soniox.');
        return;
      }
      if (active.draining) { sendEnd(active); render(); }
      else show(begun ? 'Collecting your dictation.' : 'Transcribing speech. Waiting for the start phrase.', 'active');
    });
    socket.addEventListener('message', event => {
      if (call !== active || !armed) return;
      let result;
      try { result = JSON.parse(event.data); } catch { return; }
      if (result.error_code || result.error_message) {
        const code = Number(result.error_code);
        if (code === 401 || code === 403) {
          stopListening('Soniox rejected the key. Check the key and project region in the workspace.', 'error');
        } else {
          const detail = String(result.error_code || '').replace(/[^a-z\d_-]/gi, '').slice(0, 30);
          transportFailure(active, 'Soniox reported an error' + (detail ? ' (' + detail + ')' : '') +
            '.');
        }
        return;
      }
      for (const token of result.tokens || []) {
        if (!token || token.is_final !== true || typeof token.text !== 'string') continue;
        const marker = token.text.trim();
        if (marker === '<end>' || marker === '<fin>') consumeConfirmed('', true);
        else if (!/^<[^>]+>$/.test(marker)) consumeConfirmed(token.text);
      }
      if (result.finished === true) completeStream(active);
    });
    socket.addEventListener('close', event => {
      if (call !== active) return;
      if (active.endSent && event.wasClean) completeStream(active, false);
      else transportFailure(active, 'Soniox closed the connection. Check your network and Soniox key.');
    });
    socket.addEventListener('error', () => {
      if (call === active) transportFailure(active,
        'Could not connect to Soniox. Check your network and key.');
    });
  }

  async function releaseDetector(vad) {
    if (!vad) return;
    try { await vad.destroy(); } catch {}
  }

  async function installDetector(source, run) {
    const epoch = ++captureEpoch;
    const vad = await window.vad.MicVAD.new({
      model: 'v5',
      stream: source,
      onFrameProcessed(probability, frame) {
        if (run !== generation || epoch !== captureEpoch || !frame?.length ||
            !source.getAudioTracks().some(track => track.readyState === 'live' && !track.muted)) return;
        lastAudioFrameAt = performance.now();
        if (recovery) {
          recovery = null;
          show(begun ? 'Microphone restored. Continue dictating.' : waitingStatus(), 'active');
        }
        receiveFrame(probability, frame);
      },
    });
    if (run !== generation || epoch !== captureEpoch) {
      void releaseDetector(vad);
      return false;
    }
    detector = vad;
    vad.start();
    if (['suspended', 'interrupted'].includes(vad.audioContext.state)) await vad.audioContext.resume();
    if (run !== generation || epoch !== captureEpoch) return false;
    if (vad.audioContext.state !== 'running') throw new Error('Microphone audio could not start.');
    return true;
  }

  function microphoneInterrupted() {
    stopListening('Microphone interrupted. Click Start listening to retry.', 'error');
  }

  async function rebuildDetector(run, attempt) {
    attempt.rebuilding = true;
    attempt.deadline = performance.now() + REBUILD_TIMEOUT_MS;
    const previous = detector;
    detector = null;
    captureEpoch++;
    await releaseDetector(previous);
    if (generation !== run || recovery !== attempt) return;
    if (!mic?.getAudioTracks().some(track => track.readyState === 'live')) {
      microphoneInterrupted();
      return;
    }
    try {
      await installDetector(mic, run);
    } catch {
      if (generation === run && recovery === attempt) microphoneInterrupted();
    }
  }

  function checkAudioCapture(run) {
    if (generation !== run || !armed) return;
    const now = performance.now();
    if (recovery) {
      if (now < recovery.deadline) return;
      if (recovery.rebuilding) microphoneInterrupted();
      else void rebuildDetector(run, recovery);
      return;
    }
    if (now - lastAudioFrameAt < FRAME_STALL_MS) return;
    recovery = { deadline: now + RESUME_TIMEOUT_MS, rebuilding: false };
    if (call) finishStream(call);
    render();
    const context = detector?.audioContext;
    if (context && ['suspended', 'interrupted'].includes(context.state)) {
      // The watchdog continues even if resume() never settles.
      void context.resume().catch(() => {});
    } else {
      void rebuildDetector(run, recovery);
    }
  }

  function stopListening(message = 'Microphone off.', tone = '') {
    generation++;
    captureEpoch++;
    clearInterval(captureWatchdog);
    recovery = null;
    copySequence++;
    armed = false;
    listeningStartedAt = 0;
    starting = false;
    if (call) disposeStream(call);
    for (const track of mic?.getTracks() || []) track.stop();
    mic = null;
    const vad = detector;
    detector = null;
    void releaseDetector(vad);
    deferred = null;
    takePreRoll();
    voicedSamples = 0;
    pauseSamples = 0;
    resetParser();
    config = null;
    show(message, tone);
  }

  async function startListening() {
    if (!visible || starting || armed) return false;
    let options;
    try {
      refreshConnectionStatus();
      if (isWorkspaceRecording()) throw new Error('Finish the workspace recording before starting desktop dictation.');
      options = { ...readConfig(), ...getSonioxSettings() };
      if (!options.key) throw new Error('Add a Soniox key in the app’s key setup.');
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Open this page in desktop Chrome or Edge and allow microphone access.');
      if (!window.vad?.MicVAD || !window.ort) throw new Error('Silero components could not load. Check your internet connection and reload.');
    } catch (error) { show(error.message, 'error'); return { ok: false, error: error.message }; }
    const run = ++generation;
    config = options;
    resetParser();
    lastCopy = '';
    copiedFeedback = '';
    starting = true;
    show('Opening microphone…', 'active');
    try {
      const source = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (generation !== run) { for (const t of source.getTracks()) t.stop(); return; }
      mic = source;
      for (const t of source.getAudioTracks()) {
        t.addEventListener('ended', () => {
          if (generation === run) stopListening('Microphone disconnected.', 'error');
        }, { once: true });
      }
      show('Loading Silero speech detection…', 'active');
      if (!await installDetector(source, run)) return;
      starting = false;
      armed = true;
      listeningStartedAt = Date.now();
      lastAudioFrameAt = performance.now();
      captureWatchdog = setInterval(() => checkAudioCapture(run), 1000);
      show(waitingStatus(), 'active');
      return { ok: true };
    } catch (error) {
      if (generation !== run) return;
      if (error.name === 'NotAllowedError') stopListening('Microphone permission was denied. Allow it in Chrome or Edge and try again.', 'error');
      else if (error.name === 'NotFoundError') stopListening('Chrome could not find a microphone.', 'error');
      else stopListening('Could not start Silero or the microphone. Check your connection and browser permissions.', 'error');
      return { ok: false, error: status.text };
    }
  }

  function openMiniPanel() {
    if (typeof window.__openMiniPanel === 'function') void window.__openMiniPanel();
    else show('The Mini Panel is still loading. Try again.', 'warn');
  }

  function tryExample() {
    if (armed || starting) return;
    try {
      config = readConfig();
      resetParser();
      lastCopy = '';
      consumeConfirmed('Would you like coffee? ' + config.start + ', ');
      consumeConfirmed('Can you write a short poem about Mount Fuji? ' + config.copy, true);
      config = null;
    } catch (error) { show(error.message, 'error'); }
  }

  function closeView() {
    if (!visible) return;
    visible = false;
    clearTimeout(extensionNoticeTimer);
    clearInterval(extensionCheckTimer);
    extensionAvailable = false;
    stopListening();
    for (const finish of pendingCopies.values()) finish({ ok: false });
    lastText = '';
    lastCopy = '';
    copiedFeedback = '';
    copiedAt = 0;
    render();
  }

  window.addEventListener('session-credentials-cleared', () => {
    if (!visible) return;
    refreshConnectionStatus();
    stopListening('The workspace API keys were cleared. Listening stopped.');
  });
  window.addEventListener('desktop-dictation-yield-microphone', () => {
    if (armed || starting) stopListening('Workspace recording started. Desktop listening stopped.');
  });
  window.addEventListener('message', receiveExtensionMessage, true);
  window.addEventListener('pagehide', closeView);

  el('arm').addEventListener('click', startListening);
  el('stop').addEventListener('click', () => stopListening());
  el('sample').addEventListener('click', tryExample);
  el('copy').addEventListener('click', () => copyLatest(true));
  el('open-mini').addEventListener('click', openMiniPanel);
  for (const [id, fallback] of [
    ['start-phrase', DESKTOP_DICTATION_DEFAULTS.startPhrase],
    ['stop-phrase', DESKTOP_DICTATION_DEFAULTS.stopPhrase],
  ]) {
    const field = el(id);
    field.addEventListener('focus', () => {
      if (field.value === fallback) field.value = '';
    });
    field.addEventListener('input', () => {
      renderCommands();
      onSettingsChange(getSettings());
    });
    field.addEventListener('blur', () => {
      if (!field.value.trim()) field.value = fallback;
      renderCommands();
    });
  }
  for (const id of ['language', 'start-chime']) {
    el(id).addEventListener('change', () => onSettingsChange(getSettings()));
  }
  renderCommands();
  render();

  return {
    open(settings, { autoCopy = true, lastDictation = '' } = {}) {
      visible = true;
      lastText = lastDictation;
      autoCopyWanted = autoCopy;
      applySettings(settings);
      refreshConnectionStatus();
      checkExtension();
      extensionCheckTimer = setInterval(checkExtension, 15000);
      render();
    },
    close: closeView,
    getSettings,
    getState,
    getTranscript: () => lastText,
    start: startListening,
    stop() {
      if (!armed && !starting) return false;
      stopListening();
      return { ok: true };
    },
    setAutoCopy(enabled) {
      if (!extensionAvailable) return false;
      autoCopyWanted = enabled;
      render();
      return true;
    },
    setCopyFeedback(kind) {
      copiedFeedback = kind;
      copiedAt = Date.now();
      render();
      return true;
    },
  };
}
