const $ = (id) => document.getElementById(id);

const form = $('settingsForm');
const fields = {
  remindersEnabled: $('remindersEnabled'),
  focusMinutes: $('focusMinutes'),
  breakSeconds: $('breakSeconds'),
  blinkEnabled: $('blinkEnabled'),
  blinkMinutes: $('blinkMinutes'),
  longerEnabled: $('longerEnabled'),
  longerMinutes: $('longerMinutes'),
  idleEnabled: $('idleEnabled'),
  idleMinutes: $('idleMinutes'),
  quietEnabled: $('quietEnabled'),
  quietStart: $('quietStart'),
  quietEnd: $('quietEnd'),
  soundEnabled: $('soundEnabled'),
};
const saveButton = $('saveButton');
const restoreButton = $('restoreButton');
const saveStatus = $('saveStatus');
const settingsError = $('settingsError');
const notificationStatus = $('notificationStatus');

let appState = null;
let notificationPermission = 'unknown';
let saving = false;

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function setStatus(message, isError = false) {
  saveStatus.textContent = message;
  saveStatus.classList.toggle('is-error', isError);
}

function setSettingsError(message) {
  if (!message) {
    settingsError.hidden = true;
    settingsError.textContent = '';
    return;
  }
  settingsError.textContent = message;
  settingsError.hidden = false;
}

function showNotificationStatus(permission, state) {
  const blocked = permission === 'denied' || Boolean(state?.notificationError);
  if (!blocked) {
    notificationStatus.hidden = true;
    notificationStatus.textContent = '';
    return;
  }
  notificationStatus.hidden = false;
  notificationStatus.classList.add('notice-danger');
  notificationStatus.textContent =
    'Browser notifications are currently blocked. Allow notifications for ' +
    'EyePause in Brave and in your operating system settings. The extension popup ' +
    'will still work for manual breaks.';
}

function updateDependencies() {
  fields.blinkMinutes.disabled = !fields.blinkEnabled.checked;
  fields.longerMinutes.disabled = !fields.longerEnabled.checked;
  fields.idleMinutes.disabled = !fields.idleEnabled.checked;
  fields.quietStart.disabled = !fields.quietEnabled.checked;
  fields.quietEnd.disabled = !fields.quietEnabled.checked;
}

function applySettingsToForm(settings) {
  fields.remindersEnabled.checked = Boolean(settings.remindersEnabled);
  fields.focusMinutes.value = String(settings.focusMinutes);
  fields.breakSeconds.value = String(settings.breakSeconds);
  fields.blinkEnabled.checked = Boolean(settings.blinkEnabled);
  fields.blinkMinutes.value = String(settings.blinkMinutes);
  fields.longerEnabled.checked = Boolean(settings.longerEnabled);
  fields.longerMinutes.value = String(settings.longerMinutes);
  fields.idleEnabled.checked = Boolean(settings.idleEnabled);
  fields.idleMinutes.value = String(settings.idleMinutes);
  fields.quietEnabled.checked = Boolean(settings.quietEnabled);
  fields.quietStart.value = settings.quietStart;
  fields.quietEnd.value = settings.quietEnd;
  fields.soundEnabled.checked = Boolean(settings.soundEnabled);
  updateDependencies();
}

function readSettingsFromForm() {
  return {
    remindersEnabled: fields.remindersEnabled.checked,
    focusMinutes: Number(fields.focusMinutes.value),
    breakSeconds: Number(fields.breakSeconds.value),
    blinkEnabled: fields.blinkEnabled.checked,
    blinkMinutes: Number(fields.blinkMinutes.value),
    longerEnabled: fields.longerEnabled.checked,
    longerMinutes: Number(fields.longerMinutes.value),
    idleEnabled: fields.idleEnabled.checked,
    idleMinutes: Number(fields.idleMinutes.value),
    quietEnabled: fields.quietEnabled.checked,
    quietStart: fields.quietStart.value,
    quietEnd: fields.quietEnd.value,
    soundEnabled: fields.soundEnabled.checked,
  };
}

function clearCustomErrors() {
  for (const field of Object.values(fields)) {
    field.setCustomValidity('');
  }
}

function applyServerErrors(errors) {
  if (!errors || typeof errors !== 'object') return;
  let firstInvalid = null;
  for (const [key, message] of Object.entries(errors)) {
    const field = fields[key];
    if (field && typeof message === 'string') {
      field.setCustomValidity(message);
      if (!firstInvalid) firstInvalid = field;
    }
  }
  if (firstInvalid) {
    firstInvalid.reportValidity();
    firstInvalid.focus();
    return;
  }
  if (typeof errors.form === 'string') {
    setSettingsError(errors.form);
  }
}

function validateBeforeSave() {
  clearCustomErrors();
  setSettingsError('');

  if (!form.checkValidity()) {
    form.reportValidity();
    return false;
  }

  if (
    fields.quietEnabled.checked &&
    fields.quietStart.value === fields.quietEnd.value
  ) {
    fields.quietEnd.setCustomValidity(
      'Quiet hours must start and end at different times.',
    );
    fields.quietEnd.reportValidity();
    fields.quietEnd.focus();
    return false;
  }

  return true;
}

async function refreshFromBackground({ updateForm = true } = {}) {
  try {
    const response = await sendMessage({ type: 'GET_STATE' });
    if (!response?.ok || !response.state) {
      throw new Error(response?.error || 'EyePause did not return its state.');
    }
    appState = response.state;
    notificationPermission = response.notificationsPermission ?? 'unknown';
    if (updateForm) applySettingsToForm(appState.settings);
    showNotificationStatus(notificationPermission, appState);
    setSettingsError('');
    saveButton.disabled = false;
    restoreButton.disabled = false;
    return true;
  } catch (error) {
    console.warn('EyePause settings:', error);
    setSettingsError(
      'EyePause could not load its settings. Reload this page from the extension.',
    );
    saveButton.disabled = true;
    restoreButton.disabled = true;
    return false;
  }
}

async function saveSettings() {
  if (saving || !validateBeforeSave()) return;
  saving = true;
  saveButton.disabled = true;
  saveButton.textContent = 'Saving…';
  setStatus('');

  try {
    const response = await sendMessage({
      type: 'SAVE_SETTINGS',
      settings: readSettingsFromForm(),
    });

    if (!response?.ok) {
      if (response?.errors) applyServerErrors(response.errors);
      setStatus(
        response?.message || response?.error || 'Settings were not saved.',
        true,
      );
      return;
    }

    appState = response.state;
    applySettingsToForm(appState.settings);
    showNotificationStatus(notificationPermission, appState);
    setStatus('Saved.');
    setSettingsError('');
    window.setTimeout(() => {
      if (saveStatus.textContent === 'Saved.') setStatus('');
    }, 4_000);
  } catch (error) {
    console.warn('EyePause settings:', error);
    setStatus('Could not reach EyePause. Reload this page and try again.', true);
  } finally {
    saving = false;
    saveButton.disabled = false;
    saveButton.textContent = 'Save changes';
  }
}

async function restoreDefaults() {
  if (saving) return;
  const proceed = window.confirm(
    'Restore all EyePause settings to their defaults? This does not erase your browser data.',
  );
  if (!proceed) return;

  saving = true;
  saveButton.disabled = true;
  restoreButton.disabled = true;
  setStatus('');

  try {
    const response = await sendMessage({ type: 'RESTORE_DEFAULTS' });
    if (!response?.ok) {
      throw new Error(response?.error || 'Defaults were not restored.');
    }
    appState = response.state;
    applySettingsToForm(appState.settings);
    setStatus('Defaults restored.');
    setSettingsError('');
    await refreshFromBackground({ updateForm: false });
  } catch (error) {
    console.warn('EyePause settings:', error);
    setStatus('Could not restore defaults. Try again.', true);
  } finally {
    saving = false;
    saveButton.disabled = false;
    restoreButton.disabled = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveSettings();
});

form.addEventListener('input', (event) => {
  if (event.target instanceof HTMLElement) {
    event.target.setCustomValidity('');
  }
  setStatus('');
});

for (const key of ['blinkEnabled', 'longerEnabled', 'idleEnabled', 'quietEnabled']) {
  fields[key].addEventListener('change', updateDependencies);
}

restoreButton.addEventListener('click', () => {
  void restoreDefaults();
});

void refreshFromBackground();
