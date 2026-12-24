# EyePause

A quiet, local-only 20-20-20 eye-break reminder for Brave.

EyePause lives in the toolbar. Every 20 minutes of active computer use it
suggests looking at something about 6 metres away for 20 seconds. A small
guided countdown is available from the popup, so the reminder does not need an
intrusive website overlay.

- Manifest V3, plain HTML/CSS/JavaScript
- No build step, dependencies, accounts, remote assets, or network requests
- No host permissions, content scripts, or page injection
- Soft completion chime, synthesized locally (no audio files)
- Dark-first interface with a light theme that follows the system setting

> EyePause is a habit reminder, not a medical device. It does not prevent,
> diagnose, or treat eye conditions. If you have eye pain, persistent strain,
> or changes in vision, consult a qualified professional.

## Install in Brave

The extension is an unpacked folder, not a store package. Keep the project
folder in a stable location (this copy is at `D:\Eyecare`). Moving or deleting
the folder later will break the installed extension.

1. Open Brave and go to `brave://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked**.
4. Select the folder that contains `manifest.json` — `D:\Eyecare` for this copy.
5. EyePause appears in the list. Open the Extensions (puzzle-piece) menu and
   pin EyePause to the toolbar.
6. Click the EyePause icon to open the popup. Click the gear icon to open
   settings.

If EyePause does not appear after loading, reload `brave://extensions` once and
check that the folder path still exists. Unpacked extensions stay installed
until you remove them, but they do not auto-update.

### Allow notifications

EyePause requests the `notifications` permission when it is installed. The
operating system can still block delivery:

- **Windows:** Settings → System → Notifications → make sure Brave is allowed.
  Check Focus Assist / Do Not Disturb as well.
- **macOS:** System Settings → Notifications → Brave → allow notifications.
- **Brave:** `brave://settings/content/notifications` should not block Brave
  itself.

If EyePause cannot create the notification, the reminder stays available in the
popup, a warning is shown, and a small `!` badge appears on the toolbar icon.
The extension does not require notifications to be useful.

## Use

- **Popup:** shows the next break, the remaining time, and buttons for a manual
  break and pause/resume.
- **Guided break:** start it from the popup or a notification. The countdown is
  driven by a saved end time, so closing and reopening the popup does not
  restart it.
- **Completion chime:** a quiet two-note tone plays when a guided break
  finishes. It is generated with Web Audio in the popup, so there is no audio
  file or download. It is on by default and can be turned off under
  **Settings → Completion chime**. The sound plays while the popup remains
  open; if the popup closes, the break still completes and the visual state is
  saved, but the audio context is gone.
- **Snooze:** postpones the current prompt for 5 minutes. One snooze per prompt.
- **Dismiss / notification close:** clears the current prompt without starting a
  break. The interval has already restarted, so the same prompt is not repeated.
- **Pause:** freezes the remaining interval. Resume continues from the frozen
  value (a timer that reached zero while paused restarts at its full interval).
- **Settings:** change the focus interval, break length, optional blink and
  longer-break reminders, idle handling, and quiet hours. **Restore defaults**
  returns every setting to its conservative default.

Defaults: 20-minute focus, 20-second break, completion chime on, blink and
longer-break reminders off, idle pause on (5-minute threshold), quiet hours off
(22:00–08:00 when enabled).

## How scheduling works

EyePause deliberately avoids a permanent background timer or continuous
polling. It stores a small state object in `chrome.storage.local` and uses a
single one-shot alarm named `eyepause.schedule`.

### State model

- Three remaining-duration timers: `main`, `blink`, and `longer`.
- `runningSince` marks the last moment active time started accumulating.
  Remaining time is `timer - (now - runningSince)`.
- Timers are **frozen** whenever prompts should not fire: pause, idle, quiet
  hours, a pending prompt, a snooze, or a guided break.
- After every state change, EyePause recomputes the earliest moment it needs to
  wake: the next enabled timer, the end of a break, the end of a snooze, or the
  end of quiet hours. It creates or replaces the one alarm with that time.
- A single fixed alarm name means scheduling cannot accidentally accumulate
  duplicate alarms. Only `background.js` creates alarms.

### Wake-up and reconciliation

When an alarm fires, the popup opens, idle changes, or a notification is used,
the service worker reconciles persisted state with the current time:

1. Normalise malformed or older stored state.
2. Query Brave's system idle state when idle handling is enabled.
3. Finish an expired guided break.
4. Handle an expired snooze.
5. Freeze or resume timers according to the current mode.
6. If one or more timers are due, show **one** prompt. Priority is the main eye
   break, then a longer break, then a blink reminder. Due timers are reset at
   the same time, so the same moment cannot be notified twice.
7. Create the notification once per pending prompt (`notifiedAt` acts as a
   duplicate guard), update the badge/title, persist, and schedule the next
   alarm.

If an alarm is **more than 5 minutes late** — for example after sleep, a closed
browser, or a suspended laptop — EyePause resets the overdue timers silently
instead of producing a queue of stale reminders. A prompt that was pending when
the browser restarted is dropped rather than turned into a badge that cannot be
cleared.

### Idle behaviour

`chrome.idle` reports system-wide input inactivity. It is a coarse, private
signal: EyePause never sees keystrokes, page contents, or window titles.

- After the configured inactivity threshold, reminders pause and timers freeze.
- On return, the countdown continues.
- If the absence lasted at least the larger of 5 minutes and the idle threshold,
  all intervals restart from the beginning.

One consequence: passively watching a video without input can be treated as
idle, even though you are still looking at a screen. Disable **Pause while
away** if that does not suit you.

### Quiet hours

Quiet hours use local computer time and support windows that cross midnight.
While quiet hours are active, no prompts are shown and no notification is
created. The alarm is scheduled for the end of the window. A timer that reached
zero at the start of quiet hours is restarted rather than fired the instant
quiet hours end. Timezone changes and daylight-saving shifts move the local
window with the computer clock; EyePause does not keep a separate timezone.

### Notification behaviour

- A notification is created once per prompt and is silent.
- Clicking the notification starts a break (main prompt) or dismisses the prompt
  (blink/longer prompt), and attempts to open the popup.
- Notification buttons offer **Start break / Snooze** or **Got it / Snooze**.
- Closing or dismissing the notification clears the prompt.
- The notification is cleared when the prompt is consumed, so it does not
  linger during a break or snooze.
- If creation fails, the pending prompt stays available in the popup, a warning
  is shown, and the toolbar badge becomes `!`. Operating-system suppression
  after successful creation may not be detectable by the extension.

## Permissions

The manifest requests exactly four permissions and no host permissions:

| Permission | Why it is needed |
| --- | --- |
| `alarms` | Schedule a single wake-up instead of keeping a background timer alive. |
| `storage` | Save settings and scheduling state locally on this device. |
| `notifications` | Show an optional desktop reminder when a prompt is due. |
| `idle` | Ask Brave whether the system has been idle, so reminders pause while away. |

There are no `host_permissions`, `content_scripts`, `web_accessible_resources`,
`externally_connectable`, `tabs`, `scripting`, or `webNavigation` entries.
EyePause does not read pages, inject scripts, track websites, or transmit data.
It uses no network APIs, and the source contains no remote URLs. The static
check enforces these constraints.

## Brave notes

- Load unpacked extensions from `brave://extensions`; there is no store listing.
- Pin the extension from Brave's Extensions menu to keep it visible.
- Brave Shields do not interfere because EyePause never touches websites.
- Notification appearance and suppression are controlled by Brave and the
  operating system, not by EyePause. Fullscreen apps, Focus Assist, and Do Not
  Disturb can hide reminders.
- Settings and state are local to the current Brave profile. They are not
  synced to other profiles, devices, or browsers.
- Private windows share the same reminder schedule as normal windows; EyePause
  does not track windows or sites.
- Unpacked extensions do not update themselves. See **Updating** below.

## Limitations

- **The browser must be running.** Alarms do not fire while Brave is closed.
  EyePause reconciles when Brave next runs, and deliberately suppresses prompts
  that are more than 5 minutes late.
- **Sleep and suspension interrupt timing.** A sleeping computer cannot deliver
  a reminder. EyePause restarts intervals quietly after a long gap instead of
  flooding the user with missed prompts.
- **Alarm timing is not exact.** Chromium may delay alarms for power or load
  reasons, and enforces a minimum alarm granularity (about 30 seconds in current
  builds). The 20-second guided countdown is driven by the popup and a persisted
  end time; if the popup is closed, an expired break is reconciled at the next
  wake-up, which may be slightly late.
- **Notification delivery is outside the extension's control.** OS-level Do Not
  Disturb, notification permissions, and fullscreen modes can suppress it. The
  popup remains a fallback.
- **Idle detection is an approximation.** It uses system input inactivity, not
  gaze or screen activity.
- **One prompt at a time.** Simultaneously due timers are folded into a single
  prompt rather than queued.
- **Snooze is fixed at 5 minutes** and is not configurable.
- **The completion chime is tied to the open popup.** Brave closes extension
  popups when they lose focus, which also tears down their audio context. Start
  the break, look away without clicking elsewhere, and the chime will play at
  the end. If the popup closes, the break still completes and the state is
  saved, but the completion is silent. Reliable background audio would require
  an offscreen document and an additional permission, which this build avoids.
- **No sync, export, or import.** State lives in the extension's local storage.
  Removing the extension or clearing its data removes settings and history.
- **No website blocking, camera use, eye tracking, or diagnostics.** This is a
  habit reminder, not a clinical tool.
- **Tested on one configuration.** This build was exercised with Brave
  155.1.97.59 on Windows using a headless automated run. Other Brave versions,
  operating systems, DPI settings, and notification environments may differ.

## Testing and verification

There are three distinct levels of verification. They are not interchangeable.

Local prerequisites: Node 22 or newer for the tests (the smoke test uses the
built-in `fetch` and `WebSocket`; development used Node 24). No `npm install`
is needed because there are no dependencies. On Windows, use `npm.cmd` if
PowerShell blocks `npm.ps1` under its execution policy. The extension itself
runs directly from this folder.

### Static checks

```powershell
npm.cmd run check
```

Verifies the MV3 manifest, exact permission surface, absence of host
permissions/content scripts/remote resources, local asset references, PNG icon
dimensions, popup/settings element IDs, and forbidden APIs (remote fetches,
`eval`, `setInterval`/`setTimeout` in the service worker, and so on).

**Result:** passed. No host permissions or network access found.

### Unit tests

```powershell
npm.cmd test
```

Runs 13 Node tests against the pure scheduling module, covering defaults,
validation, quiet windows (including overnight), mode priority, timer freezing,
overdue calculation, prompt selection/reset, missed-alarm detection, next-alarm
calculation, malformed-state normalisation, disabled reminders, and reset
behaviour.

**Result:** 13/13 passing.

### Automated Brave smoke test

```powershell
npm.cmd run test:brave
```

Launches a temporary headless Brave profile, loads this folder as an unpacked
extension, and drives the popup/settings pages over the Chrome DevTools
Protocol. It checks:

- the extension installs and its service worker starts;
- the manifest reports exactly `alarms`, `idle`, `notifications`, `storage`,
  with no origins;
- an initial reminder alarm exists at roughly the expected time;
- the completion-chime setting is present and defaults to on;
- the popup renders at 376px without horizontal overflow or excessive height;
- pause/resume updates both the UI and persisted state;
- a guided break starts, persists its countdown across popup closure, and
  completes;
- the completion path synthesizes the chime's two tones (audibility is not
  checked in headless mode);
- terminating the service worker (the headless equivalent of Chromium
  suspending it) followed by a popup open re-reads an overdue state and creates
  a prompt;
- snooze clears the prompt and saves a 5-minute wake-up;
- quiet hours suppress a prompt and report the correct mode;
- restore-defaults and the settings page work;
- no console errors or network requests are observed in the monitored contexts.

**Result:** passed. The actual appearance and interaction of operating-system
notifications were **not** verified in headless mode; notification permission,
pending state, and popup fallback were checked. The completion-chime setting and
default were checked, and the completion path was verified to synthesize its two
tones, but the audio output itself was not audibly verified in a headless
browser and must be confirmed with the manual checklist. The smoke test captures
screenshots in a temporary artifacts folder (set
`KEEP_EYEPAUSE_TEST_PROFILE=1` to retain the profile and screenshots).
Automated assertions cover popup width, overflow, and view state; a pixel-level
visual review of those screenshots is still worth doing on the target display.

### Manual checklist

Use short intervals for a quick pass (for example 5 minutes / 5 seconds), then
restore the 20/20 defaults.

1. Load the extension, pin it, and open the popup.
2. Confirm the next-break countdown and footer (`20-20-20 · every 20 min`).
3. Change settings, save, close and reopen the popup, and confirm persistence.
4. Wait for a prompt. Confirm the OS notification and the popup's due view.
5. Start a break; close and reopen the popup mid-break; confirm the countdown
   continues, then completes and plays the soft chime (speakers on, **Completion
   chime** enabled). Turn the chime off and confirm the break completes silently;
   turn it back on.
6. Snooze a prompt and confirm it returns after about 5 minutes.
7. Pause and resume; confirm the remaining time is preserved.
8. Enable quiet hours over the current time; confirm “Quiet until …” and no
   notification. Restore defaults afterwards.
9. Enable idle pause with a 1-minute threshold; wait, return, and confirm the
   away/resume behaviour.
10. Block Brave notifications at the OS level and confirm the in-popup warning
    and `!` badge appear while the popup still works.
11. Leave Brave closed for more than 5 minutes; reopen and confirm there is no
    flood of missed reminders.
12. Inspect the service worker console from `brave://extensions` for errors and
    confirm the popup makes no network requests in its DevTools Network panel.

## Updating

Unpacked extensions are updated by replacing the files and reloading them.

1. Stop editing the currently loaded copy. Back up any local changes.
2. Replace the files in the loaded folder (`D:\Eyecare`) with the new version.
3. Open `brave://extensions`, find EyePause, and click the **Reload** icon on
   its card.
4. Open the popup once to wake the service worker and confirm the status.
5. For a release, bump `version` in both `manifest.json` and `package.json` —
   the static check requires them to match — and update the README if behaviour
   changed.
6. Run `npm.cmd run verify` and, when Brave is available,
   `npm.cmd run test:brave`.

If the extension was removed and re-added, its local storage may have been
cleared; reconfigure settings. Keep the folder path stable between updates.

## Maintenance guide

### File map

| File | Responsibility |
| --- | --- |
| `manifest.json` | MV3 entry points, icons, options page, four permissions. |
| `scheduler.js` | Pure rules: defaults, validation, quiet windows, timers, modes, prompt selection, next wake time, state normalisation. Shared by the worker and Node tests. |
| `background.js` | Service worker: storage, one alarm, idle/notification events, message commands, reconciliation, badge/title, persistence. |
| `popup.html` / `popup.css` / `popup.js` | Compact status, due, guided-break, and completion views; countdown ticks and the synthesized completion chime run only while the popup is open. |
| `settings.html` / `settings.css` / `settings.js` | Settings form, input validation, save, restore defaults, notification warning. |
| `theme.css` | Dark/light design tokens, buttons, focus rings, reduced-motion support. |
| `icons/` | 16, 32, 48, and 128 px PNG icons. |
| `scripts/check-extension.js` | Static manifest/security/asset checks. |
| `scripts/brave-smoke-test.js` | Headless Brave install and interaction test over CDP. |
| `tests/scheduler.test.js` | 13 unit tests for the pure scheduler. |
| `package.json` | Local scripts only; no runtime dependencies. |

### Common changes

- **Change default intervals or limits:** edit `DEFAULT_SETTINGS` and `LIMITS`
  in `scheduler.js`. Keep the `min`/`max` attributes in `settings.html` in sync,
  and update/add tests. The settings validator is authoritative.
- **Change snooze or missed-alarm grace:** edit `SNOOZE_MS` or
  `MISSED_GRACE_MS` in `scheduler.js`. Update the popup/notification copy if the
  displayed snooze duration changes.
- **Add a reminder kind:** extend the timer keys, `enabledTimerKeys`,
  `minutesFor`, normalisation, the notification content, and the settings UI.
  Add tests for priority and reset behaviour. Keep prompt selection
  deterministic.
- **Change styling:** use the tokens in `theme.css`. Preserve visible
  `:focus-visible` outlines, AA text contrast, and the reduced-motion rule.
  Keep the popup near 376px wide.
- **Change the completion chime:** the two-note tone is synthesized in
  `popup.js` (`playCompletionChime`), so there is no audio asset to manage.
  Keep it short and low-gain; test with speakers/headphones at a normal system
  volume. The `soundEnabled` setting is validated in `scheduler.js` and edited in
  `settings.html` / `settings.js`.
- **Change icons:** regenerate exact 16/32/48/128 px PNGs and keep both manifest
  icon maps aligned; the static check validates dimensions.

### Debugging

- Open `brave://extensions`, enable Developer mode, and click the **service
  worker** link on EyePause to inspect its console. Chromium may show it as
  inactive; open the popup or wait for an alarm to wake it.
- Stored state is `chrome.storage.local['eyepause.state']`. Inspect it from the
  service worker console with
  `chrome.storage.local.get('eyepause.state').then(console.log)`.
- In the worker console, `chrome.alarms.getAll()` shows the single
  `eyepause.schedule` alarm and its scheduled time.
- If the popup shows an error, close and reopen it; the popup re-requests state
  on open. If the service worker is wedged, reload the extension from
  `brave://extensions`.
- To reset everything, use **Restore defaults** in settings, or remove and
  re-add the extension. Removing the extension discards its local storage.
- The smoke test uses an isolated temporary profile, so it never touches your
  normal Brave data. If it fails, rerun with `KEEP_EYEPAUSE_TEST_PROFILE=1` and
  inspect the printed artifacts path and the worker console output.

### Before sharing a change

1. Keep the permission list at exactly `alarms`, `storage`, `notifications`,
   `idle`; justify any addition explicitly.
2. Do not add remote scripts, fonts, images, audio, analytics, or network calls.
3. Run `npm.cmd run verify`.
4. Run `npm.cmd run test:brave` on a machine with Brave.
5. Walk through the manual checklist, especially OS notification delivery and
   the quiet/idle edge cases.
6. Review the medical wording: keep it modest, non-diagnostic, and free of
   claims that the extension prevents or treats eye conditions.

## Privacy

EyePause stores settings and scheduling timestamps in
`chrome.storage.local`. It has no accounts, telemetry, analytics, remote code,
or network requests. It does not read page contents or inject scripts. The
`idle` permission exposes only a coarse system idle state. Uninstalling the
extension removes its local data according to Brave's extension storage rules.

## License and status

This is a private, local project (`package.json` is marked `"private": true`).
There is no store listing, auto-update channel, or support contract. Version
1.0.0.
