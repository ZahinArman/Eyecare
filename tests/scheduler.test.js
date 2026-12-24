import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MISSED_GRACE_MS,
  choosePrompt,
  computeNextWakeAt,
  createInitialState,
  dueTimerKeys,
  freezeTimers,
  getMode,
  markPromptShown,
  minutesFor,
  normalizeState,
  overdueMs,
  quietWindow,
  resetAllTimers,
  resumeTimers,
  timerRemaining,
  validateSettings,
} from '../scheduler.js';

const at = (hour, minute = 0, second = 0) =>
  new Date(2026, 0, 15, hour, minute, second, 0).getTime();

function stateAt(now = at(12)) {
  return createInitialState(now);
}

test('defaults are conservative and complete', () => {
  const state = stateAt();
  assert.equal(state.settings.remindersEnabled, true);
  assert.equal(state.settings.focusMinutes, 20);
  assert.equal(state.settings.breakSeconds, 20);
  assert.equal(state.settings.blinkEnabled, false);
  assert.equal(state.settings.longerEnabled, false);
  assert.equal(state.settings.idleEnabled, true);
  assert.equal(state.settings.quietEnabled, false);
  assert.equal(state.settings.soundEnabled, true);
  assert.equal(state.pending, null);
  assert.equal(state.break, null);
});

test('settings validation rejects out-of-range and malformed values', () => {
  const tooSmall = validateSettings({ focusMinutes: 4 });
  assert.ok(tooSmall.errors.focusMinutes);
  assert.equal(tooSmall.settings.focusMinutes, 20);

  const tooLarge = validateSettings({ breakSeconds: 121 });
  assert.ok(tooLarge.errors.breakSeconds);

  const badTime = validateSettings({ quietStart: '25:00' });
  assert.ok(badTime.errors.quietStart);

  const equalQuiet = validateSettings({
    quietEnabled: true,
    quietStart: '22:00',
    quietEnd: '22:00',
  });
  assert.ok(equalQuiet.errors.quietEnd);

  const partial = validateSettings({ blinkEnabled: true });
  assert.equal(partial.settings.blinkEnabled, true);
  assert.equal(partial.settings.focusMinutes, 20);
  assert.deepEqual(partial.errors, {});

  const numericString = validateSettings({ focusMinutes: '25' });
  assert.equal(numericString.errors.focusMinutes, undefined);
  assert.equal(numericString.settings.focusMinutes, 25);

  const badSound = validateSettings({ soundEnabled: 'yes' });
  assert.ok(badSound.errors.soundEnabled);
  assert.equal(badSound.settings.soundEnabled, true);
});

test('quiet windows work overnight and during the day', () => {
  const settings = {
    ...stateAt().settings,
    quietEnabled: true,
    quietStart: '22:00',
    quietEnd: '08:00',
  };

  const late = quietWindow(settings, at(23, 30));
  assert.equal(late.active, true);
  assert.equal(new Date(late.endAt).getHours(), 8);
  assert.equal(new Date(late.endAt).getDate(), 16);

  const early = quietWindow(settings, at(7, 30));
  assert.equal(early.active, true);
  assert.equal(new Date(early.endAt).getDate(), 15);

  assert.equal(quietWindow(settings, at(12)).active, false);

  const daytime = {
    ...settings,
    quietStart: '09:00',
    quietEnd: '17:00',
  };
  const during = quietWindow(daytime, at(10));
  assert.equal(during.active, true);
  assert.equal(new Date(during.endAt).getHours(), 17);
  assert.equal(quietWindow(daytime, at(18)).active, false);

  assert.equal(
    quietWindow({ ...settings, quietEnabled: false }, at(23)).active,
    false,
  );
});

test('mode priority gives manual breaks and pending prompts precedence', () => {
  const now = at(12);
  const state = stateAt(now);
  assert.equal(getMode(state, now), 'active');

  state.paused = true;
  assert.equal(getMode(state, now), 'paused');
  state.paused = false;

  state.settings.remindersEnabled = false;
  assert.equal(getMode(state, now), 'off');
  state.settings.remindersEnabled = true;

  state.pending = { kind: 'main', alsoLonger: false, shownAt: now, notifiedAt: now };
  assert.equal(getMode(state, now), 'pending');
  state.pending = null;

  state.snoozeUntil = now + 60_000;
  assert.equal(getMode(state, now), 'snoozed');
  state.snoozeUntil = null;

  state.idle = true;
  assert.equal(getMode(state, now), 'idle');
  state.idle = false;

  state.break = { startedAt: now, endsAt: now + 20_000, durationSeconds: 20 };
  state.settings.remindersEnabled = false;
  assert.equal(getMode(state, now), 'break');
  assert.equal(getMode(state, now + 21_000), 'off');
});

test('quiet mode is reported and derives a quiet end', () => {
  const now = at(23, 15);
  const state = stateAt(now);
  state.settings.quietEnabled = true;
  state.settings.quietStart = '22:00';
  state.settings.quietEnd = '08:00';
  const window = quietWindow(state.settings, now);
  assert.equal(getMode(state, now), 'quiet');
  assert.equal(computeNextWakeAt(state, now), window.endAt);
});

test('timers freeze and resume without losing remaining time', () => {
  const now = at(12);
  const state = createInitialState(now - 5 * 60_000);
  assert.equal(timerRemaining(state, 'main', now), 15 * 60_000);

  const frozen = freezeTimers(state, now);
  assert.equal(frozen.runningSince, null);
  assert.equal(frozen.timers.main, 15 * 60_000);
  assert.equal(timerRemaining(frozen, 'main', now + 60 * 60_000), 15 * 60_000);

  const resumed = resumeTimers(frozen, now + 60_000);
  assert.equal(timerRemaining(resumed, 'main', now + 2 * 60_000), 14 * 60_000);
});

test('due timers and overdue time are calculated correctly', () => {
  const now = at(12);
  const state = createInitialState(now - 10 * 60_000);
  state.timers.main = 5 * 60_000;
  assert.deepEqual(dueTimerKeys(state, now), ['main']);
  assert.equal(overdueMs(state, 'main', now), 5 * 60_000);
  assert.ok(MISSED_GRACE_MS === 5 * 60_000);

  state.runningSince = now - 11 * 60_000;
  assert.equal(overdueMs(state, 'main', now), 6 * 60_000);
});

test('one prompt is chosen and all due timers are reset', () => {
  assert.deepEqual(choosePrompt(['main', 'longer', 'blink']), {
    kind: 'main',
    alsoLonger: true,
  });
  assert.deepEqual(choosePrompt(['longer', 'blink']), {
    kind: 'longer',
    alsoLonger: false,
  });
  assert.deepEqual(choosePrompt(['blink']), {
    kind: 'blink',
    alsoLonger: false,
  });
  assert.equal(choosePrompt([]), null);

  const now = at(12);
  const state = createInitialState(now);
  state.settings.blinkEnabled = true;
  state.settings.longerEnabled = true;
  state.runningSince = now - 20 * 60_000;
  state.timers.main = 0;
  state.timers.blink = 0;

  const prompt = choosePrompt(['main', 'blink']);
  const shown = markPromptShown(state, prompt, ['main', 'blink'], now);
  assert.equal(shown.pending.kind, 'main');
  assert.equal(shown.runningSince, null);
  assert.equal(shown.timers.main, minutesFor(shown.settings, 'main'));
  assert.equal(shown.timers.blink, minutesFor(shown.settings, 'blink'));
  assert.deepEqual(dueTimerKeys(shown, now), []);
});

test('a long-overdue timer is distinguishable for missed-alarm handling', () => {
  const now = at(12);
  const state = createInitialState(now - 45 * 60_000);
  state.timers.main = 20 * 60_000;
  assert.ok(overdueMs(state, 'main', now) > MISSED_GRACE_MS);
});

test('next alarm uses the earliest enabled timer, break, snooze or quiet', () => {
  const now = at(12);
  let state = stateAt(now);
  assert.equal(computeNextWakeAt(state, now), now + 20 * 60_000);

  state.settings.blinkEnabled = true;
  assert.equal(computeNextWakeAt(state, now), now + 5 * 60_000);

  state.settings.blinkEnabled = false;
  state.pending = { kind: 'main', alsoLonger: false, shownAt: now, notifiedAt: now };
  assert.equal(computeNextWakeAt(state, now), null);

  state.pending = null;
  state.paused = true;
  assert.equal(computeNextWakeAt(state, now), null);

  state.paused = false;
  state.snoozeUntil = now + 90_000;
  assert.equal(computeNextWakeAt(state, now), now + 90_000);

  state.snoozeUntil = null;
  state.break = { startedAt: now, endsAt: now + 20_000, durationSeconds: 20 };
  assert.equal(computeNextWakeAt(state, now), now + 20_000);
});

test('old or malformed storage is normalized safely', () => {
  const now = at(12);
  const state = normalizeState(
    {
      settings: {
        focusMinutes: 999,
        blinkMinutes: 0,
        quietEnabled: true,
        quietStart: '22:00',
        quietEnd: '22:00',
      },
      timers: { main: -5, blink: 'bad' },
      pending: { kind: 'unknown' },
      runningSince: now + 60_000,
      snoozeUntil: 'soon',
      idle: true,
    },
    now,
  );

  assert.equal(state.settings.focusMinutes, 120);
  assert.equal(state.settings.blinkMinutes, 1);
  assert.equal(state.settings.quietEnabled, false);
  assert.equal(state.timers.main, minutesFor(state.settings, 'main'));
  assert.equal(state.timers.blink, minutesFor(state.settings, 'blink'));
  assert.equal(state.pending, null);
  assert.equal(state.runningSince, now);
  assert.equal(state.snoozeUntil, null);
  assert.equal(state.settings.soundEnabled, true);
});

test('disabled reminders remove a pending prompt during normalization', () => {
  const now = at(12);
  const state = normalizeState(
    {
      settings: { remindersEnabled: false },
      pending: { kind: 'main', shownAt: now },
    },
    now,
  );
  assert.equal(state.pending, null);
  assert.equal(getMode(state, now), 'off');
});

test('resetting all timers starts a fresh cycle', () => {
  const now = at(12);
  let state = createInitialState(now - 15 * 60_000);
  state = resetAllTimers(state, now);
  assert.equal(state.runningSince, null);
  assert.equal(timerRemaining(state, 'main', now), 20 * 60_000);
  assert.equal(timerRemaining(state, 'blink', now), 5 * 60_000);
  assert.equal(timerRemaining(state, 'longer', now), 60 * 60_000);
});
