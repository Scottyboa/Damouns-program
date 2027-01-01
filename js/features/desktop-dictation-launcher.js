import { createScopedStorage } from '../core/workspace-context.js';

const button = document.getElementById('desktopDictationButton');
const language = document.getElementById('lang-select-transcribe');
const labels = {
  en: 'Desktop Dictation',
  no: 'Skrivebordsdiktering',
  sv: 'Diktering på skrivbordet',
  de: 'Desktop-Diktat',
  fr: 'Dictée de bureau',
  it: 'Dettatura desktop',
};

let panel;

function translateLabel() {
  button.textContent = labels[language?.value] || labels.en;
}

button.addEventListener('click', () => {
  if (panel && !panel.closed) {
    panel.focus();
    return;
  }
  const url = new URL('../../desktop-dictation.html', import.meta.url);
  const workspaceId = window.__workspacePresets?.activeId;
  const storage = workspaceId ? createScopedStorage(sessionStorage, workspaceId) : sessionStorage;
  const region = storage.getItem('soniox_region') === 'us' ? 'global' : 'eu';
  url.searchParams.set('sonioxRegion', region);
  panel = window.open(url, '_blank', 'popup=yes,width=960,height=690');
  if (!panel) {
    const message = language?.value === 'no'
      ? 'Tillat forgrunnsvinduer for å åpne skrivebordsdiktering.'
      : 'Allow pop-ups for this site to open Desktop Dictation.';
    window.alert(message);
  }
});

// A regular recording takes priority over the desktop microphone.
document.addEventListener('click', event => {
  const start = event.composedPath().find(node => node?.id === 'startButton' || node?.id === 'pauseResumeButton' && !node.disabled && /resume/i.test(node.textContent));
  if (start && !start.disabled) window.dispatchEvent(new Event('desktop-dictation-yield-microphone'));
}, true);
window.addEventListener('transcribe-language-updated', translateLabel);
translateLabel();
