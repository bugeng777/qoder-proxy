'use strict';

const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const UPDATE_RE = /Update available:\s*v?([0-9A-Za-z._-]+)\s*->\s*v?([0-9A-Za-z._-]+)/i;

function sanitizeStatusJson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Strictly exclude PII (username, email, org_id, avatar_url).
  return {
    logged_in: Boolean(raw.logged_in),
    version: typeof raw.version === 'string' ? raw.version : null,
    auth_source: typeof raw.auth_source === 'string' ? raw.auth_source : null,
    account_type: typeof raw.account_type === 'string' ? raw.account_type : null,
    user_type: typeof raw.user_type === 'string' ? raw.user_type : null,
    login_method: typeof raw.login_method === 'string' ? raw.login_method : null,
    allow_byok: typeof raw.allow_byok === 'number' ? raw.allow_byok : 0,
  };
}

function parseUpdateCheckOutput(output, fallbackVersion = null) {
  const text = String(output || '');
  const m = UPDATE_RE.exec(text);
  if (m) {
    return {
      update_available: m[1] !== m[2],
      current_version: m[1],
      latest_version: m[2],
    };
  }
  const upToDate = /up to date|already on the latest|no update available/i.test(text);
  return {
    update_available: false,
    current_version: fallbackVersion,
    latest_version: upToDate ? fallbackVersion : null,
  };
}

function createCliStatusController({
  cliCommand = process.env.CLI_COMMAND || path.join(os.homedir(), '.local/bin/qodercli'),
  cacheTtlMs = 3600_000,
  execFn = execFileAsync,
  nowFn = () => Date.now(),
  onVersionChanged = null,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let updating = null;

  async function fetchStatus({ checkUpdate = false, force = false } = {}) {
    const now = nowFn();
    if (!force && cached && now - cachedAt < cacheTtlMs && (!checkUpdate || cached.update_checked_at)) {
      return cached;
    }

    let statusInfo = null;
    try {
      const { stdout } = await execFn(cliCommand, ['status', '-o', 'json'], { timeout: 10_000 });
      statusInfo = sanitizeStatusJson(JSON.parse(stdout.trim()));
    } catch {
      try {
        const { stdout } = await execFn(cliCommand, ['--version'], { timeout: 5_000 });
        statusInfo = {
          logged_in: null,
          version: stdout.trim() || null,
          auth_source: null,
          account_type: null,
          user_type: null,
          login_method: null,
          allow_byok: 0,
        };
      } catch {
        statusInfo = {
          logged_in: false,
          version: null,
          auth_source: null,
          account_type: null,
          user_type: null,
          login_method: null,
          allow_byok: 0,
        };
      }
    }

    let updateInfo = cached
      ? {
          update_available: Boolean(cached.update_available),
          latest_version: cached.latest_version || null,
          update_checked_at: cached.update_checked_at || null,
        }
      : { update_available: false, latest_version: null, update_checked_at: null };

    if (checkUpdate) {
      try {
        const { stdout, stderr } = await execFn(cliCommand, ['update', '--check'], { timeout: 15_000 });
        const parsed = parseUpdateCheckOutput(`${stdout || ''}\n${stderr || ''}`, statusInfo.version);
        updateInfo = {
          update_available: parsed.update_available,
          latest_version: parsed.latest_version || statusInfo.version,
          update_checked_at: new Date(nowFn()).toISOString(),
        };
      } catch {
        updateInfo.update_checked_at = new Date(nowFn()).toISOString();
      }
    } else if (updateInfo.latest_version && statusInfo.version && updateInfo.latest_version === statusInfo.version) {
      updateInfo.update_available = false;
    }

    cached = {
      ...statusInfo,
      ...updateInfo,
      updating: Boolean(updating),
      checked_at: new Date(nowFn()).toISOString(),
    };
    cachedAt = nowFn();
    return cached;
  }

  async function runUpdate() {
    if (updating) return updating;
    updating = (async () => {
      const before = await fetchStatus({ force: true });
      const prevVersion = before.version;
      try {
        await execFn(cliCommand, ['update'], { timeout: 180_000 });
        const after = await fetchStatus({ checkUpdate: true, force: true });
        const changed = Boolean(prevVersion && after.version && prevVersion !== after.version);
        if (changed && typeof onVersionChanged === 'function') {
          Promise.resolve(onVersionChanged(after.version)).catch(() => {});
        }
        return {
          ok: true,
          changed,
          previous_version: prevVersion,
          current_version: after.version,
          status: after,
        };
      } catch (err) {
        return {
          ok: false,
          changed: false,
          previous_version: prevVersion,
          error: String(err?.message || 'CLI update failed').slice(0, 240),
        };
      } finally {
        updating = null;
        if (cached) cached.updating = false;
      }
    })();
    return updating;
  }

  return { fetchStatus, runUpdate };
}

module.exports = {
  sanitizeStatusJson,
  parseUpdateCheckOutput,
  createCliStatusController,
};
