import { createDesktopDictation } from './desktop-dictation.js?v=dictation-capture-recovery';

const buttonId = 'desktopDictationButton';
const labels = {
  en: ['Desktop Transcription', 'Back to workspace'],
  no: ['Skrivebordsdiktering', 'Tilbake til arbeidsområdet'],
  sv: ['Diktering på skrivbordet', 'Tillbaka till arbetsytan'],
  de: ['Desktop-Diktat', 'Zurück zum Arbeitsbereich'],
  fr: ['Dictée de bureau', 'Retour à l’espace de travail'],
  it: ['Dettatura desktop', 'Torna all’area di lavoro'],
};

function translate(doc) {
  const button = doc.getElementById(buttonId);
  if (!button) return;
  const language = doc.getElementById('lang-select-transcribe')?.value;
  const [title, back] = labels[language] || labels.en;
  button.textContent = button.getAttribute('aria-pressed') === 'true' ? back : title;
  doc.getElementById('desktopDictationTitle').textContent = title;
}

function initShell() {
  const grid = document.querySelector('.grid-container');
  const panel = document.getElementById('desktopDictationTemplate').content.firstElementChild.cloneNode(true);
  const activeFrame = () => document.querySelector('iframe.workspace-preset-frame.is-active');
  const manager = () => window.__workspacePresets;
  const autoCopyOff = new Set();
  const lastDictations = new Map();
  let mounted = null;
  let lastSnapshot = '';

  const desktop = createDesktopDictation(panel, {
    isWorkspaceRecording: () => manager()?.hasRegularRecording() ||
      (!manager() && window.__app?.getMiniPanelState?.()?.canStop) || window.__noteEdit?.isRecordingBusy(),
    onSettingsChange(settings) {
      if (mounted?.id) manager()?.setDesktopDictationConfig(mounted.id, { ...settings, enabled: true });
    },
    onStateChange() {
      if (!mounted) return;
      const text = desktop.getTranscript();
      if (text) lastDictations.set(mounted.id, text);
      const signature = JSON.stringify(desktop.getState());
      if (signature === lastSnapshot) return;
      lastSnapshot = signature;
      window.__app?.emitAppStateChanged?.('desktop-dictation-updated');
    },
  });

  function closeView({ focus = false, exitMode = false } = {}) {
    if (!mounted) return;
    const { doc, area, view, button, title, events, id } = mounted;
    if (exitMode && id && !manager()?.setDesktopDictationConfig(id, {
      ...desktop.getSettings(), enabled: false,
    })) return;
    mounted = null;
    lastSnapshot = '';
    events.abort();
    desktop.close();
    panel.remove();
    view.hidden = true;
    area.classList.remove('desktop-dictation-open');
    title.hidden = true;
    button.setAttribute('aria-pressed', 'false');
    translate(doc);
    grid.classList.remove('desktop-dictation-layout');
    if (focus) button.focus();
    window.__app?.emitAppStateChanged?.('desktop-dictation-closed');
  }

  function openView(frame, { focus = false } = {}) {
    if (frame !== activeFrame()) return false;
    if (mounted?.frame === frame) return true;
    const doc = frame ? frame.contentDocument : document;
    const button = doc?.getElementById(buttonId);
    const area = button?.closest('.recording-area');
    const view = doc?.getElementById('desktopDictationView');
    const title = doc?.getElementById('desktopDictationTitle');
    if (!area || !view || !title) return false;
    const id = frame ? manager()?.activeId : null;
    if (frame && !id) return false;
    closeView();
    const events = new AbortController();
    const { signal } = events;
    mounted = { frame, doc, area, view, button, title, events, id };
    view.append(panel);
    view.hidden = false;
    area.classList.add('desktop-dictation-open');
    title.hidden = false;
    button.setAttribute('aria-pressed', 'true');
    translate(doc);
    grid.classList.add('desktop-dictation-layout');
    const settings = id ? manager().getDesktopDictationConfig(id) : undefined;
    desktop.open(settings, { autoCopy: !autoCopyOff.has(id), lastDictation: lastDictations.get(id) });
    if (focus) panel.querySelector('#arm').focus({ preventScroll: true });

    doc.getElementById('translatorModeButton').addEventListener('click', () => closeView({ exitMode: true }), { capture: true, signal });
    doc.addEventListener('click', event => {
      const target = event.target.closest?.('button');
      if (!target?.disabled && (target?.id === 'startButton' || target?.id === 'pauseResumeButton')) {
        window.dispatchEvent(new Event('desktop-dictation-yield-microphone'));
      }
    }, { capture: true, signal });
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (view.contains(event.target) || event.target === button)) {
        event.preventDefault();
        closeView({ focus: true, exitMode: true });
      }
    }, { signal });
    return true;
  }

  function toggle(frame) {
    if (frame !== activeFrame()) return;
    if (mounted?.frame === frame) {
      closeView({ focus: true, exitMode: true });
      return;
    }
    const id = frame ? manager()?.activeId : null;
    if (id && !manager().setDesktopDictationConfig(id, { ...manager().getDesktopDictationConfig(id), enabled: true })) return;
    openView(frame, { focus: true });
  }

  function syncView() {
    const frame = activeFrame();
    if (mounted && mounted.frame !== frame) closeView();
    if (!frame || !manager()?.activeId) return;
    const id = manager().activeId;
    const settings = manager().getDesktopDictationConfig(id);
    const deepLink = location.hash === '#desktop-dictation';
    if (deepLink && !manager().setDesktopDictationConfig(id, { ...settings, enabled: true })) return;
    if ((settings.enabled || deepLink) && openView(frame) && deepLink) {
      const url = new URL(location.href);
      url.hash = '';
      history.replaceState(history.state, '', url);
    }
  }

  // Keep microphone and extension ownership in the top-level tab. The controls
  // are mounted into whichever same-origin workspace frame is selected.
  window.__desktopDictationWorkspace = {
    toggle,
    ready(frame) { if (frame === activeFrame()) syncView(); },
    getState(frame) { return mounted?.frame === frame ? desktop.getState() : null; },
    getTranscript(frame) { return mounted?.frame === frame ? desktop.getTranscript() : ''; },
    runAction(frame, action, value) {
      if (mounted?.frame !== frame) return false;
      if (action === 'startRecording') return desktop.start();
      if (action === 'stopRecording') return desktop.stop();
      if (action === 'setMiniPanelCopyFeedback') return desktop.setCopyFeedback(value);
      if (action === 'setAutoCopyMode') {
        const enabled = value === 'transcript';
        if (!desktop.setAutoCopy(enabled)) return false;
        if (enabled) autoCopyOff.delete(mounted.id);
        else autoCopyOff.add(mounted.id);
        return true;
      }
      return false;
    },
  };
  window.addEventListener('workspace-history-view-changed', syncView);
  window.addEventListener('pagehide', () => closeView());
  window.addEventListener('pageshow', syncView);
  return toggle;
}

const isFrame = window.__workspacePresetFrame;
const toggle = isFrame
  ? frame => window.parent.__desktopDictationWorkspace?.toggle(frame)
  : initShell();
const frame = isFrame ? window.frameElement : null;
document.getElementById(buttonId).addEventListener('click', () => toggle(frame));
window.addEventListener('transcribe-language-updated', () => translate(document));
translate(document);
if (isFrame) window.parent.__desktopDictationWorkspace?.ready(frame);
