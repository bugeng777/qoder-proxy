'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setupHermes } = require('../scripts/setup-hermes');

test('setupHermes initializes a brand-new Hermes directory cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-fresh-'));
  try {
    const res = setupHermes({ hermesHome: tmp, model: 'Qwen4-Max', writeEnv: false });
    assert.equal(res.ok, true);
    assert.equal(res.hermesHome, tmp);
    assert.ok(fs.existsSync(path.join(tmp, 'plugins', 'qoder-proxy', 'plugin.yaml')));
    assert.ok(fs.existsSync(path.join(tmp, 'plugins', 'qoder-proxy', '__init__.py')));
    assert.ok(fs.existsSync(path.join(tmp, 'plugins', 'qoder-proxy', 'skills', 'model-switcher', 'SKILL.md')));
    const yaml = fs.readFileSync(path.join(tmp, 'config.yaml'), 'utf8');
    assert.match(yaml, /default:\s*Qwen4-Max/);
    assert.match(yaml, /base_url:\s*http:\/\/127\.0\.0\.1:8317\/v1/);
    assert.match(yaml, /-\s*qoder-proxy/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setupHermes preserves existing user config and is idempotent on repeat runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-existing-'));
  try {
    const cfgPath = path.join(tmp, 'config.yaml');
    fs.writeFileSync(cfgPath, [
      'model:',
      '  default: DeepSeek-Flash',
      '  provider: custom',
      'approvals:',
      '  mode: smart',
      'plugins:',
      '  enabled:',
      '    - weixin',
      '    - qqbot',
      '  disabled:',
      '    - qoder-proxy',
      '',
    ].join('\n'));

    const r1 = setupHermes({ hermesHome: tmp, writeEnv: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.model, 'DeepSeek-Flash');

    const r2 = setupHermes({ hermesHome: tmp, writeEnv: false });
    assert.equal(r2.ok, true);

    const yaml = fs.readFileSync(cfgPath, 'utf8');
    assert.match(yaml, /mode:\s*smart/);
    assert.match(yaml, /-\s*weixin/);
    assert.match(yaml, /-\s*qqbot/);
    assert.equal((yaml.match(/-\s*qoder-proxy/g) || []).length, 1);
    assert.match(yaml, /base_url:\s*http:\/\/127\.0\.0\.1:8317\/v1/);
    assert.match(yaml, /disabled:\s*\[\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setupHermes migrates non-Qoder existing config.yaml cleanly in pure Node mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-migrate-'));
  try {
    const cfgPath = path.join(tmp, 'config.yaml');
    fs.writeFileSync(cfgPath, [
      'model:',
      '  default: claude-sonnet-4',
      '  provider: anthropic',
      'approvals:',
      '  mode: smart',
      'plugins:',
      '  enabled:',
      '    - weixin',
      '  disabled: []',
      '',
    ].join('\n'));
    const res = setupHermes({ hermesHome: tmp, model: 'Qwen4-Max', writeEnv: false });
    assert.equal(res.ok, true);
    const yaml = fs.readFileSync(cfgPath, 'utf8');
    assert.match(yaml, /provider:\s*custom/);
    assert.match(yaml, /base_url:\s*http:\/\/127\.0\.0\.1:8317\/v1/);
    assert.match(yaml, /-\s*weixin/);
    assert.match(yaml, /-\s*qoder-proxy/);
    assert.match(yaml, /mode:\s*smart/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
