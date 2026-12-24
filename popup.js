import { STORAGE_KEY } from './scheduler.js';

const $ = (id) => document.getElementById(id);

const el = {
  settingsButton: $('settingsButton'),
  globalError: $('globalError'),
  notificationWarning: $('notificationWarning'),
  srStatus: $('srStatus'),
  normalView: $('normalView'),
  dueView: $('dueView'),
  breakView: $('breakView'),
  completeView: $('completeView'),
  statusEyebrow: $('statusEyebrow'),
  normalHeading: $('normalHeading'),
  statusNote: $('statusNote'),
  startButton: $('startButton'),
  pauseButton: $('pauseButton'),
  intervalLabel: $('intervalLabel'),
  dueEyebrow: $('dueEyebrow'),
  dueHeading: $('dueHeading'),
  dueNote: $('dueNote'),
  dueLongerNote: $('dueLongerNote'),
  dueStartButton: $('dueStartButton'),
  snoozeButton: $('snoozeButton'),
  dismissButton: $('dismissButton'),
  dueIntervalLabel: $('dueIntervalLabel'),
  breakHeading: $('breakHeading'),
  countdown: $('countdown'),
  countdownLabel: $('countdownLabel'),
  progress: $('progress'),
  progressFill: $('progressFill'),
  breakNext: $('breakNext'),
  skipButton: $('skipButton'),
  completeHeading: $('completeHeading'),
  completeNext: $('completeNext'),
  completeButton: $('completeButton'),
};

let appState = null;
let notificationsPermission = 'unknown';
let stateReceivedAt = 0;
let tickTimer = null;
let refreshing = false;
let finishingBreak = false;
let actionEpoch = 0;
let dueRefreshRequested = false;
let activeView = null;
let lastRefreshRequest = 0;
let breakChimePending = false;
let audioContext = null;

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

function getAudioContext() {
  if (audioContext) return audioContext;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  try {
    audioContext = new AudioContextClass();
  } catch {
    return null;
  }
  return audioContext;
}

// Prime audio during a user gesture so the context is allowed to play when the
// break finishes 20 seconds later.
function primeChimeAudio() {
  if (appState && !appState.settings.soundEnabled) return;
  const context = getAudioContext();
  if (!context) return;
  if (context.state === 'suspended') {
    context.resume().catch(() => undefined);
  }
}

async function playCompletionChime() {
  if (!appState?.settings?.soundEnabled) return;
  const context = getAudioContext();
  if (!context) return;

  try {
    if (context.state === 'suspended') await context.resume();
    if (context.state !== 'running') return;

    const start = context.currentTime + 0.03;
    const notes = [
      { frequency: 659.25, offset: 0, duration: 0.2, level: 0.055 },
      { frequency: 880, offset: 0.15, duration: 0.3, level: 0.042 },
    ];

    for (const note of notes) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const noteStart = start + note.offset;

      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(note.frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(note.level, noteStart + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + note.duration);

      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(noteStart);
      oscillator.stop(noteStart + note.duration + 0.03);
      oscillator.addEventListener('ended', () => {
        oscillator.disconnect();
        gain.disconnect();
      });
    }
  } catch {
    // Audio is optional; a blocked context must not interrupt completion.
  }
}

function showGlobalError(message) {
  el.globalError.textContent = message;
  el.globalError.hidden = false;
}

function clearGlobalError() {
  el.globalError.hidden = true;
  el.globalError.textContent = '';
}

function stopTicking() {
  if (tickTimer !== null) {
    clearTimeout(tickTimer);
    tickTimer = null;
  }
}

function scheduleTick(delay) {
  stopTicking();
  tickTimer = setTimeout(render, delay);
}

function formatDurationMinutes(milliseconds) {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

function formatClock(timestamp) {
  if (!Number.isFinite(timestamp)) return 'later';
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(timestamp));
  } catch {
    return 'later';
  }
}

function intervalText() {
  if (!appState) return '';
  const { focusMinutes, breakSeconds } = appState.settings;
  if (focusMinutes === 20 && breakSeconds === 20) {
    return '20-20-20 · every 20 min';
  }
  return `${focusMinutes} min focus · ${breakSeconds} s break`;
}

function setView(name) {
  const views = {
    normal: el.normalView,
    due: el.dueView,
    break: el.breakView,
    complete: el.completeView,
  };
  for (const [viewName, view] of Object.entries(views)) {
    view.hidden = viewName !== name;
  }
  const blocked =
    notificationsPermission === 'denied' || Boolean(appState?.notificationError);
  el.notificationWarning.hidden = !blocked || !['normal', 'due'].includes(name);

  if (activeView !== name) {
    if (name === 'due') el.srStatus.textContent = 'An EyePause reminder is due.';
    if (name === 'complete') el.srStatus.textContent = 'Eye break complete.';
    activeView = name;
  }
}

function focusHeading(heading) {
  if (!heading) return;
  requestAnimationFrame(() => {
    try {
      heading.focus({ preventScroll: true });
    } catch {
      // Focus is a progressive enhancement.
    }
  });
}

function remainingActiveMain(now) {
  if (!appState || appState.mode !== 'active') {
    return appState?.remainingMs.main ?? 0;
  }
  const elapsed = Math.max(0, now - stateReceivedAt);
  return Math.max(0, appState.remainingMs.main - elapsed);
}

function renderNormal(now) {
  const { mode, settings } = appState;
  const remaining = remainingActiveMain(now);
  el.intervalLabel.textContent = intervalText();

  el.dueEyebrow.textContent = 'Reminder';
  el.pauseButton.classList.remove('btn-primary');
  el.pauseButton.classList.add('btn-quiet');
  el.startButton.hidden = false;

  if (mode === 'off') {
    el.statusEyebrow.textContent = 'Current status';
    el.normalHeading.textContent = 'Reminders are off';
    el.statusNote.textContent =
      'Turn reminders on in settings. You can still take a guided break now.';
    el.pauseButton.textContent = 'Open settings';
    return;
  }

  if (mode === 'paused') {
    el.statusEyebrow.textContent = 'Current status';
    el.normalHeading.textContent = 'Reminders paused';
    el.statusNote.textContent = `Your timer is paused with ${formatDurationMinutes(
      remaining,
    )} remaining. You can still take a break.`;
    el.pauseButton.textContent = 'Resume reminders';
    el.pauseButton.classList.remove('btn-quiet');
    el.pauseButton.classList.add('btn-primary');
    return;
  }

  if (mode === 'idle') {
    el.statusEyebrow.textContent = 'Current status';
    el.normalHeading.textContent = 'Paused while you are away';
    el.statusNote.textContent =
      'Reminders resume when you return. You can still take a break now.';
    el.pauseButton.textContent = 'Pause reminders';
    return;
  }

  if (mode === 'quiet') {
    el.statusEyebrow.textContent = 'Quiet hours';
    el.normalHeading.textContent = `Quiet until ${formatClock(
      appState.quiet.endAt,
    )}`;
    el.statusNote.textContent =
      'Notifications are held during quiet hours. Reminders restart afterwards.';
    el.pauseButton.textContent = 'Pause reminders';
    return;
  }

  if (mode === 'snoozed') {
    el.statusEyebrow.textContent = 'Current status';
    el.normalHeading.textContent = 'Reminder snoozed';
    el.statusNote.textContent = `It will return in ${formatDurationMinutes(
      Math.max(0, appState.snoozeUntil - now),
    )}. You can also start a break now.`;
    el.pauseButton.textContent = 'Pause reminders';
    return;
  }

  el.statusEyebrow.textContent = 'Current status';
  if (remaining <= 0) {
    el.normalHeading.textContent = 'Break due now';
    el.statusNote.textContent = `Look at something approximately 6 metres away for ${settings.breakSeconds} seconds.`;
  } else if (remaining < 60_000) {
    el.normalHeading.textContent = 'Next break in less than a minute';
    el.statusNote.textContent = `Look away for ${settings.breakSeconds} seconds when it is time.`;
  } else {
    el.normalHeading.textContent = `Next break in ${formatDurationMinutes(
      remaining,
    )}`;
    el.statusNote.textContent = `Look at something about 6 metres away for ${settings.breakSeconds} seconds when it is time.`;
  }
  el.pauseButton.textContent = 'Pause reminders';
}

function renderDue() {
  const { pending, settings } = appState;
  const seconds = settings.breakSeconds;
  el.dueIntervalLabel.textContent = intervalText();

  if (pending.kind === 'longer') {
    el.dueEyebrow.textContent = 'Longer break due';
    el.dueHeading.textContent = 'Time to step away.';
    el.dueNote.textContent =
      'Stand up, stretch, or look out a window for a few minutes.';
  } else if (pending.kind === 'blink') {
    el.dueEyebrow.textContent = 'Blink reminder';
    el.dueHeading.textContent = 'Blink fully a few times.';
    el.dueNote.textContent = 'Let your eyes relax and blink naturally.';
  } else {
    el.dueEyebrow.textContent = 'Break due';
    el.dueHeading.textContent = 'Time for an eye break.';
    el.dueNote.textContent = `Look at something approximately 6 metres away for ${seconds} seconds.`;
  }

  el.dueLongerNote.hidden = !pending.alsoLonger;
  el.dueStartButton.textContent = `Start ${seconds}-second break`;
}

function scheduleNextSecond(remainingMs) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1_000));
  const untilNextSecond = remainingMs - (seconds - 1) * 1_000;
  scheduleTick(Math.max(80, untilNextSecond + 15));
}

function renderBreak(now) {
  const breakData = appState.break;
  const remaining = Math.max(0, breakData.endsAt - now);
  if (remaining <= 0) {
    completeBreakLocally();
    return;
  }

  breakChimePending = true;
  setView('break');
  const totalMs = Math.max(1_000, breakData.durationSeconds * 1_000);
  const seconds = Math.max(1, Math.ceil(remaining / 1_000));
  const elapsed = Math.min(totalMs, totalMs - remaining);

  el.countdown.textContent = String(seconds);
  el.countdownLabel.textContent =
    seconds === 1 ? 'second remaining' : 'seconds remaining';
  el.countdown.setAttribute(
    'aria-label',
    `${seconds} ${seconds === 1 ? 'second' : 'seconds'} remaining`,
  );
  el.progress.setAttribute('aria-valuemax', String(breakData.durationSeconds));
  el.progress.setAttribute(
    'aria-valuenow',
    String(Math.min(breakData.durationSeconds, Math.floor(elapsed / 1_000))),
  );
  el.progressFill.style.width = `${Math.min(100, (elapsed / totalMs) * 100)}%`;

  if (!appState.settings.remindersEnabled) {
    el.breakNext.textContent = 'Reminders are off; this is a manual break.';
  } else if (appState.paused) {
    el.breakNext.textContent = 'Reminders are paused.';
  } else {
    el.breakNext.textContent = `Next break: about ${appState.settings.focusMinutes} minutes after this one.`;
  }

  scheduleNextSecond(remaining);
}

function renderComplete(now) {
  setView('complete');
  const { settings, mode } = appState;
  if (!settings.remindersEnabled) {
    el.completeNext.textContent = 'Reminders are currently off.';
  } else if (mode === 'paused') {
    el.completeNext.textContent = 'Reminders are paused.';
  } else if (mode === 'quiet') {
    el.completeNext.textContent = 'Quiet hours are active.';
  } else if (mode === 'idle') {
    el.completeNext.textContent = 'Reminders resume when you return.';
  } else {
    el.completeNext.textContent = `Next break in about ${settings.focusMinutes} minutes.`;
  }
  el.srStatus.textContent = 'Eye break complete. You are good to continue.';
  void now;
}

async function completeBreakLocally() {
  if (finishingBreak) return;
  finishingBreak = true;
  const epoch = ++actionEpoch;
  stopTicking();
  const now = Date.now();
  const breakEndedAt = appState?.break?.endsAt ?? now;
  const shouldChime =
    breakChimePending && now - breakEndedAt >= 0 && now - breakEndedAt <= 3_000;
  breakChimePending = false;
  appState = {
    ...appState,
    break: null,
    lastBreakCompletedAt: now,
    mode: appState.paused ? 'paused' : 'active',
  };
  stateReceivedAt = now;
  renderComplete(now);
  focusHeading(el.completeHeading);
  if (shouldChime) void playCompletionChime();
  try {
    const response = await sendMessage({ type: 'FINISH_BREAK' });
    if (epoch === actionEpoch && response?.ok && response.state) {
      appState = response.state;
      stateReceivedAt = Date.now();
      render();
    }
  } catch (error) {
    showGlobalError('The break completed, but EyePause could not update its timer.');
    console.warn('EyePause popup:', error);
  } finally {
    finishingBreak = false;
  }
}

function render() {
  stopTicking();
  if (!appState) return;
  if (!appState.break) breakChimePending = false;
  const now = Date.now();

  if (appState.break) {
    if (appState.break.endsAt > now) {
      renderBreak(now);
    } else {
      completeBreakLocally();
    }
    return;
  }

  if (appState.pending) {
    setView('due');
    renderDue();
    return;
  }

  if (
    appState.lastBreakCompletedAt &&
    now - appState.lastBreakCompletedAt < 120_000
  ) {
    renderComplete(now);
    return;
  }

  setView('normal');
  renderNormal(now);

  const mode = appState.mode;
  if (mode === 'active') {
    const remaining = remainingActiveMain(now);
    if (remaining <= 0 && !dueRefreshRequested) {
      dueRefreshRequested = true;
      refresh({ quiet: true });
      return;
    }
    scheduleTick(1_000);
  } else if (mode === 'snoozed') {
    scheduleTick(1_000);
  } else if (mode === 'quiet') {
    scheduleTick(30_000);
  }
}

async function refresh({ quiet = false } = {}) {
  if (refreshing) return;
  const now = Date.now();
  if (quiet && now - lastRefreshRequest < 1_000) return;
  lastRefreshRequest = now;
  refreshing = true;
  try {
    const response = await sendMessage({ type: 'GET_STATE' });
    if (!response?.ok || !response.state) {
      throw new Error(response?.error || 'EyePause did not return its state.');
    }
    appState = response.state;
    notificationsPermission = response.notificationsPermission ?? 'unknown';
    stateReceivedAt = Date.now();
    dueRefreshRequested = false;
    clearGlobalError();
    render();
  } catch (error) {
    console.warn('EyePause popup:', error);
    showGlobalError(
      'EyePause could not read its state. Close and reopen the popup.',
    );
  } finally {
    refreshing = false;
  }
}

async function runCommand(type, extra = {}, { focus = null } = {}) {
  clearGlobalError();
  const epoch = ++actionEpoch;
  try {
    const response = await sendMessage({ type, ...extra });
    if (!response?.ok) {
      throw new Error(response?.message || response?.error || 'Command failed.');
    }
    if (epoch !== actionEpoch) return response;
    appState = response.state;
    stateReceivedAt = Date.now();
    dueRefreshRequested = false;
    render();
    if (focus) focusHeading(focus);
    return response;
  } catch (error) {
    console.warn('EyePause popup:', error);
    showGlobalError('EyePause could not complete that action. Try again.');
    return null;
  }
}

async function openSettings() {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    console.warn('EyePause popup:', error);
    showGlobalError('Could not open settings from this popup.');
    return;
  }
  window.close();
}

el.startButton.addEventListener('click', () => {
  void runCommand('START_BREAK', {}, { focus: el.breakHeading });
});

el.dueStartButton.addEventListener('click', () => {
  void runCommand('START_BREAK', {}, { focus: el.breakHeading });
});

el.pauseButton.addEventListener('click', () => {
  if (!appState) return;
  if (appState.mode === 'off') {
    void openSettings();
    return;
  }
  const type = appState.paused ? 'RESUME' : 'PAUSE';
  void runCommand(type);
});

el.snoozeButton.addEventListener('click', () => {
  void runCommand('SNOOZE');
});

el.dismissButton.addEventListener('click', () => {
  void runCommand('DISMISS');
});

el.skipButton.addEventListener('click', () => {
  void runCommand('SKIP_BREAK');
});

el.completeButton.addEventListener('click', () => {
  window.close();
});

el.settingsButton.addEventListener('click', () => {
  void openSettings();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
  setTimeout(() => {
    void refresh({ quiet: true });
  }, 80);
});

for (const eventName of ['pointerdown', 'keydown']) {
  document.addEventListener(eventName, primeChimeAudio, {
    once: true,
    capture: true,
  });
}

await refresh();

if (appState?.settings?.soundEnabled) primeChimeAudio();
