import {
  ALARM_NAME,
  DEFAULT_SETTINGS,
  MIN_IDLE_RESET_MS,
  MISSED_GRACE_MS,
  NOTIFICATION_ID,
  SNOOZE_MS,
  STORAGE_KEY,
  VERSION,
  choosePrompt,
  computeNextWakeAt,
  createInitialState,
  dueTimerKeys,
  enabledTimerKeys,
  freezeTimers,
  getMode,
  markPromptShown,
  minutesFor,
  normalizeState,
  overdueMs,
  quietWindow,
  resetAllTimers,
  resetTimer,
  resumeTimers,
  timerRemaining,
  validateSettings,
} from './scheduler.js';

const TIMER_KEYS = ['main', 'blink', 'longer'];

let stateCache = null;
let persistedJson = null;
let operationQueue = Promise.resolve();

function enqueue(task) {
  const run = operationQueue.then(task, task);
  operationQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function logError(context, error) {
  console.error(`EyePause: ${context}`, error);
}

async function loadState() {
  if (stateCache) return stateCache;
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const raw = stored?.[STORAGE_KEY];
    const now = Date.now();
    if (!raw || typeof raw !== 'object') {
      stateCache = createInitialState(now);
      persistedJson = null;
    } else {
      stateCache = normalizeState(raw, now);
      persistedJson = JSON.stringify(raw);
    }
  } catch (error) {
    logError('could not read local storage', error);
    stateCache = createInitialState();
    persistedJson = null;
  }
  return stateCache;
}

async function persistState(state) {
  const serialized = JSON.stringify(state);
  if (serialized === persistedJson) {
    stateCache = state;
    return false;
  }
  stateCache = state;
  persistedJson = serialized;
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
    return true;
  } catch (error) {
    logError('could not save local storage', error);
    return false;
  }
}

async function queryIdleState(settings) {
  if (!settings.idleEnabled) return null;
  try {
    const threshold = Math.max(15, settings.idleMinutes * 60);
    const value = await chrome.idle.queryState(threshold);
    return value === 'active' ? 'active' : 'idle';
  } catch (error) {
    logError('could not query idle state', error);
    return null;
  }
}

async function notificationPermission() {
  if (!chrome.notifications?.getPermissionLevel) return 'unknown';
  return new Promise((resolve) => {
    try {
      chrome.notifications.getPermissionLevel((level) => {
        if (chrome.runtime.lastError) {
          resolve('unknown');
          return;
        }
        resolve(level === 'granted' || level === 'denied' ? level : 'unknown');
      });
    } catch {
      resolve('unknown');
    }
  });
}

function applyIdleSnapshot(state, snapshot, now) {
  if (snapshot === null || snapshot === undefined || !state.settings.idleEnabled) {
    return state;
  }

  const nowIdle = snapshot !== 'active';
  if (nowIdle && !state.idle) {
    let next = freezeTimers(state, now);
    next = {
      ...next,
      idle: true,
      idleSince: now,
      pending: null,
      snoozeUntil: null,
      snoozeKind: null,
      notificationError: null,
      runningSince: null,
      updatedAt: now,
    };
    return next;
  }

  if (!nowIdle && state.idle) {
    const idleDuration = Math.max(0, now - (state.idleSince ?? now));
    let next = {
      ...state,
      idle: false,
      idleSince: null,
      updatedAt: now,
    };
    const resetThreshold = Math.max(
      MIN_IDLE_RESET_MS,
      state.settings.idleMinutes * 60_000,
    );
    if (idleDuration >= resetThreshold) {
      next = resetAllTimers(next, now);
    }
    return next;
  }

  return state;
}

function settleRunning(state, now) {
  if (getMode(state, now) === 'active' && state.runningSince === null) {
    return { ...state, runningSince: now, updatedAt: now };
  }
  return state;
}

async function syncAlarm(state, now) {
  state = settleRunning(state, now);
  let wakeAt = computeNextWakeAt(state, now);
  if (wakeAt !== null) wakeAt = Math.max(wakeAt, now + 1_000);

  let existing = null;
  try {
    existing = await chrome.alarms.get(ALARM_NAME);
  } catch (error) {
    logError('could not read alarm', error);
  }

  try {
    if (wakeAt === null) {
      if (existing) await chrome.alarms.clear(ALARM_NAME);
      if (state.nextWakeAt !== null) {
        return { ...state, nextWakeAt: null, updatedAt: now };
      }
      return state;
    }

    if (!existing || Math.abs(existing.scheduledTime - wakeAt) > 1_000) {
      await chrome.alarms.create(ALARM_NAME, { when: wakeAt });
      return { ...state, nextWakeAt: wakeAt, updatedAt: now };
    }

    if (state.nextWakeAt !== existing.scheduledTime) {
      return { ...state, nextWakeAt: existing.scheduledTime, updatedAt: now };
    }
  } catch (error) {
    logError('could not schedule alarm', error);
  }

  return state;
}

function setBadge(text) {
  try {
    const result = chrome.action.setBadgeText({ text });
    if (result?.catch) result.catch(() => undefined);
  } catch {
    // Badges are optional polish; scheduling must not depend on them.
  }
}

function setActionTitle(title) {
  try {
    const result = chrome.action.setTitle({ title });
    if (result?.catch) result.catch(() => undefined);
  } catch {
    // Ignore.
  }
}

async function clearNotification() {
  try {
    await chrome.notifications.clear(NOTIFICATION_ID);
  } catch {
    // Notification not present or API unavailable.
  }
}

async function syncChromeUi(state) {
  const pending = Boolean(state.pending);
  const failed = pending && Boolean(state.notificationError);

  setBadge(failed ? '!' : '');
  if (failed) {
    try {
      const result = chrome.action.setBadgeBackgroundColor({ color: '#6f8f7a' });
      if (result?.catch) result.catch(() => undefined);
    } catch {
      // Ignore.
    }
  }

  if (pending) {
    setActionTitle(
      state.pending.kind === 'main'
        ? 'EyePause — break due'
        : 'EyePause — reminder due',
    );
  } else if (state.break) {
    setActionTitle('EyePause — break in progress');
  } else {
    setActionTitle('EyePause');
  }

  // A notification represents a pending prompt only. Clear it as soon as the
  // prompt is consumed so it cannot linger during a break or snooze.
  if (!pending) await clearNotification();
}

function notificationContent(state) {
  const seconds = state.settings.breakSeconds;
  if (state.pending.kind === 'main') {
    return {
      title: 'EyePause — eye break',
      message:
        `Look at something about 6 metres away for ${seconds} seconds. ` +
        'Relax your focus and blink naturally.' +
        (state.pending.alsoLonger
          ? ' A longer screen break is also due when you can manage it.'
          : ''),
      buttons: [{ title: `Start ${seconds}s break` }, { title: 'Snooze 5 min' }],
    };
  }
  if (state.pending.kind === 'longer') {
    return {
      title: 'EyePause — longer break',
      message:
        'Step away from the screen for a few minutes. Stand up, stretch, or look out a window.',
      buttons: [{ title: 'Got it' }, { title: 'Snooze 5 min' }],
    };
  }
  return {
    title: 'EyePause — blink reminder',
    message: 'Blink fully a few times and let your eyes relax.',
    buttons: [{ title: 'Got it' }, { title: 'Snooze 5 min' }],
  };
}

function createNotification(options) {
  return new Promise((resolve) => {
    try {
      chrome.notifications.create(NOTIFICATION_ID, options, (id) => {
        const error = chrome.runtime.lastError;
        if (error || !id) {
          resolve({ ok: false, error: error?.message || 'Notification failed.' });
          return;
        }
        resolve({ ok: true });
      });
    } catch (error) {
      resolve({ ok: false, error: error?.message || 'Notification failed.' });
    }
  });
}

async function showPendingNotification(state) {
  const permission = await notificationPermission();
  if (permission === 'denied') {
    return { ok: false, error: 'blocked' };
  }

  const content = notificationContent(state);
  const result = await createNotification({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: content.title,
    message: content.message,
    buttons: content.buttons,
    priority: 0,
    silent: true,
    requireInteraction: false,
  });

  return result.ok ? { ok: true } : { ok: false, error: 'failed' };
}

function clearPrompt(state, now) {
  if (!state.pending) return state;
  return {
    ...state,
    pending: null,
    notificationError: null,
    updatedAt: now,
  };
}

function startBreakInState(state, now) {
  if (state.break && state.break.endsAt > now) return state;
  const seconds = state.settings.breakSeconds;
  let next = freezeTimers(state, now);
  next = {
    ...next,
    break: {
      startedAt: now,
      endsAt: now + seconds * 1_000,
      durationSeconds: seconds,
    },
    pending: null,
    snoozeUntil: null,
    snoozeKind: null,
    notificationError: null,
    runningSince: null,
    updatedAt: now,
  };
  return next;
}

function finishBreakInState(state, now, completed) {
  if (!state.break) return state;
  let next = {
    ...state,
    break: null,
    runningSince: null,
    pending: null,
    snoozeUntil: null,
    snoozeKind: null,
    notificationError: null,
    timers: {
      ...state.timers,
      main: minutesFor(state.settings, 'main'),
    },
    updatedAt: now,
  };
  next = {
    ...next,
    lastBreakCompletedAt: completed ? now : null,
  };
  return next;
}

function snoozeInState(state, now) {
  if (!state.pending) return state;
  return {
    ...state,
    pending: null,
    snoozeUntil: now + SNOOZE_MS,
    snoozeKind: state.pending.kind,
    notificationError: null,
    runningSince: null,
    updatedAt: now,
  };
}

async function reconcileInternal(reason, options = {}) {
  const now = Date.now();
  let state = normalizeState(await loadState(), now);

  if (options.startup) {
    const staleWake =
      state.nextWakeAt !== null && now - state.nextWakeAt > MISSED_GRACE_MS;
    if (state.pending) {
      // Notifications do not reliably survive a browser restart. Do not turn
      // an old prompt into a badge that cannot be cleared.
      state = { ...state, pending: null, notificationError: null };
    }
    if (state.snoozeUntil !== null && state.snoozeUntil <= now) {
      state = { ...state, snoozeUntil: null, snoozeKind: null };
    }
    if (staleWake) {
      state = resetAllTimers(state, now);
      state = {
        ...state,
        pending: null,
        snoozeUntil: null,
        snoozeKind: null,
      };
    }
    state.updatedAt = now;
  }

  let idleSnapshot = options.idleSnapshot;
  if (idleSnapshot === undefined) {
    idleSnapshot = await queryIdleState(state.settings);
  }
  if (idleSnapshot !== undefined && idleSnapshot !== null) {
    state = applyIdleSnapshot(state, idleSnapshot, now);
  }

  // A break that ended while the worker was asleep is still complete.
  if (state.break && state.break.endsAt <= now) {
    const breakEnd = state.break.endsAt;
    state = freezeTimers(state, now);
    state = {
      ...state,
      break: null,
      runningSince: null,
      timers: {
        ...state.timers,
        main: minutesFor(state.settings, 'main'),
      },
      lastBreakCompletedAt: Math.max(state.lastBreakCompletedAt ?? 0, breakEnd),
      updatedAt: now,
    };
  }

  if (
    state.pending &&
    (!state.settings.remindersEnabled || state.paused || state.break)
  ) {
    state = clearPrompt(state, now);
  }

  let snoozeExpired = false;
  let snoozeWasLate = false;
  let snoozeKind = state.snoozeKind || 'main';
  if (state.snoozeUntil !== null && state.snoozeUntil <= now) {
    snoozeWasLate = now - state.snoozeUntil > MISSED_GRACE_MS;
    snoozeExpired = true;
    state = { ...state, snoozeUntil: null, snoozeKind: null };
    state = resetTimer(state, snoozeKind, now);
    state.updatedAt = now;
  }

  let quiet = quietWindow(state.settings, now);
  let mode = getMode(state, now, quiet);

  if (mode !== 'active') {
    state = freezeTimers(state, now);
  }

  if (mode === 'quiet') {
    // If a countdown hit zero exactly as quiet hours began, restart it after
    // quiet rather than firing the instant quiet ends.
    for (const key of enabledTimerKeys(state.settings)) {
      if (timerRemaining(state, key, now) <= 0) {
        state = resetTimer(state, key, now);
      }
    }
    state = { ...state, runningSince: null };
  }

  if (snoozeExpired) {
    mode = getMode(state, now, quiet);
    if (mode === 'active' && !snoozeWasLate) {
      state = freezeTimers(state, now);
      state = {
        ...state,
        pending: {
          kind: snoozeKind,
          alsoLonger: false,
          shownAt: now,
          notifiedAt: null,
        },
        lastNotifiedAt: now,
        updatedAt: now,
      };
    }
  }

  mode = getMode(state, now, quiet);
  let shouldNotify = false;

  if (mode === 'active') {
    state = resumeTimers(state, now);
    const dueKeys = dueTimerKeys(state, now);

    if (dueKeys.length > 0) {
      const lateKeys = dueKeys.filter(
        (key) => overdueMs(state, key, now) > MISSED_GRACE_MS,
      );

      if (lateKeys.length > 0) {
        // Never turn a long sleep/closure into a queue of reminders. Start the
        // intervals again quietly.
        for (const key of dueKeys) {
          state = resetTimer(state, key, now);
        }
        state.updatedAt = now;
      } else {
        const prompt = choosePrompt(dueKeys);
        if (prompt) {
          state = markPromptShown(state, prompt, dueKeys, now);
          shouldNotify = true;
        }
      }
    }
  }

  mode = getMode(state, now, quiet);
  if (mode === 'pending' && state.pending && !state.pending.notifiedAt) {
    shouldNotify = true;
  }

  if (state.pending && shouldNotify) {
    const result = await showPendingNotification(state);
    if (result.ok) {
      state = {
        ...state,
        pending: { ...state.pending, notifiedAt: Date.now() },
        notificationError: null,
        updatedAt: now,
      };
    } else {
      state = {
        ...state,
        pending: { ...state.pending, notifiedAt: null },
        notificationError: result.error,
        updatedAt: now,
      };
    }
  }

  if (!state.pending && state.notificationError) {
    state = { ...state, notificationError: null, updatedAt: now };
  }

  state = await syncAlarm(state, now);
  await persistState(state);
  await syncChromeUi(state);
  return state;
}

function reconcile(reason, options = {}) {
  return enqueue(() => reconcileInternal(reason, options));
}

function publicView(state, now = Date.now()) {
  const quiet = quietWindow(state.settings, now);
  const mode = getMode(state, now, quiet);
  const remainingMs = {};
  for (const key of TIMER_KEYS) {
    remainingMs[key] = timerRemaining(state, key, now);
  }
  return {
    version: VERSION,
    now,
    settings: state.settings,
    mode,
    paused: state.paused,
    idle: state.idle,
    idleSince: state.idleSince,
    quiet: {
      active: quiet.active,
      endAt: quiet.endAt,
    },
    pending: state.pending,
    break: state.break,
    snoozeUntil: state.snoozeUntil,
    lastBreakCompletedAt: state.lastBreakCompletedAt,
    notificationError: state.notificationError,
    nextWakeAt: state.nextWakeAt,
    remainingMs,
  };
}

async function respondWithState(extra = {}) {
  const state = await loadState();
  return { ok: true, state: publicView(state), ...extra };
}

async function handleCommand(type, payload) {
  return enqueue(async () => {
    const now = Date.now();
    let state = normalizeState(await loadState(), now);
    let responseExtra = {};

    switch (type) {
      case 'START_BREAK': {
        state = startBreakInState(state, now);
        break;
      }
      case 'SKIP_BREAK': {
        if (state.break) state = finishBreakInState(state, now, false);
        break;
      }
      case 'FINISH_BREAK': {
        if (state.break && now + 750 >= state.break.endsAt) {
          state = finishBreakInState(state, now, true);
        }
        break;
      }
      case 'PAUSE': {
        if (!state.paused) {
          let next = freezeTimers(state, now);
          next = clearPrompt(next, now);
          next = {
            ...next,
            paused: true,
            snoozeUntil: null,
            snoozeKind: null,
            notificationError: null,
            runningSince: null,
            updatedAt: now,
          };
          state = next;
        }
        break;
      }
      case 'RESUME': {
        if (state.paused) {
          let next = { ...state, paused: false, updatedAt: now };
          for (const key of enabledTimerKeys(next.settings)) {
            if (timerRemaining(next, key, now) <= 0) {
              next = resetTimer(next, key, now);
            }
          }
          state = next;
        }
        break;
      }
      case 'SNOOZE': {
        state = snoozeInState(state, now);
        break;
      }
      case 'DISMISS': {
        state = clearPrompt(state, now);
        break;
      }
      case 'SAVE_SETTINGS': {
        const { settings, errors } = validateSettings(
          payload?.settings,
          state.settings,
        );
        if (Object.keys(errors).length > 0) {
          return {
            ok: false,
            errors,
            message: 'Check the highlighted settings.',
            state: publicView(state),
          };
        }

        let next = freezeTimers(state, now);
        const previous = next.settings;
        next = { ...next, settings };

        if (
          'focusMinutes' in settings &&
          previous.focusMinutes !== settings.focusMinutes
        ) {
          next = resetTimer(next, 'main', now);
        }
        if (
          previous.blinkEnabled !== settings.blinkEnabled ||
          previous.blinkMinutes !== settings.blinkMinutes
        ) {
          next = resetTimer(next, 'blink', now);
        }
        if (
          previous.longerEnabled !== settings.longerEnabled ||
          previous.longerMinutes !== settings.longerMinutes
        ) {
          next = resetTimer(next, 'longer', now);
        }
        if (!settings.remindersEnabled) {
          next = {
            ...next,
            pending: null,
            snoozeUntil: null,
            snoozeKind: null,
            notificationError: null,
            runningSince: null,
          };
        } else if (!previous.remindersEnabled) {
          next = resetAllTimers(next, now);
        }

        if (!settings.idleEnabled) {
          next = { ...next, idle: false, idleSince: null };
        }
        if (next.pending && next.break) {
          next = clearPrompt(next, now);
        }

        next.updatedAt = now;
        state = next;
        responseExtra = { message: 'Settings saved.' };
        break;
      }
      case 'RESTORE_DEFAULTS': {
        const { settings } = validateSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS);
        let next = freezeTimers(state, now);
        next = {
          ...next,
          settings,
          pending: null,
          snoozeUntil: null,
          snoozeKind: null,
          notificationError: null,
          idle: false,
          idleSince: null,
          updatedAt: now,
        };
        next = resetAllTimers(next, now);
        state = next;
        responseExtra = { message: 'Defaults restored.' };
        break;
      }
      default:
        return { ok: false, error: 'Unknown request.' };
    }

    state.updatedAt = now;
    state = await syncAlarm(state, now);
    await persistState(state);
    await syncChromeUi(state);

    try {
      await chrome.idle.setDetectionInterval(
        Math.max(15, state.settings.idleMinutes * 60),
      );
    } catch {
      // The idle permission may be unavailable in rare embedders.
    }

    return {
      ok: true,
      state: publicView(state),
      ...responseExtra,
    };
  });
}

async function openPopupBestEffort() {
  try {
    if (chrome.action?.openPopup) {
      await chrome.action.openPopup();
    }
  } catch {
    // Older Chromium builds cannot open the popup programmatically. The user
    // can always open it from the toolbar.
  }
}

function isOurMessage(message, sender) {
  return (
    sender?.id === chrome.runtime.id &&
    message &&
    typeof message === 'object' &&
    typeof message.type === 'string'
  );
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isOurMessage(message, sender)) {
    sendResponse({ ok: false, error: 'Unknown request.' });
    return false;
  }

  if (message.type === 'GET_STATE') {
    reconcile('popup-open', { refreshIdle: true })
      .then((state) => {
        if (message.type === 'GET_STATE') {
          return notificationPermission().then((permission) => {
            sendResponse({
              ok: true,
              state: publicView(state),
              notificationsPermission: permission,
            });
          });
        }
        return undefined;
      })
      .catch((error) => {
        logError('could not get state', error);
        sendResponse({ ok: false, error: 'EyePause could not read its state.' });
      });
    return true;
  }

  if (
    ['START_BREAK', 'SKIP_BREAK', 'FINISH_BREAK', 'PAUSE', 'RESUME', 'SNOOZE',
      'DISMISS', 'SAVE_SETTINGS', 'RESTORE_DEFAULTS'].includes(message.type)
  ) {
    handleCommand(message.type, message)
      .then(sendResponse)
      .catch((error) => {
        logError(`command ${message.type} failed`, error);
        sendResponse({ ok: false, error: 'EyePause could not complete that action.' });
      });
    return true;
  }

  sendResponse({ ok: false, error: 'Unknown request.' });
  return false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  reconcile('alarm', { refreshIdle: true }).catch((error) => {
    logError('alarm reconciliation failed', error);
  });
});

chrome.idle.onStateChanged.addListener((idleState) => {
  const snapshot = idleState === 'active' ? 'active' : 'idle';
  reconcile('idle-change', { idleSnapshot: snapshot }).catch((error) => {
    logError('idle reconciliation failed', error);
  });
});

chrome.notifications.onClosed.addListener((notificationId, byUser) => {
  if (notificationId !== NOTIFICATION_ID) return;
  enqueue(async () => {
    const state = await loadState();
    if (!state.pending) return;
    // A notification that timed out or was dismissed must not reappear. The
    // due timer was already restarted when the prompt was created.
    let next = clearPrompt(state, Date.now());
    next = await syncAlarm(next, Date.now());
    await persistState(next);
    await syncChromeUi(next);
  }).catch((error) => {
    logError('notification close failed', error);
  });
});

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId !== NOTIFICATION_ID) return;
  enqueue(async () => {
    const now = Date.now();
    let state = normalizeState(await loadState(), now);
    if (!state.pending) {
      await openPopupBestEffort();
      return;
    }
    if (state.pending.kind === 'main') {
      state = startBreakInState(state, now);
    } else {
      state = clearPrompt(state, now);
    }
    state = await syncAlarm(state, now);
    await persistState(state);
    await syncChromeUi(state);
    await openPopupBestEffort();
  }).catch((error) => {
    logError('notification click failed', error);
  });
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (notificationId !== NOTIFICATION_ID) return;
  enqueue(async () => {
    const now = Date.now();
    let state = normalizeState(await loadState(), now);
    if (!state.pending) return;

    const isMain = state.pending.kind === 'main';
    if (isMain && buttonIndex === 0) {
      state = startBreakInState(state, now);
      state = await syncAlarm(state, now);
      await persistState(state);
      await syncChromeUi(state);
      await openPopupBestEffort();
      return;
    }
    if (isMain && buttonIndex === 1) {
      state = snoozeInState(state, now);
      state = await syncAlarm(state, now);
      await persistState(state);
      await syncChromeUi(state);
      return;
    }
    if (!isMain && buttonIndex === 0) {
      state = clearPrompt(state, now);
    } else if (!isMain && buttonIndex === 1) {
      state = snoozeInState(state, now);
    } else {
      return;
    }
    state = await syncAlarm(state, now);
    await persistState(state);
    await syncChromeUi(state);
  }).catch((error) => {
    logError('notification button failed', error);
  });
});

async function prepareOnStart(kind) {
  const now = Date.now();
  const state = normalizeState(await loadState(), now);
  try {
    await chrome.idle.setDetectionInterval(
      Math.max(15, state.settings.idleMinutes * 60),
    );
  } catch {
    // Ignore; idle detection is optional.
  }
  const reconciled = await reconcile(kind, {
    refreshIdle: true,
    startup: kind === 'startup',
  });
  return reconciled;
}

chrome.runtime.onInstalled.addListener((details) => {
  prepareOnStart(details.reason === 'install' ? 'install' : 'update').catch((error) => {
    logError('installation setup failed', error);
  });
});

chrome.runtime.onStartup.addListener(() => {
  prepareOnStart('startup').catch((error) => {
    logError('browser startup failed', error);
  });
});
