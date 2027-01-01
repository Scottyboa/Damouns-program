import { createScopedStorage } from '../core/workspace-context.js';

export function createDesktopDictation(view, { isWorkspaceRecording }) {

  const RATE = 16000;
  const PRE_ROLL = RATE * 1.5;
  const SILENCE_LIMIT = RATE * 5;
  const MIN_SPEECH = Math.ceil(RATE * .096);
  const MAX_QUEUE = RATE * 12;
  const ENDPOINTS = {
    eu: 'wss://stt-rt.eu.soniox.com/transcribe-websocket',
    global: 'wss://stt-rt.soniox.com/transcribe-websocket',
  };
  const el = id => view.querySelector('#' + id);
  const css = new URL('../../css/desktop-dictation.css?v=workspace-view', import.meta.url).href;
  const copyWorkspaceId = 'desktop-dictation';
  let visible = false;
  let visibilitySequence = 0;
  let extensionAvailable = false;
  let extensionNoticeTimer;
  const pendingCopies = new Map();

  let mic = null;
  let detector = null;
  let generation = 0;
  let starting = false;
  let armed = false;
  let call = null;
  let mini = null;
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
    if (!list.length) throw new Error('Enter a start phrase and a copy phrase.');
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
    status.append('For background clipboard and desktop notifications, load the test site’s ');
    const link = document.createElement('a');
    link.href = './div/autocopy1.zip';
    link.download = 'autocopy1.zip';
    link.textContent = 'Auto-Copy extension';
    status.append(link, '. You can also use Copy here.');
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
      window.postMessage({ type: 'AUTO_COPY_APP_EVENT', reset: true }, location.origin);
      window.postMessage({ type: 'AUTO_COPY_APP_EVENT', copyKind: 'transcript', text, sourceEvent, workspaceId: copyWorkspaceId }, location.origin);
    });
  }

  function receiveExtensionMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.source !== 'note-autocopy-extension') return;
    if (data.type === 'AUTO_COPY_EXTENSION_PRESENT' && Array.isArray(data.capabilities) && data.capabilities.includes('copy')) {
      clearTimeout(extensionNoticeTimer);
      extensionAvailable = true;
      updateExtensionStatus();
    } else if (data.type === 'AUTO_COPY_EXTENSION_COPY_RESULT' && data.workspaceId === copyWorkspaceId) {
      // Keep desktop clipboard results out of the clinical workspace's status.
      event.stopImmediatePropagation();
      pendingCopies.get(data.sourceEvent)?.(data);
    }
  }

  function readConfig() {
    const start = el('start-phrase').value.trim();
    const copy = el('copy-phrase').value.trim();
    const startRe = command(start);
    const copyRe = command(copy);
    const a = words(start).join(' ').toLowerCase();
    const b = words(copy).join(' ').toLowerCase();
    if ((' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ')) {
      throw new Error('Choose two distinct phrases with no overlap.');
    }
    return { start, copy, startRe, copyRe,
      languages: el('language').value.split(',').filter(Boolean) };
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

  function render() {
    const mainStatus = el('status');
    mainStatus.textContent = status.text;
    mainStatus.dataset.tone = status.tone;
    el('arm').disabled = starting || armed;
    el('stop').disabled = !starting && !armed;
    el('sample').disabled = starting || armed;
    el('copy').disabled = !lastText;
    for (const id of ['language', 'start-phrase', 'copy-phrase']) {
      el(id).disabled = starting || armed;
    }
    setValue(el('draft'), displayDraft());
    setValue(el('last'), lastText);
    if (mini && !mini.window.closed) {
      mini.status.textContent = status.text;
      mini.status.dataset.tone = status.tone;
      mini.arm.disabled = el('arm').disabled;
      mini.stop.disabled = el('stop').disabled;
      mini.copy.disabled = el('copy').disabled;
      setValue(mini.text, begun ? displayDraft() : lastText);
    }
  }

  function renderCommands() {
    const start = el('start-phrase').value.trim() || 'your start phrase';
    const copy = el('copy-phrase').value.trim() || 'your copy phrase';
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

  function consumeConfirmed(text, boundary = false) {
    if (!config) return;
    pending += text;
    if (boundary && pending && !/\s$/u.test(pending)) pending += ' ';
    while (pending) {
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
            lastCopy = 'Trying to copy…';
            show(lastCopy, 'active');
            void copyLatest(false);
          } else show('Nothing to copy. Say your start phrase to try again.');
        } else {
          begun = true;
          draft = '';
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

  async function copyLatest(manual, origin = window) {
    if (!lastText) return;
    const request = ++copySequence;
    const text = lastText;
    const target = manual ? origin : mini && !mini.window.closed && mini.window.document.hasFocus() ? mini.window : window;
    try {
      if (!manual && extensionAvailable) await requestExtensionCopy(text, request);
      else await target.navigator.clipboard.writeText(text);
    } catch {
      // A focused user click may still allow the legacy clipboard command.
      let copied = false;
      if (manual && target.document.hasFocus()) {
        const output = target === window ? el('last') : mini?.text;
        if (output) {
          // The mini panel may be displaying a newer draft at this moment.
          const original = output.value;
          output.value = text;
          output.focus();
          output.select();
          try { copied = output.ownerDocument.execCommand('copy'); } catch {}
          if (copied) output.value = original;
        }
      }
      if (!copied) {
        if (request !== copySequence) return;
        lastCopy = manual ? 'Copy blocked. Select the last dictation and press Ctrl+C.'
          : 'Dictation ready. Click Copy to write it to the clipboard.';
        show(lastCopy, 'warn');
        if (manual && target === window) { el('last').focus(); el('last').select(); }
        return;
      }
    }
    if (request !== copySequence) return;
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
    if (!armed) return;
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
      if (active.draining) sendEnd(active);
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

  function stopListening(message = 'Microphone off.', tone = '') {
    generation++;
    copySequence++;
    armed = false;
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
    if (!visible || starting || armed) return;
    let options;
    try {
      refreshConnectionStatus();
      if (isWorkspaceRecording()) throw new Error('Finish the workspace recording before starting desktop dictation.');
      options = { ...readConfig(), ...getSonioxSettings() };
      if (!options.key) throw new Error('Add a Soniox key in the app’s key setup.');
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Open this test site in desktop Chrome or Edge and allow microphone access.');
      if (!window.vad?.MicVAD || !window.ort) throw new Error('Silero components could not load. Check your internet connection and reload.');
    } catch (error) { show(error.message, 'error'); return; }
    const run = ++generation;
    config = options;
    resetParser();
    lastCopy = '';
    starting = true;
    show('Opening microphone…', 'active');
    let vad;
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
      vad = await window.vad.MicVAD.new({
        model: 'v5',
        stream: source,
        onFrameProcessed: (probability, frame) => { if (generation === run) receiveFrame(probability, frame); },
      });
      if (generation !== run) { void releaseDetector(vad); return; }
      detector = vad;
      vad.start();
      if (vad.audioContext.state === 'suspended') await vad.audioContext.resume();
      if (generation !== run) return;
      if (vad.audioContext.state !== 'running') throw new Error('Microphone audio could not start.');
      starting = false;
      armed = true;
      show(waitingStatus(), 'active');
    } catch (error) {
      if (generation !== run) return;
      if (error.name === 'NotAllowedError') stopListening('Microphone permission was denied. Allow it in Chrome or Edge and try again.', 'error');
      else if (error.name === 'NotFoundError') stopListening('Chrome could not find a microphone.', 'error');
      else stopListening('Could not start Silero or the microphone. Check your connection and browser permissions.', 'error');
    }
  }

  function miniButton(doc, label, action, className = '') {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = className;
    button.addEventListener('click', action);
    return button;
  }

  async function openMiniPanel() {
    if (mini && !mini.window.closed) { mini.window.focus(); return; }
    const run = visibilitySequence;
    if (!window.documentPictureInPicture?.requestWindow) {
      show('The floating Mini Panel needs desktop Chrome or Edge. You can use the controls on this page.', 'warn');
      return;
    }
    try {
      const panel = await window.documentPictureInPicture.requestWindow({ width: 385, height: 240 });
      if (!visible || run !== visibilitySequence) { panel.close(); return; }
      const doc = panel.document;
      doc.title = 'Desktop Dictation';
      doc.documentElement.lang = 'en';
      const style = doc.createElement('link');
      style.rel = 'stylesheet';
      style.href = css;
      doc.head.append(style);
      doc.body.className = 'desktop-dictation-mini';
      const heading = doc.createElement('p');
      heading.className = 'desktop-dictation-mini-title';
      heading.textContent = 'Voice dictation';
      const outputStatus = doc.createElement('div');
      outputStatus.className = 'desktop-dictation-status';
      outputStatus.setAttribute('role', 'status');
      const row = doc.createElement('div');
      row.className = 'desktop-dictation-actions';
      const arm = miniButton(doc, 'Start listening', startListening, 'desktop-dictation-start');
      const stop = miniButton(doc, 'Stop', () => stopListening());
      const copy = miniButton(doc, 'Copy last dictation', () => copyLatest(true, panel));
      row.append(arm, stop, copy);
      const text = doc.createElement('textarea');
      text.readOnly = true;
      text.setAttribute('aria-label', 'Dictation text');
      doc.body.append(heading, outputStatus, row, text);
      mini = { window: panel, status: outputStatus, arm, stop, copy, text };
      panel.addEventListener('pagehide', () => { if (mini?.window === panel) mini = null; });
      render();
    } catch {
      if (visible && run === visibilitySequence) show('Chrome could not open the floating panel. Use the controls on this page.', 'warn');
    }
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
    visibilitySequence++;
    clearTimeout(extensionNoticeTimer);
    stopListening();
    for (const finish of pendingCopies.values()) finish({ ok: false });
    lastText = '';
    lastCopy = '';
    mini?.window.close();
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
  el('start-phrase').addEventListener('input', renderCommands);
  el('copy-phrase').addEventListener('input', renderCommands);
  renderCommands();
  render();

  return {
    open() {
      visible = true;
      visibilitySequence++;
      refreshConnectionStatus();
      if (!extensionAvailable) extensionNoticeTimer = setTimeout(updateExtensionStatus, 1200);
      window.postMessage({ type: 'AUTO_COPY_EXTENSION_PING' }, location.origin);
    },
    close: closeView,
  };
}
