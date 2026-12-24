// Pure scheduling rules for EyePause. No browser APIs live in this file so the
// logic can be exercised with Node's built-in test runner as well as in Brave.

export const VERSION = 1;
export const STORAGE_KEY = 'eyepause.state';
export const ALARM_NAME = 'eyepause.schedule';
export const NOTIFICATION_ID = 'eyepause.reminder';
export const MISSED_GRACE_MS = 5 * 60 * 1000;
export const MIN_IDLE_RESET_MS = 5 * 60 * 1000;
export const SNOOZE_MS = 5 * 60 * 1000;

export const DEFAULT_SETTINGS = Object.freeze({
  remindersEnabled: true,
  focusMinutes: 20,
  breakSeconds: 20,
  blinkEnabled: false,
  blinkMinutes: 5,
  longerEnabled: false,
  longerMinutes: 60,
  quietEnabled: false,
  quietStart: '22:00',
  quietEnd: '08:00',
  idleEnabled: true,
  idleMinutes: 5,
  soundEnabled: true,
});

export const LIMITS = Object.freeze({
  focusMinutes: { min: 5, max: 120 },
  breakSeconds: { min: 5, max: 120 },
  blinkMinutes: { min: 1, max: 60 },
  longerMinutes: { min: 15, max: 240 },
  idleMinutes: { min: 1, max: 60 },
});

const BOOLEAN_KEYS = [
  'remindersEnabled',
  'blinkEnabled',
  'longerEnabled',
  'quietEnabled',
  'idleEnabled',
  'soundEnabled',
];

const NUMBER_KEYS = [
  'focusMinutes',
  'breakSeconds',
  'blinkMinutes',
  'longerMinutes',
  'idleMinutes',
];

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const VALID_KINDS = new Set(['main', 'blink', 'longer']);

const clampInteger = (value, min, max, fallback) => {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};

export function minutesFor(settings, key) {
  switch (key) {
    case 'main':
      return settings.focusMinutes * 60_000;
    case 'blink':
      return settings.blinkMinutes * 60_000;
    case 'longer':
      return settings.longerMinutes * 60_000;
    default:
      throw new Error(`Unknown timer: ${key}`);
  }
}

export function enabledTimerKeys(settings) {
  const keys = ['main'];
  if (settings.blinkEnabled) keys.push('blink');
  if (settings.longerEnabled) keys.push('longer');
  return keys;
}

export function parseTime(value) {
  if (typeof value !== 'string') return null;
  const match = TIME_PATTERN.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatTime(value) {
  const minutes = parseTime(value);
  if (minutes === null) return '—';
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(
    minutes % 60,
  ).padStart(2, '0')}`;
}

function dateAtMinutes(now, minutes, dayOffset = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + dayOffset);
  date.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return date.getTime();
}

/**
 * Local-time quiet window. Returns the end timestamp only while quiet is
 * active. A window with equal start and end is treated as invalid/off.
 */
export function quietWindow(settings, now = Date.now()) {
  if (!settings.quietEnabled) {
    return { active: false, startAt: null, endAt: null };
  }
  const startMinutes = parseTime(settings.quietStart);
  const endMinutes = parseTime(settings.quietEnd);
  if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) {
    return { active: false, startAt: null, endAt: null };
  }

  const date = new Date(now);
  const currentMinutes = date.getHours() * 60 + date.getMinutes();

  if (startMinutes < endMinutes) {
    if (currentMinutes >= startMinutes && currentMinutes < endMinutes) {
      return {
        active: true,
        startAt: dateAtMinutes(now, startMinutes),
        endAt: dateAtMinutes(now, endMinutes),
      };
    }
    return { active: false, startAt: null, endAt: null };
  }

  if (currentMinutes >= startMinutes) {
    return {
      active: true,
      startAt: dateAtMinutes(now, startMinutes),
      endAt: dateAtMinutes(now, endMinutes, 1),
    };
  }
  if (currentMinutes < endMinutes) {
    return {
      active: true,
      startAt: dateAtMinutes(now, startMinutes, -1),
      endAt: dateAtMinutes(now, endMinutes),
    };
  }
  return { active: false, startAt: null, endAt: null };
}

export function getMode(state, now = Date.now(), quiet = null) {
  if (state.break && state.break.endsAt > now) return 'break';
  if (!state.settings.remindersEnabled) return 'off';
  if (state.paused) return 'paused';
  if (state.pending) return 'pending';
  const window = quiet ?? quietWindow(state.settings, now);
  if (window.active) return 'quiet';
  if (state.snoozeUntil && state.snoozeUntil > now) return 'snoozed';
  if (state.settings.idleEnabled && state.idle) return 'idle';
  return 'active';
}

export function timerRemaining(state, key, now = Date.now()) {
  const stored = state.timers?.[key];
  if (!Number.isFinite(stored) || stored < 0) return minutesFor(state.settings, key);
  if (state.runningSince === null || state.runningSince === undefined) {
    return Math.max(0, stored);
  }
  const elapsed = Math.max(0, now - state.runningSince);
  return Math.max(0, stored - elapsed);
}

export function freezeTimers(state, now = Date.now()) {
  if (state.runningSince === null || state.runningSince === undefined) return state;
  const timers = { ...state.timers };
  for (const key of ['main', 'blink', 'longer']) {
    timers[key] = timerRemaining(state, key, now);
  }
  return { ...state, timers, runningSince: null };
}

export function resumeTimers(state, now = Date.now()) {
  if (state.runningSince !== null && state.runningSince !== undefined) return state;
  return { ...state, runningSince: now };
}

export function resetTimer(state, key, now = Date.now()) {
  const frozen = freezeTimers(state, now);
  return {
    ...frozen,
    timers: {
      ...frozen.timers,
      [key]: minutesFor(state.settings, key),
    },
    updatedAt: now,
  };
}

export function resetAllTimers(state, now = Date.now()) {
  const frozen = freezeTimers(state, now);
  return {
    ...frozen,
    timers: {
      main: minutesFor(state.settings, 'main'),
      blink: minutesFor(state.settings, 'blink'),
      longer: minutesFor(state.settings, 'longer'),
    },
    updatedAt: now,
  };
}

/**
 * Approximate how long a running timer has been overdue. A paused timer has
 * no overdue value because it is not consuming active time.
 */
export function overdueMs(state, key, now = Date.now()) {
  if (state.runningSince === null || state.runningSince === undefined) return 0;
  const timer = state.timers?.[key];
  if (!Number.isFinite(timer)) return 0;
  const elapsed = Math.max(0, now - state.runningSince);
  return Math.max(0, elapsed - timer);
}

export function dueTimerKeys(state, now = Date.now()) {
  if (getMode(state, now) !== 'active') return [];
  return enabledTimerKeys(state.settings).filter(
    (key) => timerRemaining(state, key, now) <= 0,
  );
}

/**
 * At most one prompt is shown. Main focus breaks win, then longer breaks,
 * then blink reminders. Longer/blink timers that are also due are folded into
 * the same prompt rather than queued for a second notification.
 */
export function choosePrompt(dueKeys) {
  const has = (key) => dueKeys.includes(key);
  if (has('main')) return { kind: 'main', alsoLonger: has('longer') };
  if (has('longer')) return { kind: 'longer', alsoLonger: false };
  if (has('blink')) return { kind: 'blink', alsoLonger: false };
  return null;
}

/**
 * Resets every timer that was due, then records the pending prompt. Timers
 * are frozen by the caller while the prompt is shown. This guarantees the
 * same due moment is never notified twice.
 */
export function markPromptShown(state, prompt, dueKeys, now = Date.now()) {
  let next = freezeTimers(state, now);
  const timers = { ...next.timers };
  for (const key of dueKeys) {
    timers[key] = minutesFor(state.settings, key);
  }
  // A combined main + longer prompt acknowledges both timers.
  if (prompt.kind === 'main' && prompt.alsoLonger) {
    timers.longer = minutesFor(state.settings, 'longer');
  }
  next = {
    ...next,
    timers,
    pending: {
      kind: prompt.kind,
      alsoLonger: Boolean(prompt.alsoLonger),
      shownAt: now,
      notifiedAt: null,
    },
    lastNotifiedAt: now,
    notificationError: null,
    updatedAt: now,
  };
  return next;
}

export function computeNextWakeAt(state, now = Date.now()) {
  const mode = getMode(state, now);
  if (mode === 'break') return Math.max(now + 500, state.break.endsAt);
  if (mode === 'snoozed') return Math.max(now + 500, state.snoozeUntil);
  if (mode === 'quiet') {
    const window = quietWindow(state.settings, now);
    return window.active ? Math.max(now + 500, window.endAt) : null;
  }
  if (mode !== 'active') return null;

  const keys = enabledTimerKeys(state.settings);
  let earliest = Infinity;
  for (const key of keys) {
    earliest = Math.min(earliest, timerRemaining(state, key, now));
  }
  if (!Number.isFinite(earliest)) return null;
  return Math.max(now + 1_000, now + earliest);
}

export function validateSettings(input, base = DEFAULT_SETTINGS) {
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { settings: { ...base }, errors: { form: 'Settings payload is invalid.' } };
  }

  const settings = { ...base };
  for (const key of BOOLEAN_KEYS) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') {
        errors[key] = 'Expected true or false.';
      } else {
        settings[key] = input[key];
      }
    }
  }

  for (const key of NUMBER_KEYS) {
    if (!(key in input)) continue;
    const raw = input[key];
    const number = typeof raw === 'number' ? raw : Number(raw);
    const { min, max } = LIMITS[key];
    if (!Number.isInteger(number) || number < min || number > max) {
      errors[key] = `Enter a whole number from ${min} to ${max}.`;
    } else {
      settings[key] = number;
    }
  }

  for (const key of ['quietStart', 'quietEnd']) {
    if (!(key in input)) continue;
    if (parseTime(input[key]) === null) {
      errors[key] = 'Enter a 24-hour time (HH:MM).';
    } else {
      settings[key] = input[key];
    }
  }

  if (
    settings.quietEnabled &&
    parseTime(settings.quietStart) === parseTime(settings.quietEnd)
  ) {
    errors.quietEnd = 'Quiet hours must start and end at different times.';
  }

  return { settings, errors };
}

export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const settings = { ...DEFAULT_SETTINGS };

  for (const key of BOOLEAN_KEYS) {
    if (typeof source[key] === 'boolean') settings[key] = source[key];
  }
  for (const key of NUMBER_KEYS) {
    const { min, max } = LIMITS[key];
    settings[key] = clampInteger(source[key], min, max, DEFAULT_SETTINGS[key]);
  }
  for (const key of ['quietStart', 'quietEnd']) {
    settings[key] = parseTime(source[key]) === null ? DEFAULT_SETTINGS[key] : source[key];
  }
  if (settings.quietEnabled && settings.quietStart === settings.quietEnd) {
    // A zero-length quiet window is meaningless; keep the user's times but
    // fail safe by disabling it rather than suppressing reminders forever.
    settings.quietEnabled = false;
  }
  return settings;
}

function safeRemaining(value, interval) {
  if (!Number.isFinite(value) || value < 0) return interval;
  return Math.min(value, interval);
}

function safeTimestamp(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function createInitialState(now = Date.now()) {
  const settings = { ...DEFAULT_SETTINGS };
  return {
    version: VERSION,
    settings,
    paused: false,
    idle: false,
    idleSince: null,
    runningSince: now,
    timers: {
      main: minutesFor(settings, 'main'),
      blink: minutesFor(settings, 'blink'),
      longer: minutesFor(settings, 'longer'),
    },
    pending: null,
    snoozeUntil: null,
    snoozeKind: null,
    break: null,
    lastBreakCompletedAt: null,
    lastNotifiedAt: null,
    notificationError: null,
    nextWakeAt: null,
    updatedAt: now,
  };
}

export function normalizeState(raw, now = Date.now()) {
  const settings = normalizeSettings(raw?.settings);
  const base = createInitialState(now);
  const source = raw && typeof raw === 'object' ? raw : {};

  let pending = null;
  if (source.pending && VALID_KINDS.has(source.pending.kind)) {
    pending = {
      kind: source.pending.kind,
      alsoLonger: Boolean(source.pending.alsoLonger),
      shownAt: safeTimestamp(source.pending.shownAt) ?? now,
      notifiedAt: safeTimestamp(source.pending.notifiedAt),
    };
  }
  if (!settings.remindersEnabled) pending = null;

  let breakState = null;
  if (
    source.break &&
    Number.isFinite(source.break.startedAt) &&
    Number.isFinite(source.break.endsAt) &&
    source.break.endsAt > source.break.startedAt
  ) {
    breakState = {
      startedAt: source.break.startedAt,
      endsAt: source.break.endsAt,
      durationSeconds: clampInteger(source.break.durationSeconds, 1, 3_600, 20),
    };
  }

  let runningSince = safeTimestamp(source.runningSince);
  if (runningSince !== null && runningSince > now) runningSince = now;

  return {
    ...base,
    settings,
    paused: Boolean(source.paused),
    idle: settings.idleEnabled ? Boolean(source.idle) : false,
    idleSince: settings.idleEnabled ? safeTimestamp(source.idleSince) : null,
    runningSince,
    timers: {
      main: safeRemaining(source.timers?.main, minutesFor(settings, 'main')),
      blink: safeRemaining(source.timers?.blink, minutesFor(settings, 'blink')),
      longer: safeRemaining(source.timers?.longer, minutesFor(settings, 'longer')),
    },
    pending,
    snoozeUntil: safeTimestamp(source.snoozeUntil),
    snoozeKind: VALID_KINDS.has(source.snoozeKind) ? source.snoozeKind : null,
    break: breakState,
    lastBreakCompletedAt: safeTimestamp(source.lastBreakCompletedAt),
    lastNotifiedAt: safeTimestamp(source.lastNotifiedAt),
    notificationError:
      typeof source.notificationError === 'string' && source.notificationError
        ? source.notificationError.slice(0, 120)
        : null,
    nextWakeAt: safeTimestamp(source.nextWakeAt),
    updatedAt: safeTimestamp(source.updatedAt) ?? now,
  };
}

export function formatMinutes(milliseconds) {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
