import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

async function read(file) {
  return readFile(path.join(root, file), 'utf8');
}

async function exists(file) {
  try {
    await access(path.join(root, file), constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function pngSize(buffer) {
  if (
    buffer.length < 24 ||
    buffer[0] !== 0x89 ||
    buffer.toString('ascii', 1, 4) !== 'PNG'
  ) {
    return null;
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const manifest = JSON.parse(await read('manifest.json'));
const packageJson = JSON.parse(await read('package.json'));

if (manifest.manifest_version !== 3) problems.push('Manifest is not version 3.');
if (manifest.name !== 'EyePause') problems.push('Unexpected extension name.');
if (manifest.version !== packageJson.version) {
  problems.push('manifest.json and package.json versions differ.');
}
if (!manifest.background || manifest.background.service_worker !== 'background.js') {
  problems.push('background.js is not configured as the service worker.');
}
if (manifest.background?.type !== 'module') {
  problems.push('Service worker must be a module to share scheduler.js.');
}
if (manifest.action?.default_popup !== 'popup.html') {
  problems.push('Popup is not configured.');
}
if (manifest.options_ui?.page !== 'settings.html') {
  problems.push('Options page is not configured.');
}

const expectedPermissions = ['alarms', 'idle', 'notifications', 'storage'];
const actualPermissions = [...(manifest.permissions || [])].sort();
if (JSON.stringify(actualPermissions) !== JSON.stringify(expectedPermissions)) {
  problems.push(
    `Unexpected permissions: ${JSON.stringify(actualPermissions)}. ` +
      `Expected ${JSON.stringify(expectedPermissions)}.`,
  );
}
for (const forbidden of [
  'host_permissions',
  'content_scripts',
  'web_accessible_resources',
  'externally_connectable',
  'optional_host_permissions',
]) {
  if (manifest[forbidden]) problems.push(`Manifest must not contain ${forbidden}.`);
}

const files = [
  'background.js',
  'scheduler.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'settings.html',
  'settings.css',
  'settings.js',
  'theme.css',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];
for (const file of files) {
  if (!(await exists(file))) problems.push(`Missing file: ${file}`);
}

for (const [size, file] of Object.entries(manifest.icons || {})) {
  if (manifest.action?.default_icon?.[size] !== file) {
    problems.push(`Toolbar icon ${size} does not match manifest icon ${size}.`);
  }
  try {
    const buffer = await readFile(path.join(root, file));
    const dimensions = pngSize(buffer);
    if (!dimensions || dimensions.width !== Number(size) || dimensions.height !== Number(size)) {
      problems.push(`${file} is not a ${size}x${size} PNG.`);
    }
  } catch {
    problems.push(`Could not inspect ${file}.`);
  }
}

for (const htmlFile of ['popup.html', 'settings.html']) {
  const html = await read(htmlFile);
  const refs = [
    ...html.matchAll(/(?:src|href)="([^"]+)"/g),
  ].map((match) => match[1]);
  for (const ref of refs) {
    if (/^(?:https?:)?\/\//i.test(ref)) {
      problems.push(`${htmlFile} references a remote asset: ${ref}`);
      continue;
    }
    if (!(await exists(ref))) problems.push(`${htmlFile} references missing ${ref}`);
  }
  if (!html.includes('<meta charset="utf-8">')) {
    problems.push(`${htmlFile} is missing a UTF-8 charset declaration.`);
  }
}

try {
  const popupJs = await read('popup.js');
  const popupHtml = await read('popup.html');
  const ids = new Set(
    [...popupHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]),
  );
  for (const match of popupJs.matchAll(/\$\('([^']+)'\)/g)) {
    if (!ids.has(match[1])) problems.push(`popup.js references missing #${match[1]}`);
  }
} catch {
  problems.push('Could not cross-check popup element IDs.');
}

try {
  const settingsJs = await read('settings.js');
  const settingsHtml = await read('settings.html');
  const ids = new Set(
    [...settingsHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]),
  );
  for (const match of settingsJs.matchAll(/\$\('([^']+)'\)/g)) {
    if (!ids.has(match[1])) problems.push(`settings.js references missing #${match[1]}`);
  }
} catch {
  problems.push('Could not cross-check settings element IDs.');
}

const scripts = ['background.js', 'scheduler.js', 'popup.js', 'settings.js'];
for (const file of scripts) {
  const source = await read(file);
  const banned = [
    [/\bfetch\s*\(/, 'fetch()'],
    [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
    [/\bWebSocket\b/, 'WebSocket'],
    [/\bEventSource\b/, 'EventSource'],
    [/\beval\s*\(/, 'eval()'],
    [/\bnew\s+Function\b/, 'new Function'],
    [/https?:\/\//i, 'remote URL'],
  ];
  for (const [pattern, label] of banned) {
    if (pattern.test(source)) problems.push(`${file} contains ${label}.`);
  }
  if (/\bimportScripts\s*\(/.test(source)) {
    problems.push(`${file} uses importScripts.`);
  }
  if (/\bchrome\.(tabs|history|scripting|webNavigation)\b/.test(source)) {
    problems.push(`${file} uses a broad/forbidden browser API.`);
  }
}

const background = await read('background.js');
if (/\bsetInterval\s*\(/.test(background)) {
  problems.push('background.js uses setInterval; scheduling must use chrome.alarms.');
}
if (/\bsetTimeout\s*\(/.test(background)) {
  problems.push('background.js uses setTimeout; scheduling must use chrome.alarms.');
}
if (!background.includes('chrome.alarms.create')) {
  problems.push('background.js does not schedule alarms.');
}
if (!background.includes('chrome.idle.onStateChanged')) {
  problems.push('background.js does not use idle events.');
}
if ((background.match(/chrome\.alarms\.create/g) || []).length !== 1) {
  problems.push('Centralize alarm creation in one place to avoid duplicate alarms.');
}

for (const file of ['background.js', 'scheduler.js']) {
  const source = await read(file);
  if (/\bcontent_scripts\b|chrome\.scripting|executeScript/.test(source)) {
    problems.push(`${file} appears to inject code.`);
  }
}

if (!notes.length) notes.push('Static checks cover manifest, permissions, assets, APIs, and remote access.');
console.log(notes.join('\n'));

if (problems.length > 0) {
  console.error('\nStatic check failed:');
  for (const problem of problems) console.error(` - ${problem}`);
  process.exitCode = 1;
} else {
  console.log('Static check passed. No host permissions or network access found.');
}
