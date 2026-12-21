'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCapabilities } = require('../clean/capabilities');
const { acceptsImages, splitImages } = require('../clean/images');
const { contextOptions } = require('../clean/inference-options');
const { outputPolicy } = require('../clean/output-policy');
const { modelInfo } = require('../clean/model-info');
const { preferences } = require('../clean/preferences');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('loadCapabilities validates schema and cliVersion threshold', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'model-capabilities.json');
  fs.writeFileSync(file, JSON.stringify({
    cli_version: '1.1.114',
    probed_at: '2026-12-21',
    models: {
      'Qwen4-Max': {
        internal_key: 'qmodel_latest',
        category: 'model',
        summary: '通义千问旗舰',
        vision: true,
        reasoning: true,
        thinking_controllable: true,
        context_windows: [200000, 1000000],
        output_options: [16384, 32768, 65536, 131072, 262144, 393216],
        tool_format: 'json',
        latency_ms: 5200,
      },
      'GLM-5.4': {
        internal_key: 'gmodel_latest',
        category: 'model',
        summary: '智谱旗舰 · 纯文本',
        vision: false,
        reasoning: true,
        thinking_controllable: true,
        context_windows: [200000, 1000000],
        output_options: [16384, 32768, 65536, 131072, 262144, 393216],
      },
    },
  }));

  assert.equal(loadCapabilities(file, '1.1.113'), null);
  const loaded = loadCapabilities(file, '1.1.114');
  assert.equal(loaded.probed_at, '2026-12-21');
  assert.equal(loaded.models['Qwen4-Max'].vision, true);
  assert.equal(loaded.models['GLM-5.4'].vision, false);

  const qwenRoute = { id: 'Qwen4-Max', cliVersion: '1.1.114', capabilities: loaded.models['Qwen4-Max'], probedAt: loaded.probed_at };
  const glmRoute = { id: 'GLM-5.4', cliVersion: '1.1.114', capabilities: loaded.models['GLM-5.4'], probedAt: loaded.probed_at };

  assert.equal(acceptsImages('Qwen4-Max', qwenRoute), true);
  assert.equal(acceptsImages('GLM-5.4', glmRoute), false);
  assert.equal(splitImages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG } }] }], 'Qwen4-Max', qwenRoute).images.length, 1);
  assert.throws(() => splitImages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG } }] }], 'GLM-5.4', glmRoute), { status: 400 });

  assert.deepEqual(contextOptions(qwenRoute), [200000, 1000000]);
  if (process.platform === 'darwin') {
    const pol = outputPolicy(qwenRoute, 393216);
    assert.equal(pol.preference, 'qmodel_latest');
    assert.equal(pol.value, 393216);
  }

  const info = modelInfo(qwenRoute, preferences().config);
  assert.equal(info.category, 'model');
  assert.equal(info.summary, '通义千问旗舰');
  assert.equal(info.capabilities.vision, true);
  assert.equal(info.capabilities.reasoning, true);
  assert.equal(info.capabilities.thinking_controllable, true);
  assert.equal(info.probed_at, '2026-12-21');
});
