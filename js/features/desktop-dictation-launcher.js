import { createDesktopDictation } from './desktop-dictation.js?v=soniox-stream-end';

const button = document.getElementById('desktopDictationButton');
const dialog = document.getElementById('desktopDictationDialog');
const language = document.getElementById('lang-select-transcribe');
const labels = {
  en: 'Desktop Dictation',
  no: 'Skrivebordsdiktering',
  sv: 'Diktering på skrivbordet',
  de: 'Desktop-Diktat',
  fr: 'Dictée de bureau',
  it: 'Dettatura desktop',
};

const root = document.getElementById('desktopDictationView').attachShadow({ mode: 'open' });
root.append(document.getElementById('desktopDictationTemplate').content.cloneNode(true));

function isWorkspaceRecording() {
  const active = state => state && (state.recordingPending || state.canStop || state.recordingPausedAt ||
    ['starting', 'recording', 'paused', 'resuming', 'pausing', 'stopping', 'aborting'].includes(state.miniPanelStatusPhase));
  if (active(window.__app?.getMiniPanelState?.()) || window.__noteEdit?.isRecordingBusy()) return true;
  return window.__workspacePresets?.getSnapshot()?.items.some(item => active(item.state)) || false;
}

const desktop = createDesktopDictation(root, { close: closeView, isWorkspaceRecording });

function openView() {
  if (dialog.open) return;
  dialog.showModal();
  desktop.open();
  root.getElementById('back').focus();
}

function closeView() {
  desktop.close();
  dialog.close();
}

function translateLabel() {
  const label = labels[language?.value] || labels.en;
  button.textContent = label;
  dialog.setAttribute('aria-label', label);
}

button.addEventListener('click', openView);
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeView();
});
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  desktop.close();
  button.focus();
});

// Programmatic recording clicks from the existing Mini Panel also use this path.
document.addEventListener('click', event => {
  if (!dialog.open) return;
  const recordingControl = event.composedPath().some(node =>
    !node?.disabled && (node?.id === 'startButton' || node?.id === 'pauseResumeButton'));
  if (recordingControl) window.dispatchEvent(new Event('desktop-dictation-yield-microphone'));
}, true);
window.addEventListener('pagehide', () => {
  if (dialog.open) closeView();
});
window.addEventListener('transcribe-language-updated', translateLabel);
translateLabel();

if (location.hash === '#desktop-dictation') {
  const url = new URL(location.href);
  url.hash = '';
  history.replaceState(history.state, '', url);
  openView();
}
