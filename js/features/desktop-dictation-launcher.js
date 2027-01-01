import { createDesktopDictation } from './desktop-dictation.js?v=workspace-view';

const buttonId = 'desktopDictationButton';
const labels = {
  en: ['Desktop Dictation', 'Back to workspace'],
  no: ['Skrivebordsdiktering', 'Tilbake til arbeidsområdet'],
  sv: ['Diktering på skrivbordet', 'Tillbaka till arbetsytan'],
  de: ['Desktop-Diktat', 'Zurück zum Arbeitsbereich'],
  fr: ['Dictée de bureau', 'Retour à l’espace de travail'],
  it: ['Dettatura desktop', 'Torna all’area di lavoro'],
};

function translate(doc) {
  const button = doc.getElementById(buttonId);
  const language = doc.getElementById('lang-select-transcribe')?.value;
  const [title, back] = labels[language] || labels.en;
  button.textContent = button.getAttribute('aria-pressed') === 'true' ? back : title;
  doc.getElementById('desktopDictationTitle').textContent = title;
}

function isWorkspaceRecording() {
  const active = state => state && (state.recordingPending || state.canStop || state.recordingPausedAt ||
    ['starting', 'recording', 'paused', 'resuming', 'pausing', 'stopping', 'aborting'].includes(state.miniPanelStatusPhase));
  if (active(window.__app?.getMiniPanelState?.()) || window.__noteEdit?.isRecordingBusy()) return true;
  return window.__workspacePresets?.getSnapshot()?.items.some(item => active(item.state)) || false;
}

function initShell() {
  const grid = document.querySelector('.grid-container');
  const panel = document.getElementById('desktopDictationTemplate').content.firstElementChild.cloneNode(true);
  const desktop = createDesktopDictation(panel, { isWorkspaceRecording });
  const activeFrame = () => document.querySelector('iframe.workspace-preset-frame.is-active');
  let mounted = null;

  function closeView({ focus = false } = {}) {
    if (!mounted) return;
    const { doc, area, view, button, events } = mounted;
    mounted = null;
    events.abort();
    desktop.close();
    panel.remove();
    view.hidden = true;
    area.classList.remove('desktop-dictation-open');
    doc.getElementById('desktopDictationTitle').hidden = true;
    button.setAttribute('aria-pressed', 'false');
    translate(doc);
    grid.classList.remove('desktop-dictation-layout');
    if (focus) button.focus();
  }

  function openView(frame) {
    if (frame !== activeFrame()) return false;
    const doc = frame ? frame.contentDocument : document;
    const button = doc?.getElementById(buttonId);
    const area = button?.closest('.recording-area');
    const view = doc?.getElementById('desktopDictationView');
    if (!area || !view) return false;
    closeView();
    const events = new AbortController();
    const { signal } = events;
    mounted = { frame, doc, area, view, button, events };
    view.append(panel);
    view.hidden = false;
    area.classList.add('desktop-dictation-open');
    doc.getElementById('desktopDictationTitle').hidden = false;
    button.setAttribute('aria-pressed', 'true');
    translate(doc);
    grid.classList.add('desktop-dictation-layout');
    desktop.open();
    panel.querySelector('#arm').focus({ preventScroll: true });

    doc.getElementById('translatorModeButton').addEventListener('click', () => closeView(), { capture: true, signal });
    doc.addEventListener('click', event => {
      const target = event.target.closest?.('button');
      if (!target?.disabled && (target?.id === 'startButton' || target?.id === 'pauseResumeButton')) {
        window.dispatchEvent(new Event('desktop-dictation-yield-microphone'));
      }
    }, { capture: true, signal });
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (view.contains(event.target) || event.target === button)) {
        event.preventDefault();
        closeView({ focus: true });
      }
    }, { signal });
    return true;
  }

  function toggle(frame) {
    if (mounted?.frame === frame) closeView({ focus: true });
    else openView(frame);
  }

  function openDeepLink(frame) {
    if (!frame || mounted || location.hash !== '#desktop-dictation' || !openView(frame)) return;
    const url = new URL(location.href);
    url.hash = '';
    history.replaceState(history.state, '', url);
  }

  // The active workspace uses a same-origin iframe. Keep microphone ownership
  // in the top-level page so desktop clipboard and Picture-in-Picture still work.
  window.__desktopDictationWorkspace = { toggle, ready: openDeepLink };
  window.addEventListener('workspace-history-view-changed', () => {
    if (mounted && mounted.frame !== activeFrame()) closeView();
  });
  window.addEventListener('pagehide', () => closeView());
  window.addEventListener('load', () => openDeepLink(activeFrame()), { once: true });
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
