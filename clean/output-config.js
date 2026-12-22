'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const { VALID_KEY } = require('./capabilities');

function ensureProfileSettings(dir, home, key, limit) {
  const wanted = JSON.stringify({ model: { preferences: { [key]: { maxTokens: limit } } } });
  const settingsPath = path.join(dir, 'settings.json');
  let needsWrite = true;
  try {
    if (fs.readFileSync(settingsPath, 'utf8') === wanted) needsWrite = false;
  } catch {
    // Missing or unreadable -> write atomically
  }
  if (needsWrite) {
    const tmp = `${settingsPath}.${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, wanted, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, settingsPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  const auth = path.join(home, '.auth');
  const linkPath = path.join(dir, '.auth');
  if (fs.existsSync(auth)) {
    let ok = false;
    try {
      ok = fs.readlinkSync(linkPath) === auth;
    } catch {
      ok = false;
    }
    if (!ok) {
      fs.rmSync(linkPath, { recursive: true, force: true });
      fs.symlinkSync(auth, linkPath, 'dir');
    }
  }
  const flags = ['--config-dir', dir];
  const settings = path.join(home, 'settings.json');
  if (fs.existsSync(settings)) flags.push('--settings', settings);
  return flags;
}

// Ephemeral isolated directory (retained for unit tests & one-off probes).
function prepareOutputConfig(home, key, limit, parent = os.tmpdir()) {
  if (typeof key !== 'string' || !VALID_KEY.test(key) || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 393216) throw new Error('Invalid Qoder output configuration');
  const dir = fs.mkdtempSync(path.join(parent, 'qorder-output-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  try {
    const flags = ensureProfileSettings(dir, home, key, limit);
    return { flags, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// Persistent warm profile directory per (key, limit). Avoids unpacking 15 Qoder CLI
// runtime subdirectories on every 384K request (~8.5s & tens of MBs disk I/O saved per call).
function prepareCachedOutputConfig(
  home,
  key,
  limit,
  cacheRoot = path.join(os.homedir(), '.local/state/qorder-local/output-profiles')
) {
  if (typeof key !== 'string' || !VALID_KEY.test(key) || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 393216) throw new Error('Invalid Qoder output configuration');
  const dir = path.join(cacheRoot, `${key}-${limit}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const flags = ensureProfileSettings(dir, home, key, limit);
  return { dir, flags };
}

function spawnQoder(command, args, options, backend, preference, limit) {
  if (!preference) return spawn(command, args, options);
  const config = prepareCachedOutputConfig(backend.homeDir, preference, limit);
  return spawn(command, [...config.flags, ...args], options);
}

module.exports = { prepareOutputConfig, prepareCachedOutputConfig, spawnQoder };
