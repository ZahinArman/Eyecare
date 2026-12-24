// Headless Brave smoke test. Uses only Node built-ins and the Chrome DevTools
// Protocol. It launches a temporary Brave profile so it never touches yours.
// Usage: node scripts/brave-smoke-test.js [path-to-brave]

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = root;

function findBrave() {
  if (process.env.BRAVE_PATH && existsSync(process.env.BRAVE_PATH)) {
    return process.env.BRAVE_PATH;
  }
  if (process.argv[2] && existsSync(process.argv[2])) return process.argv[2];
  const candidates =
    process.platform === 'win32'
      ? [
          `${process.env.PROGRAMFILES}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
          `${process.env['PROGRAMFILES(X86)']}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
          `${process.env.LOCALAPPDATA}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']
        : ['/usr/bin/brave-browser', '/usr/bin/brave'];
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.ws = new WebSocket(url);
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connection timed out')), 10_000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`CDP socket error: ${event.message || 'unknown'}`));
      });
    });
    this.ws.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
    return this;
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(typeof data === 'string' ? data : data.toString());
    } catch {
      return;
    }
    if (message.id) {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
      return;
    }
    const handlers = this.listeners.get(message.method) || [];
    for (const handler of handlers) handler(message.params);
  }

  on(method, handler) {
    const handlers = this.listeners.get(method) || [];
    handlers.push(handler);
    this.listeners.set(method, handlers);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore.
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`,
  );
}

async function getTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return response.json();
}

async function openTarget(port, url = 'about:blank') {
  const response = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' },
  );
  return response.json();
}

async function closeTarget(port, id) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${id}`);
  } catch {
    // The target may already be closed.
  }
}

function workerTargetFor(targets, extensionId) {
  const url = `chrome-extension://${extensionId}/background.js`;
  return targets.find(
    (target) => target.type === 'service_worker' && target.url === url,
  );
}

// Terminating the service worker target is the closest headless equivalent of
// Chromium suspending an idle extension worker. The extension itself stays
// installed, so the next message must restart a worker that re-reads storage.
async function stopWorker(port, extensionId, targetId) {
  if (targetId) await closeTarget(port, targetId);
  await waitFor(
    async () => !workerTargetFor(await getTargets(port), extensionId),
    10_000,
    'service worker suspension',
  );
}

async function attachWorker(port, extensionId, label, diagnostics, clients) {
  const target = await waitFor(
    async () => workerTargetFor(await getTargets(port), extensionId),
    10_000,
    `${label} target`,
  );
  const client = await new CdpClient(target.webSocketDebuggerUrl).connect();
  clients.push(client);
  await Promise.all([
    client.send('Runtime.enable'),
    client.send('Log.enable'),
    client.send('Network.enable'),
  ]);
  attachDiagnostics(client, label, diagnostics);
  return { target, client };
}

async function evaluate(client, expression, options = {}) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: options.awaitPromise ?? true,
    returnByValue: options.returnByValue ?? true,
    userGesture: options.userGesture ?? true,
  });
  if (result.exceptionDetails) {
    const detail =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text ||
      'Evaluation failed';
    throw new Error(detail);
  }
  return result.result.value;
}

function attachDiagnostics(client, label, bucket) {
  client.on('Runtime.exceptionThrown', (event) => {
    const description =
      event.exceptionDetails?.exception?.description ||
      event.exceptionDetails?.text ||
      'Unknown exception';
    bucket.errors.push(`${label} exception: ${description}`);
  });
  client.on('Runtime.consoleAPICalled', (event) => {
    if (event.type !== 'error') return;
    const text = event.args
      .map((arg) => arg.value ?? arg.description ?? '')
      .join(' ')
      .trim();
    bucket.errors.push(`${label} console.error: ${text}`);
  });
  client.on('Log.entryAdded', (event) => {
    if (event.entry?.level !== 'error') return;
    bucket.errors.push(`${label} log: ${event.entry.text}`);
  });
  client.on('Network.requestWillBeSent', (event) => {
    const url = event.request?.url || '';
    if (/^(https?|wss?):\/\//i.test(url)) bucket.requests.push(url);
  });
}

async function connectPage(port, url, bucket) {
  const target = await openTarget(port);
  const client = await new CdpClient(target.webSocketDebuggerUrl).connect();
  const label = url.split('/').pop() || 'page';
  await Promise.all([
    client.send('Runtime.enable'),
    client.send('Log.enable'),
    client.send('Network.enable'),
    client.send('Page.enable'),
  ]);
  attachDiagnostics(client, label, bucket);
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 376,
    height: 560,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await client.send('Page.navigate', { url });
  await waitFor(
    () => evaluate(client, `document.readyState === 'complete'`),
    10_000,
    `${label} load`,
  );
  return { target, client };
}

async function extensionState(popupClient) {
  return evaluate(
    popupClient,
    `chrome.runtime.sendMessage({ type: 'GET_STATE' })`,
  );
}

async function sendShortcut(client, type, extra = {}) {
  return evaluate(
    client,
    `chrome.runtime.sendMessage(${JSON.stringify({ type, ...extra })})`,
  );
}

async function screenshot(client, file) {
  const result = await client.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  });
  await writeFile(file, Buffer.from(result.data, 'base64'));
}

function parseExtensionId(workerUrl) {
  const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(workerUrl || '');
  return match?.[1] || null;
}

async function main() {
  const brave = findBrave();
  assert.ok(brave, 'Brave was not found. Pass its path or set BRAVE_PATH.');

  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'eyepause-brave-'));
  const artifactsDir = path.join(profileDir, 'artifacts');
  await mkdir(artifactsDir, { recursive: true });
  const port = 9400 + Math.floor(Math.random() * 150);
  const args = [
    '--headless=new',
    '--disable-gpu',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    'about:blank',
  ];
  const browser = spawn(brave, args, { stdio: 'ignore' });
  const diagnostics = { errors: [], requests: [] };
  const clients = [];

  try {
    await waitFor(
      async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/version`);
          return response.ok;
        } catch {
          return false;
        }
      },
      20_000,
      'Brave DevTools endpoint',
    );

    let workerTarget = await waitFor(
      async () => {
        const targets = await getTargets(port);
        return targets.find(
          (target) =>
            target.type === 'service_worker' &&
            target.url.startsWith('chrome-extension://') &&
            target.url.endsWith('/background.js'),
        );
      },
      20_000,
      'EyePause service worker',
    );

    const extensionId = parseExtensionId(workerTarget.url);
    assert.ok(extensionId, 'Could not determine extension ID.');

    let workerClient = await new CdpClient(workerTarget.webSocketDebuggerUrl).connect();
    clients.push(workerClient);
    await Promise.all([
      workerClient.send('Runtime.enable'),
      workerClient.send('Log.enable'),
      workerClient.send('Network.enable'),
    ]);
    attachDiagnostics(workerClient, 'service-worker', diagnostics);

    const installInfo = await waitFor(
      async () =>
        evaluate(
          workerClient,
          `(async () => {
            const stored = await chrome.storage.local.get('eyepause.state');
            const alarm = await chrome.alarms.get('eyepause.schedule');
            return {
              manifest: chrome.runtime.getManifest(),
              permissions: await chrome.permissions.getAll(),
              storage: stored['eyepause.state'] || null,
              alarm: alarm ? { name: alarm.name, scheduledTime: alarm.scheduledTime } : null
            };
          })()`,
        ).then((value) => (value.storage ? value : null)),
      15_000,
      'initial extension state',
    );

    assert.equal(installInfo.manifest.manifest_version, 3);
    assert.equal(installInfo.manifest.name, 'EyePause');
    assert.deepEqual(
      [...(installInfo.permissions.permissions || [])].sort(),
      ['alarms', 'idle', 'notifications', 'storage'],
    );
    assert.deepEqual(installInfo.permissions.origins || [], []);
    assert.equal(installInfo.storage.settings.focusMinutes, 20);
    assert.equal(installInfo.storage.settings.breakSeconds, 20);
    assert.equal(installInfo.storage.settings.blinkEnabled, false);
    assert.equal(installInfo.storage.settings.longerEnabled, false);
    assert.equal(installInfo.storage.settings.soundEnabled, true);
    assert.ok(installInfo.alarm, 'No reminder alarm was created.');
    const alarmDelay = installInfo.alarm.scheduledTime - Date.now();
    assert.ok(
      alarmDelay > 15 * 60_000 && alarmDelay <= 21 * 60_000,
      `Unexpected initial alarm delay: ${alarmDelay}`,
    );

    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    let popup = await connectPage(port, popupUrl, diagnostics);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('normalView').hidden === false &&
           document.getElementById('normalHeading').textContent.includes('Next break')`,
        ),
      10_000,
      'popup status',
    );

    const layout = await evaluate(
      popup.client,
      `(() => {
        const body = document.body.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollHeight: document.documentElement.scrollHeight,
          bodyWidth: body.width,
          status: document.getElementById('normalHeading').textContent.trim(),
          footer: document.getElementById('intervalLabel').textContent.trim(),
          primary: getComputedStyle(document.getElementById('startButton')).backgroundColor
        };
      })()`,
    );
    assert.equal(layout.bodyWidth, 376);
    assert.ok(layout.scrollWidth <= 376, `Popup overflows horizontally: ${layout.scrollWidth}px`);
    assert.ok(layout.scrollHeight <= 560, `Popup is taller than 560px: ${layout.scrollHeight}px`);
    assert.equal(layout.footer, '20-20-20 · every 20 min');
    assert.ok(layout.primary && layout.primary !== 'rgba(0, 0, 0, 0)');
    await screenshot(popup.client, path.join(artifactsDir, 'popup-normal.png'));

    const saved = await sendShortcut(popup.client, 'SAVE_SETTINGS', {
      settings: { breakSeconds: 5 },
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.state.settings.breakSeconds, 5);
    assert.equal(saved.state.settings.soundEnabled, true);
    await sleep(300);

    const pause = await evaluate(
      popup.client,
      `document.getElementById('pauseButton').click(); true`,
    );
    assert.equal(pause, true);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('normalHeading').textContent === 'Reminders paused'`,
        ),
      5_000,
      'paused popup state',
    );
    let commandState = await extensionState(popup.client);
    assert.equal(commandState.state.paused, true);

    await evaluate(popup.client, `document.getElementById('pauseButton').click(); true`);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('normalHeading').textContent.startsWith('Next break')`,
        ),
      5_000,
      'resumed popup state',
    );
    commandState = await extensionState(popup.client);
    assert.equal(commandState.state.paused, false);

    await evaluate(popup.client, `document.getElementById('startButton').click(); true`);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('breakView').hidden === false &&
           Number(document.getElementById('countdown').textContent) > 0`,
        ),
      5_000,
      'guided break view',
    );

    let breakState = await extensionState(popup.client);
    assert.ok(breakState.state.break, 'Break did not start.');
    assert.equal(breakState.state.break.durationSeconds, 5);
    const firstCountdown = await evaluate(
      popup.client,
      `Number(document.getElementById('countdown').textContent)`,
    );
    await screenshot(popup.client, path.join(artifactsDir, 'popup-break.png'));

    await closeTarget(port, popup.target.id);
    popup.client.close();
    await sleep(1_200);

    popup = await connectPage(port, popupUrl, diagnostics);
    const reopenedBreak = await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('breakView').hidden === false
            ? Number(document.getElementById('countdown').textContent)
            : (document.getElementById('completeView').hidden === false ? 0 : null)`,
        ),
      5_000,
      'reopened break countdown',
    );
    assert.ok(
      reopenedBreak === 0 || reopenedBreak <= firstCountdown,
      `Countdown did not persist correctly: ${firstCountdown} -> ${reopenedBreak}`,
    );

    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('completeView').hidden === false`,
        ),
      15_000,
      'break completion',
    );
    const completedState = await extensionState(popup.client);
    assert.equal(completedState.state.break, null);
    assert.ok(completedState.state.lastBreakCompletedAt);
    await screenshot(popup.client, path.join(artifactsDir, 'popup-complete.png'));

    // Start a second, uninterrupted break to verify the chime creates its two
    // synthesized tones. Headless audio is inaudible, but oscillator creation
    // proves the completion path reaches the sound code.
    await evaluate(popup.client, `document.getElementById('startButton').click(); true`);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('breakView').hidden === false &&
           Number(document.getElementById('countdown').textContent) > 0`,
        ),
      5_000,
      'chime break view',
    );
    await evaluate(
      popup.client,
      `(() => {
        window.__eyepauseChimeCount = 0;
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        const original = AudioContextClass.prototype.createOscillator;
        AudioContextClass.prototype.createOscillator = function () {
          window.__eyepauseChimeCount += 1;
          return original.call(this);
        };
        return true;
      })()`,
    );
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('completeView').hidden === false`,
        ),
      15_000,
      'chime break completion',
    );
    assert.equal(
      await evaluate(popup.client, `window.__eyepauseChimeCount`),
      2,
      'The completion chime did not synthesize its two tones.',
    );

    await closeTarget(port, popup.target.id);
    popup.client.close();

    // Simulate worker suspension: write an overdue state through the running
    // worker, then terminate its target. The extension stays installed, so the
    // restarted worker must re-read local storage and reconcile the overdue
    // timer just as it would after Chromium stops an idle worker.
    await evaluate(
      workerClient,
      `(async () => {
        const key = 'eyepause.state';
        const stored = await chrome.storage.local.get(key);
        const state = stored[key];
        const now = Date.now();
        state.settings.idleEnabled = false;
        state.settings.quietEnabled = false;
        state.settings.remindersEnabled = true;
        state.paused = false;
        state.idle = false;
        state.idleSince = null;
        state.break = null;
        state.pending = null;
        state.snoozeUntil = null;
        state.snoozeKind = null;
        state.runningSince = now - 21 * 60 * 1000;
        state.timers = { main: 20 * 60 * 1000, blink: 5 * 60 * 1000, longer: 60 * 60 * 1000 };
        state.nextWakeAt = null;
        state.notificationError = null;
        state.lastBreakCompletedAt = null;
        await chrome.storage.local.set({ [key]: state });
        return true;
      })()`,
    );
    await stopWorker(port, extensionId, workerTarget.id);

    popup = await connectPage(port, popupUrl, diagnostics);
    await waitFor(
      () => evaluate(popup.client, `document.getElementById('dueView').hidden === false`),
      10_000,
      'due reminder view',
    );
    await attachWorker(port, extensionId, 'service-worker-restarted', diagnostics, clients);
    const dueState = await extensionState(popup.client);
    assert.equal(dueState.state.pending.kind, 'main');
    assert.equal(dueState.state.mode, 'pending');

    await evaluate(popup.client, `document.getElementById('snoozeButton').click(); true`);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('normalHeading').textContent === 'Reminder snoozed'`,
        ),
      5_000,
      'snoozed view',
    );
    const snoozed = await extensionState(popup.client);
    assert.equal(snoozed.state.pending, null);
    assert.ok(snoozed.state.snoozeUntil > Date.now() + 4 * 60_000);

    await closeTarget(port, popup.target.id);
    popup.client.close();

    // Quiet hours: a due timer must not create a prompt while quiet is active.
    // Attach to the live worker before closing the popup so it stays available
    // for the state write, then suspend it and let the next popup wake it.
    const quietWorker = await attachWorker(
      port,
      extensionId,
      'service-worker-quiet',
      diagnostics,
      clients,
    );
    await closeTarget(port, popup.target.id);
    popup.client.close();

    await evaluate(
      quietWorker.client,
      `(async () => {
        const key = 'eyepause.state';
        const stored = await chrome.storage.local.get(key);
        const state = stored[key];
        const now = Date.now();
        const pad = (n) => String(n).padStart(2, '0');
        const localTime = (date) => pad(date.getHours()) + ':' + pad(date.getMinutes());
        const start = new Date(now - 60 * 60 * 1000);
        const end = new Date(now + 60 * 60 * 1000);
        state.settings.idleEnabled = false;
        state.settings.quietEnabled = true;
        state.settings.quietStart = localTime(start);
        state.settings.quietEnd = localTime(end);
        state.settings.remindersEnabled = true;
        state.paused = false;
        state.idle = false;
        state.break = null;
        state.pending = null;
        state.snoozeUntil = null;
        state.snoozeKind = null;
        state.runningSince = now - 21 * 60 * 1000;
        state.timers = { main: 20 * 60 * 1000, blink: 5 * 60 * 1000, longer: 60 * 60 * 1000 };
        state.nextWakeAt = null;
        await chrome.storage.local.set({ [key]: state });
        return true;
      })()`,
    );
    await stopWorker(port, extensionId, quietWorker.target.id);

    popup = await connectPage(port, popupUrl, diagnostics);
    await waitFor(
      () =>
        evaluate(
          popup.client,
          `document.getElementById('normalHeading').textContent.startsWith('Quiet until')`,
        ),
      10_000,
      'quiet hours view',
    );
    const quietState = await extensionState(popup.client);
    assert.equal(quietState.state.mode, 'quiet');
    assert.equal(quietState.state.pending, null);

    const restore = await sendShortcut(popup.client, 'RESTORE_DEFAULTS');
    assert.equal(restore.ok, true);
    assert.equal(restore.state.settings.focusMinutes, 20);
    assert.equal(restore.state.settings.breakSeconds, 20);
    assert.equal(restore.state.settings.quietEnabled, false);

    const settingsPage = await connectPage(
      port,
      `chrome-extension://${extensionId}/settings.html`,
      diagnostics,
    );
    const settingsUi = await waitFor(
      async () => {
        const value = await evaluate(
          settingsPage.client,
          `({
            heading: document.querySelector('h1')?.textContent.trim(),
            focus: document.getElementById('focusMinutes')?.value,
            sound: document.getElementById('soundEnabled')?.checked,
            saveDisabled: document.getElementById('saveButton')?.disabled,
            overflow: document.documentElement.scrollWidth > 376
          })`,
        );
        return value.focus ? value : null;
      },
      10_000,
      'settings page',
    );
    assert.equal(settingsUi.focus, '20');
    assert.equal(settingsUi.sound, true);
    assert.equal(settingsUi.saveDisabled, false);
    await screenshot(settingsPage.client, path.join(artifactsDir, 'settings.png'));

    await closeTarget(port, settingsPage.target.id);
    settingsPage.client.close();

    assert.deepEqual(diagnostics.errors, [], `Console errors: ${diagnostics.errors.join('\n')}`);
    assert.deepEqual(
      diagnostics.requests,
      [],
      `Unexpected network requests: ${diagnostics.requests.join('\n')}`,
    );

    console.log('Brave smoke test passed.');
    console.log(`  Brave: ${brave}`);
    console.log(`  Extension: ${extensionId}`);
    console.log('  Verified: load, permissions, alarm, popup layout, pause/resume,');
    console.log('  guided break persistence/completion, chime synthesis, due prompt,');
    console.log('  snooze, quiet hours, defaults restore, settings page, no console');
    console.log('  errors, no network requests.');
    console.log(
      `  Screenshots: ${artifactsDir}` +
        (process.env.KEEP_EYEPAUSE_TEST_PROFILE
          ? ''
          : ' (temporary; set KEEP_EYEPAUSE_TEST_PROFILE=1 to keep)'),
    );
  } finally {
    for (const client of clients) client.close();
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } else {
      browser.kill('SIGKILL');
    }
    await sleep(500);
    if (!process.env.KEEP_EYEPAUSE_TEST_PROFILE) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
