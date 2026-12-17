'use strict';

const form = document.querySelector('#download-form');
const input = document.querySelector('#url');
const submit = document.querySelector('#submit');
const status = document.querySelector('#status');
const paste = document.querySelector('#paste');
const preview = document.querySelector('#preview');
const previewStatus = document.querySelector('#preview-status');
const previewMedia = document.querySelector('#preview-media');
const previewLoading = document.querySelector('#preview-loading');
const downloadLoading = document.querySelector('#download-loading');
const historyList = document.querySelector('#history-list');
const historyNotice = document.querySelector('#history-notice');
const historyEmpty = document.querySelector('#history-empty');
const sound = document.querySelector('#preview-sound');
const soundIcon = document.querySelector('#preview-sound-icon');
const youtubeEmbed = document.querySelector('#youtube-embed');
const retry = document.querySelector('#retry-preview');
const motion = document.querySelector('#preview-motion');
const clear = document.querySelector('#clear');
const urlHint = document.querySelector('#url-hint');
const submitLabel = document.querySelector('#submit-label');
const videoOptions = document.querySelector('#video-options');
const ratioChoice = document.querySelector('#aspect-ratio');
const customRatio = document.querySelector('#custom-ratio');
const durationMode = document.querySelector('#duration-mode');
const clipStart = document.querySelector('#clip-start');
const clipEnd = document.querySelector('#clip-end');
const exportHint = document.querySelector('#export-hint');
const framingMode = document.querySelector('#framing-mode');
const panStart = document.querySelector('#pan-start');
const moveList = document.querySelector('#pan-moves');
const addMove = document.querySelector('#add-move');
const themeButton = document.querySelector('#theme-button');
const themeMenu = document.querySelector('#theme-menu');
const themeChoices = [...document.querySelectorAll('[data-theme-choice]')];
const settingsButton = document.querySelector('#settings-button');
const settingsPanel = document.querySelector('#settings-panel');
const preferencesNotice = document.querySelector('#preferences-notice');
const systemDownloader = document.querySelector('#system-downloader');
const chooseFolder = document.querySelector('#choose-folder');
const resetFolder = document.querySelector('#reset-folder');
const folderName = document.querySelector('#folder-name');
const locationStatus = document.querySelector('#location-status');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');

const authGate = document.querySelector('#auth-gate');
const authForm = document.querySelector('#auth-form');
const authButton = document.querySelector('#google-signin');
const authMessage = document.querySelector('#auth-message');
const recaptchaContainer = document.querySelector('#recaptcha-container');
const accountName = document.querySelector('#account-name');
const accountSignout = document.querySelector('#account-signout');
let recaptchaWidget = null;

function setAuthMessage(value, isError = false) {
  authMessage.textContent = value;
  authMessage.dataset.kind = isError ? 'error' : '';
}

function loadRecaptcha(siteKey) {
  return new Promise((resolve, reject) => {
    if (!siteKey) return resolve();
    if (window.grecaptcha?.render) {
      recaptchaWidget = window.grecaptcha.render(recaptchaContainer, { sitekey: siteKey });
      return resolve();
    }
    window.onFrameDropRecaptchaReady = () => {
      try {
        recaptchaWidget = window.grecaptcha.render(recaptchaContainer, { sitekey: siteKey });
        resolve();
      } catch (error) { reject(error); }
    };
    const script = document.createElement('script');
    script.src = 'https://www.google.com/recaptcha/api.js?onload=onFrameDropRecaptchaReady&render=explicit';
    script.async = true;
    script.defer = true;
    script.onerror = () => reject(new Error('Could not load reCAPTCHA. Check your connection and retry.'));
    document.head.append(script);
  });
}

async function initializeAccountAuth() {
  try {
    const response = await fetch('/api/auth/me', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not check your account.');
    if (!result.enabled) {
      authGate.hidden = false;
      authButton.hidden = true;
      setAuthMessage('Google Sign-In is not configured on this server. Add the Google OAuth variables in Railway.', true);
      return;
    }
    if (!result.user) {
      authGate.hidden = false;
      accountSignout.hidden = true;
      if (new URLSearchParams(location.search).get('auth_error') === 'signin_failed') {
        setAuthMessage('Google sign-in could not be completed. Please try again.', true);
      }
      if (result.recaptchaSiteKey) {
        recaptchaContainer.hidden = false;
        try { await loadRecaptcha(result.recaptchaSiteKey); }
        catch (error) { authButton.disabled = true; setAuthMessage(error.message, true); }
      }
      return;
    }
    authGate.hidden = true;
    accountName.textContent = result.user.name || result.user.email;
    accountName.hidden = false;
    accountSignout.hidden = false;
  } catch (error) {
    authGate.hidden = false;
    authButton.disabled = true;
    setAuthMessage(error.message || 'Could not connect to the sign-in service.', true);
  }
}

authForm.addEventListener('submit', async event => {
  event.preventDefault();
  authButton.disabled = true;
  setAuthMessage('Connecting to Google…');
  try {
    const token = recaptchaWidget === null ? '' : window.grecaptcha.getResponse(recaptchaWidget);
    if (!recaptchaContainer.hidden && !token) throw new Error('Complete the “I’m not a robot” checkbox first.');
    const response = await fetch('/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ recaptchaToken: token }),
      cache: 'no-store'
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not start Google Sign-In.');
    location.assign(result.url);
  } catch (error) {
    setAuthMessage(error.message || 'Could not start Google Sign-In.', true);
    if (recaptchaWidget !== null) window.grecaptcha.reset(recaptchaWidget);
    authButton.disabled = false;
  }
});

accountSignout.addEventListener('click', async () => {
  accountSignout.disabled = true;
  try {
    const response = await fetch('/auth/logout', { method: 'POST', cache: 'no-store' });
    if (!response.ok) throw new Error('Could not sign out.');
    location.assign('/');
  } catch (error) {
    accountSignout.disabled = false;
    setAuthMessage(error.message || 'Could not sign out.', true);
  }
});

void initializeAccountAuth();

const PREFERENCES_KEY = 'framedrop.preferences.v1';
let downloading = false;
let serverDownloading = false;
let historyTimer;
let historyRequest = 0;
const historyRows = new Map();
let saveDirectory;
let lastPanelButton;
let pendingPreview;
let previewTimer;
let previewUrl;
let embeddedYoutubeId;
let editSourceUrl, sourceDuration, nonVideoPost = false;
let serverSupportsEdits, serverSupportsFraming, serverSupportsEditor;
const visualEditor = typeof createKeyframeEditor === 'function'
  ? createKeyframeEditor(updateInputState, clockLabel, sourceTime, estimatedTime) : null;

function preferenceWarning(text, error) {
  preferencesNotice.textContent = text;
  preferencesNotice.hidden = false;
  console.warn(text, error);
}

function loadPreferences() {
  const defaults = { theme: 'system', systemDownloader: true };
  try {
    const stored = localStorage.getItem(PREFERENCES_KEY);
    if (!stored) return defaults;
    const value = JSON.parse(stored);
    if (!value || !['light', 'dark', 'system'].includes(value.theme) || typeof value.systemDownloader !== 'boolean') {
      throw new Error('Invalid saved preferences.');
    }
    return { theme: value.theme, systemDownloader: value.systemDownloader };
  } catch (error) {
    preferenceWarning('Saved preferences could not be read. Defaults are being used for this tab.', error);
    return defaults;
  }
}

const preferences = loadPreferences();

function persistPreferences() {
  try { localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences)); }
  catch (error) {
    preferenceWarning('Preferences work in this tab, but your browser could not save them for next time.', error);
  }
}

function applyTheme() {
  const resolved = preferences.theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : preferences.theme;
  document.documentElement.dataset.theme = resolved;
  document.querySelector('meta[name="theme-color"]').setAttribute('content', resolved === 'dark' ? '#0a0a0a' : '#ffffff');
  document.querySelector('#theme-icon').setAttribute('href', `#icon-${preferences.theme === 'light' ? 'sun' : preferences.theme === 'dark' ? 'moon' : 'system'}`);
  for (const choice of themeChoices) {
    const selected = choice.dataset.themeChoice === preferences.theme;
    choice.setAttribute('aria-checked', String(selected));
    choice.tabIndex = selected ? 0 : -1;
  }
}

function setPanel(panel, button, open, focus = false) {
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle(panel === themeMenu ? 'theme-open' : 'settings-open', open);
  if (open) lastPanelButton = button;
  if (open && focus) {
    const target = panel === themeMenu ? themeChoices.find(choice => choice.dataset.themeChoice === preferences.theme)
      : chooseFolder.disabled ? systemDownloader : chooseFolder;
    target.focus();
  }
}

function closePanels(restoreFocus = false) {
  const focusButton = themeMenu.hidden ? settingsButton : settingsPanel.hidden ? themeButton : lastPanelButton;
  setPanel(themeMenu, themeButton, false);
  setPanel(settingsPanel, settingsButton, false);
  if (restoreFocus) focusButton?.focus();
}

themeButton.addEventListener('click', () => setPanel(themeMenu, themeButton, themeMenu.hidden, true));
settingsButton.addEventListener('click', () => setPanel(settingsPanel, settingsButton, settingsPanel.hidden, true));
themeButton.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    setPanel(themeMenu, themeButton, true, true);
  }
});
for (const choice of themeChoices) {
  choice.addEventListener('click', () => {
    preferences.theme = choice.dataset.themeChoice;
    applyTheme();
    persistPreferences();
    setPanel(themeMenu, themeButton, false);
    themeButton.focus();
  });
}
themeMenu.addEventListener('keydown', event => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = themeChoices.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? themeChoices.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + themeChoices.length) % themeChoices.length;
  themeChoices.forEach((choice, position) => { choice.tabIndex = position === next ? 0 : -1; });
  themeChoices[next].focus();
});
document.addEventListener('click', event => {
  if (![themeButton, themeMenu, settingsButton, settingsPanel].some(element => element.contains(event.target))) closePanels();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && (!themeMenu.hidden || !settingsPanel.hidden)) {
    event.preventDefault();
    closePanels(true);
  }
});
systemTheme.addEventListener('change', () => {
  if (preferences.theme === 'system') applyTheme();
});
applyTheme();
document.querySelector('#app-version').textContent = `Version ${document.querySelector('meta[name="application-version"]').content}`;

function updateSaveLocation() {
  systemDownloader.checked = preferences.systemDownloader;
  folderName.textContent = saveDirectory
    ? `${saveDirectory.name}${preferences.systemDownloader ? ' (browser mode active)' : ''}`
    : 'Browser downloads';
  document.querySelector('#downloader-help').textContent = preferences.systemDownloader
    ? 'Start browser downloads automatically.'
    : saveDirectory ? 'Save directly to your selected folder.' : 'Show a file link; you start the download.';
  resetFolder.hidden = !saveDirectory;
}

function directoryPreference(mode, action) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('framedrop', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('directories');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Folder storage is blocked by another tab.'));
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('directories', mode);
      let result;
      transaction.oncomplete = () => { database.close(); resolve(result); };
      transaction.onabort = transaction.onerror = () => {
        database.close();
        reject(transaction.error || new Error('Could not access saved folder preferences.'));
      };
      try {
        const operation = action(transaction.objectStore('directories'));
        operation.onsuccess = () => { result = operation.result; };
      } catch (error) {
        transaction.abort();
        database.close();
        reject(error);
      }
    };
  });
}

async function restoreSavedDirectory() {
  chooseFolder.disabled = true;
  try {
    if (typeof globalThis.showDirectoryPicker !== 'function') {
      locationStatus.textContent = 'Folder selection is unavailable here. Your browser manages the save location.';
      return;
    }
    const directory = await directoryPreference('readonly', store => store.get('downloads'));
    if (directory && directory.kind !== 'directory') throw new Error('The saved location is not a folder.');
    saveDirectory = directory;
  } catch (error) {
    preferenceWarning('The saved folder could not be restored. Choose it again in Settings.', error);
  } finally {
    chooseFolder.disabled = false;
    updateSaveLocation();
  }
}

const directoryReady = restoreSavedDirectory();
systemDownloader.addEventListener('change', () => {
  preferences.systemDownloader = systemDownloader.checked;
  persistPreferences();
  updateSaveLocation();
});
chooseFolder.addEventListener('click', async () => {
  if (typeof globalThis.showDirectoryPicker !== 'function') {
    locationStatus.textContent = 'Use your browser’s download settings to change the save location. Folder selection is not supported in this browser.';
    document.querySelector('#help').open = true;
    return;
  }
  chooseFolder.disabled = true;
  try {
    saveDirectory = await globalThis.showDirectoryPicker({ id: 'framedrop-downloads', mode: 'readwrite' });
    preferences.systemDownloader = false;
    persistPreferences();
    updateSaveLocation();
    locationStatus.textContent = `Selected "${saveDirectory.name}". Files will be saved here with system downloading off.`;
    try { await directoryPreference('readwrite', store => store.put(saveDirectory, 'downloads')); }
    catch (error) {
      preferenceWarning('The folder works in this tab, but could not be remembered for next time.', error);
    }
  } catch (error) {
    locationStatus.textContent = error.name === 'AbortError'
      ? 'Folder selection cancelled. Your location is unchanged.'
      : `Could not select the folder: ${error.message}`;
  } finally { chooseFolder.disabled = false; }
});
resetFolder.addEventListener('click', async () => {
  resetFolder.disabled = true;
  try {
    await directoryPreference('readwrite', store => store.delete('downloads'));
    saveDirectory = undefined;
    preferences.systemDownloader = true;
    persistPreferences();
    updateSaveLocation();
    locationStatus.textContent = 'Your browser will manage the download location.';
  } catch (error) {
    locationStatus.textContent = `Could not forget the saved folder: ${error.message}`;
  } finally { resetFolder.disabled = false; }
});

// Keep supported URL shapes aligned with parseMediaLink in server.js.
function youtubeVideoId(value) {
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be'].includes(url.hostname)) return null;
  const id = url.hostname.endsWith('youtu.be') ? /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
    : url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function isSupportedMediaUrl(value) {
  if (!value || value.length > 2048) return false;
  let url;
  try { url = new URL(value.trim()); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (['instagram.com', 'www.instagram.com'].includes(url.hostname)) {
    return /^\/share\/(?:(p|reels?)\/)?[A-Za-z0-9_-]{1,32}\/?$/.test(url.pathname)
      || /^\/(?:[A-Za-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/[A-Za-z0-9_-]{1,32}\/?$/.test(url.pathname);
  }
  return Boolean(youtubeVideoId(value));
}

function setYoutubeEmbed(value) {
  const id = youtubeVideoId(value);
  youtubeEmbed.hidden = !id;
  if (!id) {
    youtubeEmbed.replaceChildren();
    embeddedYoutubeId = undefined;
    return;
  }
  if (id === embeddedYoutubeId) return;
  const frame = document.createElement('iframe');
  frame.src = `https://www.youtube-nocookie.com/embed/${id}`;
  frame.title = 'YouTube video player';
  frame.loading = 'lazy';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
  frame.allowFullscreen = true;
  youtubeEmbed.replaceChildren(frame);
  embeddedYoutubeId = id;
}

function sourceTime(value) {
  const text = value.trim();
  if (!/^(?:\d{1,8}|(?:\d{1,6}:)?\d{1,6}:[0-5]\d)(?:\.\d{1,3})?$/.test(text)) return NaN;
  const parts = text.split(':').map(Number);
  if (parts.length === 3 && parts[1] >= 60) return NaN;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return seconds < 1e9 ? Math.round(seconds * 1000) / 1000 : NaN;
}

function clockLabel(seconds) {
  const millis = Math.round(seconds * 1000);
  const whole = Math.floor(millis / 1000);
  const fraction = millis % 1000;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}` +
    (fraction ? `.${String(fraction).padStart(3, '0').replace(/0+$/, '')}` : '');
}

function showPosition(input, caption) {
  const suffix = { 0: ' · Left / top', 50: ' · Center', 100: ' · Right / bottom' }[input.value] || '';
  caption.textContent = `${input.value}%${suffix}`;
  input.setAttribute('aria-valuetext', caption.textContent);
}

function numberMoves() {
  [...moveList.children].forEach((row, i) => {
    row.querySelector('legend').textContent = `Move ${i + 1}`;
    row.querySelector('.remove-move').setAttribute('aria-label', `Remove move ${i + 1}`);
  });
}

function appendMove(focus) {
  const row = document.querySelector('#move-template').content.firstElementChild.cloneNode(true);
  const previous = moveList.lastElementChild;
  const start = row.querySelector('.move-start');
  const position = row.querySelector('.move-position');
  start.value = previous?.querySelector('.move-end').value || (durationMode.value === 'clip' ? clipStart.value : '0:00');
  const from = previous?.querySelector('.move-position').value ?? panStart.value;
  position.value = Number(from) === 50 ? '0' : '50';
  const display = () => showPosition(position, row.querySelector('.move-value'));
  position.addEventListener('input', display);
  display();
  row.querySelector('.remove-move').addEventListener('click', () => {
    const next = row.nextElementSibling;
    row.remove();
    numberMoves();
    updateInputState();
    (next?.querySelector('.move-start') || addMove).focus();
  });
  moveList.append(row);
  numberMoves();
  updateInputState();
  if (focus) start.focus();
}

addMove.addEventListener('click', () => appendMove(true));
moveList.addEventListener('input', updateInputState);
panStart.addEventListener('input', () => showPosition(panStart, document.querySelector('#pan-start-value')));
framingMode.addEventListener('change', () => {
  if (framingMode.value === 'timed' && !moveList.childElementCount) appendMove(false);
  else updateInputState();
});

function baseEdits() {
  const edits = {};
  if (nonVideoPost && (ratioChoice.value || durationMode.value === 'clip')) {
    return { error: 'This is a photo or carousel. Choose Original and Full video to download it.', field: ratioChoice };
  }
  if (ratioChoice.value) {
    const ratio = ratioChoice.value === 'custom' ? customRatio.value.trim() : ratioChoice.value;
    if (!/^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(ratio)) {
      return { error: 'Enter two whole numbers from 1 to 9999, separated by a colon (for example, 4:3).', field: customRatio };
    }
    edits.aspectRatio = ratio;
  }
  if (durationMode.value === 'clip') {
    const start = sourceTime(clipStart.value), end = sourceTime(clipEnd.value);
    if (!Number.isFinite(start)) return { error: 'Enter a start time, such as 0:15.', field: clipStart };
    if (!Number.isFinite(end) || end <= start) return { error: 'Enter an end time after the start.', field: clipEnd };
    if (sourceDuration && end >= sourceDuration + 1) return { error: `End must be within the source (about ${clockLabel(sourceDuration)}).`, field: clipEnd };
    edits.clip = { start, end };
  }
  if ((edits.aspectRatio || edits.clip) && !serverSupportsEdits) {
    return { error: serverSupportsEdits === false ? 'Restart the FrameDrop server to enable video exports.' :
      'Checking export support. If this persists, select Refresh under Downloads.', field: ratioChoice };
  }
  return { edits };
}

function selectedEdits(base = baseEdits()) {
  if (base.error) return base;
  const { edits } = base;
  if (edits.aspectRatio && framingMode.value) {
    if (!serverSupportsFraming) return { error: 'Restart the FrameDrop server to enable manual framing.', field: framingMode };
    if (framingMode.value === 'keyframes') {
      if (!serverSupportsEditor || !visualEditor) return { error: 'Restart FrameDrop and refresh the page to use the video editor.', field: framingMode };
      const selection = visualEditor.selection();
      if (!selection) return { error: 'Open the video editor to set your framing.', field: document.querySelector('#editor-open') };
      Object.assign(edits, selection);
    } else if (framingMode.value === 'center') edits.framing = { mode: 'center' };
    else {
      if (!moveList.childElementCount) return { error: 'Add a move, or choose Center to keep the crop still.', field: addMove };
      const moves = [];
      let earliest = edits.clip?.start || 0;
      for (const row of moveList.children) {
        const from = row.querySelector('.move-start'), until = row.querySelector('.move-end');
        const start = sourceTime(from.value), end = sourceTime(until.value);
        const label = `Move ${moves.length + 1}`;
        if (!Number.isFinite(start) || start < earliest) {
          return { error: `${label}: start at or after ${clockLabel(earliest)}. Moves cannot overlap.`, field: from };
        }
        if (!Number.isFinite(end) || end <= start) return { error: `${label}: finish after the start time.`, field: until };
        if (edits.clip ? end > edits.clip.end : sourceDuration && end >= sourceDuration + 1) {
          return { error: `${label}: finish within the selected video or clip.`, field: until };
        }
        moves.push({ start, end, position: Number(row.querySelector('.move-position').value) });
        earliest = end;
      }
      edits.framing = { mode: 'timed', startPosition: Number(panStart.value), moves };
    }
  }
  return { edits };
}

function updateInputState() {
  const valid = input.validity.valid && isSupportedMediaUrl(input.value);
  const busy = downloading || serverDownloading;
  const base = baseEdits();
  const visual = Boolean(ratioChoice.value && framingMode.value === 'keyframes');
  document.querySelector('#visual-editor').hidden = !visual;
  visualEditor?.configure(valid && serverSupportsEditor && base.edits?.aspectRatio
    ? { url: input.value.trim(), ...base.edits } : null, visual, busy);
  const { error } = selectedEdits(base);
  const ranged = durationMode.value === 'clip';
  document.querySelector('#clip-fields').hidden = !ranged;
  document.querySelector('#custom-ratio-row').hidden = ratioChoice.value !== 'custom';
  document.querySelector('#framing-row').hidden = !ratioChoice.value;
  document.querySelector('#timed-editor').hidden = !ratioChoice.value || framingMode.value !== 'timed';
  addMove.disabled = moveList.childElementCount >= 32;
  addMove.textContent = addMove.disabled ? '32-move limit reached' : 'Add move';
  videoOptions.disabled = busy;
  videoOptions.hidden = nonVideoPost && !error;
  document.querySelector('#clip-help').textContent = `Use times from the original video, not the preview. Enter seconds, m:ss or h:mm:ss.${sourceDuration ? ` Source length: about ${clockLabel(sourceDuration)}.` : ''}`;
  exportHint.textContent = error || (nonVideoPost ? 'Photos and carousels are saved as posted.' :
    [ratioChoice.value && (framingMode.value === 'center' ? 'The crop stays in the middle.' :
      framingMode.value === 'keyframes' ? 'The export follows your focus keyframes.' :
      framingMode.value === 'timed' ? 'The crop moves only at the times you set.' : 'The crop follows sustained subject movement.'),
      (ratioChoice.value || ranged) && 'Exports as MP4.'].filter(Boolean).join(' '));
  submit.disabled = busy || !valid || Boolean(error);
  clear.disabled = !input.value;
  urlHint.hidden = !input.value || valid;
  input.setAttribute('aria-invalid', String(Boolean(input.value) && !valid));
  form.setAttribute('aria-busy', String(busy));
  submit.classList.toggle('is-busy', busy);
  submitLabel.textContent = busy ? 'Downloading…' : 'Download';
  downloadLoading.hidden = !busy;
}

for (const select of [ratioChoice, durationMode]) select.addEventListener('change', updateInputState);
for (const field of [customRatio, clipStart, clipEnd]) field.addEventListener('input', updateInputState);

function estimatedTime(seconds, finishing = 'Finishing transfer…') {
  if (!Number.isFinite(seconds) || seconds < 0) return 'Estimating time…';
  if (seconds < 1) return finishing;
  if (seconds < 60) return `About ${Math.ceil(seconds)}s left`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `About ${minutes} min left` : `About ${Math.floor(minutes / 60)}h ${minutes % 60}m left`;
}

function renderDownloadHistory(jobs) {
  const ids = new Set(jobs.map(job => job.id));
  for (const [id, entry] of historyRows) {
    if (!ids.has(id)) { entry.row.remove(); historyRows.delete(id); }
  }
  // Insert oldest first so prepend keeps the most recent download at the top.
  for (const job of [...jobs].reverse()) {
    let entry = historyRows.get(job.id);
    if (!entry) {
      const row = document.createElement('li');
      row.className = 'history-item';
      const info = document.createElement('div');
      info.className = 'history-info';
      const source = document.createElement('a');
      source.className = 'history-source';
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      const detail = document.createElement('p');
      detail.className = 'history-detail';
      const cancel = document.createElement('button');
      cancel.className = 'history-cancel';
      cancel.type = 'button';
      cancel.addEventListener('click', () => cancelDownload(job.id, cancel));
      const file = document.createElement('a');
      file.className = 'history-file';
      file.textContent = 'Save file';
      file.href = `/api/download/${encodeURIComponent(job.id)}/file`;
      info.append(source, detail);
      row.append(info, cancel, file);
      historyList.prepend(row);
      entry = { row, source, detail, cancel, file };
      historyRows.set(job.id, entry);
    }
    entry.source.textContent = job.title || job.url;
    entry.source.title = job.url;
    if (isSupportedMediaUrl(job.url)) entry.source.href = job.url;
    else entry.source.removeAttribute('href');
    entry.cancel.hidden = !['queued', 'downloading', 'cancelling'].includes(job.status);
    entry.cancel.disabled = job.status === 'cancelling';
    entry.cancel.textContent = job.status === 'cancelling' ? 'Cancelling…' : 'Cancel';
    entry.cancel.setAttribute('aria-label', `Cancel ${job.title || 'download'}`);
    entry.file.hidden = job.status !== 'ready';
    const time = new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const state = job.status === 'queued' ? 'Starting download…'
      : job.status === 'downloading' ? `${job.progress || 'Preparing download…'} · ${estimatedTime(job.etaSeconds)}`
      : job.status === 'ready' ? 'Ready to save'
      : job.status === 'cancelled' ? 'Cancelled'
      : job.status === 'cancelling' ? 'Cancelling download…'
      : 'Download failed';
    const clip = job.edits?.clip;
    const framing = job.edits?.framing;
    entry.detail.textContent = [time, job.edits?.aspectRatio, framing?.mode === 'center' ? 'Centered' :
      framing?.mode === 'keyframes' ? `Focus keyframes (${framing.points.length})` :
      framing?.mode === 'timed' ? `Timed moves (${framing.moves.length})` : '', clip && `${clockLabel(clip.start)}–${clockLabel(clip.end)}`,
      job.quality && `Quality: ${job.quality}`, state, job.error].filter(Boolean).join(' · ');
  }
  historyEmpty.hidden = jobs.length > 0;
}

async function loadDownloadHistory() {
  const request = ++historyRequest;
  clearTimeout(historyTimer);
  try {
    const response = await fetch('/api/download', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load downloads.');
    if (!Array.isArray(result.jobs)) throw new Error('The server returned an invalid download list.');
    if (request !== historyRequest) return;
    historyNotice.textContent = '';
    serverSupportsEdits = result.videoEdits === true;
    serverSupportsFraming = result.manualFraming === true;
    serverSupportsEditor = result.keyframeEditor === true;
    renderDownloadHistory(result.jobs);
    serverDownloading = result.jobs.some(job => ['queued', 'downloading', 'cancelling'].includes(job.status));
    updateInputState();
  } catch (error) {
    if (request !== historyRequest) return;
    historyNotice.textContent = `Could not refresh downloads: ${error.message} Select Refresh to try again.`;
    console.warn('Download history unavailable:', error);
  } finally {
    if (request === historyRequest && serverDownloading) historyTimer = setTimeout(loadDownloadHistory, 1000);
  }
}

async function cancelDownload(id, button) {
  button.disabled = true;
  try {
    const response = await fetch(`/api/download/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not cancel the download.');
    await loadDownloadHistory();
  } catch (error) {
    historyNotice.textContent = `Could not cancel download: ${error.message}`;
    button.disabled = false;
  }
}

document.querySelector('#refresh-history').addEventListener('click', loadDownloadHistory);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadDownloadHistory(); });
loadDownloadHistory();

function setPreviewLoading(loading) {
  previewLoading.hidden = !loading;
  previewMedia.hidden = loading;
  previewMedia.setAttribute('aria-busy', String(loading));
}

function clearPreviewMedia() {
  setPreviewLoading(false);
  motion.hidden = true;
  sound.hidden = true;
  const video = previewMedia.querySelector('video');
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  previewMedia.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
}

function requestPreview(path, url, signal) {
  return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }), signal });
}

function waitForMedia(target, name, signal, action) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const fail = error => { listeners.abort(); reject(error); };
    target.addEventListener(name, () => { listeners.abort(); resolve(); }, options);
    target.addEventListener('error', () => fail(new Error('Could not decode the preview stream.')), options);
    signal.addEventListener('abort', () => fail(signal.reason), options);
    try { action(); } catch (error) { fail(error); }
  });
}

motion.addEventListener('click', async () => {
  const video = previewMedia.querySelector('video');
  if (!video) return;
  if (!video.paused) { video.pause(); return; }
  try { await video.play(); }
  catch (error) {
    if (video.isConnected) previewStatus.textContent = `Could not play the preview: ${error.message}`;
  }
});

sound.addEventListener('click', () => {
  const video = previewMedia.querySelector('video');
  if (!video || sound.disabled) return;
  video.muted = !video.muted;
});

async function loadPreview(url, signal) {
  if (signal.aborted) return;
  const failed = text => {
    if (signal.aborted) return;
    pendingPreview.abort();
    clearPreviewMedia();
    previewStatus.textContent = text;
    retry.hidden = false;
  };
  try {
    const response = await requestPreview('/api/preview', url, signal);
    if (!response.ok) throw new Error((await response.json()).error || 'Preview unavailable.');
    if (signal.aborted) return;
    previewStatus.textContent = 'Decoding the first frames…';
    const type = response.headers.get('Content-Type');
    const photo = type === 'image/jpeg';
    const hasAudio = response.headers.get('X-Preview-Audio') === '1';
    if (!photo && type !== 'video/mp4') throw new Error('Unrecognized preview format.');
    nonVideoPost = photo || response.headers.get('X-Preview-Carousel') === '1';
    const duration = Number(response.headers.get('X-Source-Duration'));
    sourceDuration = !nonVideoPost && Number.isFinite(duration) && duration > 0 ? duration : undefined;
    updateInputState();
    const item = document.createElement(photo ? 'img' : 'video');
    const caption = response.headers.get('X-Preview-Carousel') === '1' ? 'First carousel item. ' : '';
    if (photo) {
      item.alt = 'Instagram photo preview';
      item.onload = () => {
        if (signal.aborted) return;
        setPreviewLoading(false);
        previewStatus.textContent = `${caption}Photo · ${item.naturalWidth} × ${item.naturalHeight}`;
      };
    } else {
      const audioSupported = Boolean(item.canPlayType('video/mp4; codecs="avc1.64002A, mp4a.40.2"'));
      item.muted = true;
      item.loop = true;
      item.preload = 'auto';
      item.autoplay = !matchMedia('(prefers-reduced-motion: reduce)').matches;
      item.playsInline = true;
      item.disablePictureInPicture = true;
      item.setAttribute('aria-label', 'Looping video preview');
      const updateSound = () => {
        if (signal.aborted) return;
        const label = !hasAudio ? 'No audio available' : !audioSupported
          ? 'Preview audio is not supported in this browser' : item.muted ? 'Unmute preview' : 'Mute preview';
        sound.setAttribute('aria-label', label);
        sound.title = label;
        sound.setAttribute('aria-pressed', String(hasAudio && audioSupported && !item.muted));
        soundIcon.setAttribute('href', hasAudio && audioSupported && !item.muted ? '#icon-volume' : '#icon-volume-off');
        previewStatus.textContent = `${caption}${hasAudio ? item.muted ? 'Muted loop' : 'Loop with sound' : 'Silent loop'} · ${item.videoWidth} × ${item.videoHeight}`;
        if (hasAudio && !audioSupported) previewStatus.textContent += ' · Preview audio is not supported in this browser.';
      };
      item.onvolumechange = updateSound;
      const updateMotion = () => {
        if (!signal.aborted) motion.textContent = item.paused ? 'Play preview' : 'Pause preview';
      };
      item.onplay = item.onpause = updateMotion;
      item.onloadeddata = () => {
        if (signal.aborted) return;
        setPreviewLoading(false);
        sound.disabled = !hasAudio || !audioSupported;
        sound.hidden = false;
        updateSound();
        updateMotion();
        motion.hidden = false;
        if (item.autoplay) {
          item.play().catch(error => {
            if (!signal.aborted) {
              motion.textContent = 'Play preview';
              previewStatus.textContent = `Select Play preview to start. Automatic playback was unavailable: ${error.message}`;
            }
          });
        }
      };
    }
    item.onerror = () => failed('Your browser could not display this preview. You can still try Download.');
    const attach = source => {
      previewUrl = URL.createObjectURL(source);
      item.src = previewUrl;
      previewMedia.replaceChildren(item);
    };
    const codec = hasAudio ? 'video/mp4; codecs="avc1.64002A, mp4a.40.2"' : 'video/mp4; codecs="avc1.64002A"';
    if (!photo && !response.headers.has('Content-Length') && response.body && globalThis.MediaSource?.isTypeSupported(codec)) {
      const source = new MediaSource();
      await waitForMedia(source, 'sourceopen', signal, () => attach(source));
      const buffer = source.addSourceBuffer(codec);
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await waitForMedia(buffer, 'updateend', signal, () => buffer.appendBuffer(value));
      }
      signal.throwIfAborted();
      source.endOfStream();
    } else {
      const blob = await response.blob();
      if (!signal.aborted) attach(blob);
    }
  } catch (error) {
    failed(error.message || 'Could not load the preview.');
  }
}

function schedulePreview(immediate = false) {
  const url = input.value.trim();
  if (url !== editSourceUrl) {
    sourceDuration = undefined;
    nonVideoPost = false;
    if (editSourceUrl) {
      durationMode.value = 'full';
      clipStart.value = '0:00';
      clipEnd.value = '';
      if (framingMode.value === 'timed') framingMode.value = '';
      moveList.replaceChildren();
      panStart.value = '50';
      showPosition(panStart, document.querySelector('#pan-start-value'));
    }
    editSourceUrl = url;
  }
  updateInputState();
  clearTimeout(previewTimer);
  pendingPreview?.abort();
  clearPreviewMedia();
  retry.hidden = true;
  preview.hidden = !url || !input.validity.valid || !isSupportedMediaUrl(url);
  setYoutubeEmbed(preview.hidden ? '' : url);
  if (preview.hidden) return;
  setPreviewLoading(true);
  previewStatus.textContent = 'Preparing preview…';
  pendingPreview = new AbortController();
  const { signal } = pendingPreview;
  if (immediate) return loadPreview(url, signal);
  previewTimer = setTimeout(() => loadPreview(url, signal), 150);
}

input.addEventListener('input', event => schedulePreview(
  ['insertFromPaste', 'insertFromDrop', 'insertReplacementText'].includes(event.inputType) || event.data?.length > 1
));
retry.addEventListener('click', () => schedulePreview(true));
schedulePreview(true);

function message(text, type = '') {
  status.className = `status ${type}`;
  status.textContent = text;
}

paste.addEventListener('click', async () => {
  try {
    input.value = (await navigator.clipboard.readText()).trim();
    input.focus();
    schedulePreview(true);
    message('');
  } catch {
    message('Clipboard access is unavailable. Paste the link into the field manually.', 'error');
  }
});

clear.addEventListener('click', () => {
  input.value = '';
  schedulePreview(true);
  if (!downloading) message('');
  input.focus();
});

async function confirmDirectoryPermission(directory) {
  const options = { mode: 'readwrite' };
  const permission = await directory.queryPermission(options);
  if (permission !== 'granted' && await directory.requestPermission(options) !== 'granted') {
    throw new Error('Folder access was not granted. Choose another folder or turn on Use System Downloader.');
  }
}

function downloadFilename(disposition) {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  const plain = /filename="([^"]+)"/i.exec(disposition);
  const name = encoded ? decodeURIComponent(encoded[1]) : plain?.[1] || 'download';
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 200);
  if (!safe) throw new Error('The server did not provide a usable filename.');
  return safe;
}

async function saveToDirectory(url, directory) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not read the prepared file (${response.status}).`);
  const filename = downloadFilename(response.headers.get('Content-Disposition') || '');
  try {
    await directory.getFileHandle(filename);
  } catch (error) {
    if (error.name !== 'NotFoundError') {
      await response.body?.cancel();
      throw error;
    }
    const file = await directory.getFileHandle(filename, { create: true });
    const writable = await file.createWritable();
    if (response.body) await response.body.pipeTo(writable);
    else {
      try {
        await writable.write(await response.blob());
        await writable.close();
      } catch (writeError) {
        try { await writable.abort(); }
        catch (abortError) { console.warn('Could not abort the file write:', abortError); }
        throw writeError;
      }
    }
    return filename;
  }
  await response.body?.cancel();
  throw new Error(`"${filename}" already exists in this folder. Use the browser download link to avoid overwriting it.`);
}

function appendFileLink(url) {
  const link = document.createElement('a');
  link.href = url;
  link.textContent = 'Download file';
  link.className = 'file-link';
  status.append(' ', link);
  return link;
}

async function deliverDownload(id, destination) {
  const url = `/api/download/${id}/file`;
  if (!destination.systemDownloader && destination.directory) {
    message('Saving the prepared file to your selected folder…', 'working');
    try {
      const filename = await saveToDirectory(url, destination.directory);
      message(`Saved "${filename}" to "${destination.directory.name}".`, 'success');
    } catch (error) {
      message(`The file is ready, but could not be saved to the selected folder: ${error.message} Use Download file to save it with your browser.`, 'error');
    }
    appendFileLink(url);
    return;
  }
  message(destination.systemDownloader
    ? 'Your file is ready. A browser download has been requested.'
    : 'Your file is ready. Select Download file to save it.', 'success');
  const link = appendFileLink(url);
  if (destination.systemDownloader) link.click();
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (downloading || serverDownloading) return;
  if (!input.validity.valid || !isSupportedMediaUrl(input.value)) {
    updateInputState();
    input.focus();
    return;
  }
  const url = input.value.trim();
  const { edits, error, field } = selectedEdits();
  if (error) {
    updateInputState();
    field.focus();
    return;
  }
  downloading = true;
  updateInputState();
  message('Preparing your download. Longer videos and carousels can take a while…', 'working');
  try {
    await directoryReady;
    const destination = { systemDownloader: preferences.systemDownloader, directory: saveDirectory };
    if (!destination.systemDownloader && destination.directory) await confirmDirectoryPermission(destination.directory);
    const response = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, ...edits })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not start the download.');
    await loadDownloadHistory();

    while (true) {
      const progressResponse = await fetch(`/api/download/${result.id}`, { cache: 'no-store' });
      const progress = await progressResponse.json();
      if (!progressResponse.ok || progress.status === 'error') throw new Error(progress.error || 'Download failed.');
      if (progress.status === 'cancelled') {
        message('Download cancelled.');
        break;
      }
      if (progress.status === 'cancelling') message('Cancelling download…', 'working');
      if (progress.status === 'ready') {
        await deliverDownload(result.id, destination);
        break;
      }
      if (progress.status !== 'cancelling' && progress.progress && progress.progress !== status.textContent) message(progress.progress, 'working');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } catch (error) {
    message(error.message || 'Something went wrong. Please try again.', 'error');
  } finally {
    await loadDownloadHistory();
    downloading = false;
    updateInputState();
  }
});
