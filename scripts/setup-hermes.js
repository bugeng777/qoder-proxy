#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(ROOT, 'hermes-plugin');
const DEFAULT_BASE_URL = 'http://127.0.0.1:8317/v1';
const STATE_DIR = path.join(os.homedir(), '.local', 'state', 'qorder-local');
const API_KEY_FILE = path.join(STATE_DIR, 'api-key');
const PREFS_FILE = path.join(STATE_DIR, 'preferences.json');
const CAPS_FILE = path.join(STATE_DIR, 'model-capabilities.json');

function atomicWrite(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, mode ? { encoding: 'utf8', mode } : 'utf8');
    if (mode) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function detectLaunchAgentHermesHome() {
  if (process.platform !== 'darwin') return null;
  const agentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  let entries = [];
  try {
    entries = fs.readdirSync(agentsDir).filter(f => /hermes/i.test(f) && f.endsWith('.plist'));
  } catch {
    return null;
  }
  for (const name of entries) {
    try {
      const content = fs.readFileSync(path.join(agentsDir, name), 'utf8');
      const m = /<key>HERMES_HOME<\/key>\s*<string>([^<]+)<\/string>/.exec(content);
      if (m && m[1] && fs.existsSync(m[1])) return m[1];
      // Also support launcher scripts that wrap HERMES_HOME (e.g. ProgramArguments pointing to a launcher)
      const prog = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(content);
      if (prog && prog[1]) {
        const siblingState = path.join(path.dirname(prog[1]), 'state');
        if (fs.existsSync(path.join(siblingState, 'config.yaml'))) return siblingState;
      }
    } catch {
      // Ignore unreadable plists
    }
  }
  return null;
}

function resolveHermesHome(explicitHome) {
  if (explicitHome) return path.resolve(explicitHome);
  if (process.env.HERMES_HOME) return path.resolve(process.env.HERMES_HOME);
  const std = path.join(os.homedir(), '.hermes');
  if (fs.existsSync(path.join(std, 'config.yaml'))) return std;
  const fromAgent = detectLaunchAgentHermesHome();
  if (fromAgent) return fromAgent;
  return std;
}

function loadDefaultModelSpec(preferredModel) {
  let defaultModel = preferredModel || '';
  if (!defaultModel) {
    try {
      const prefs = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
      if (typeof prefs?.defaultModel === 'string' && prefs.defaultModel.trim()) {
        defaultModel = prefs.defaultModel.trim();
      }
    } catch { /* ignore */ }
  }
  if (!defaultModel) defaultModel = 'auto';

  let maxCtx = 1_000_000;
  let maxOut = 393_216;
  let vision = true;
  let knownModels = new Set();

  try {
    const caps = JSON.parse(fs.readFileSync(CAPS_FILE, 'utf8'));
    if (caps?.models && typeof caps.models === 'object') {
      knownModels = new Set(Object.keys(caps.models));
      const matchKey = Object.keys(caps.models).find(k => k.toLowerCase() === defaultModel.toLowerCase());
      const entry = matchKey ? caps.models[matchKey] : null;
      if (entry) {
        defaultModel = matchKey;
        if (Array.isArray(entry.context_windows) && entry.context_windows.length) {
          maxCtx = Math.max(...entry.context_windows.filter(n => Number.isSafeInteger(n) && n > 0));
        }
        if (Number.isSafeInteger(entry.max_output_tokens) && entry.max_output_tokens > 0) {
          maxOut = entry.max_output_tokens;
        }
        if (typeof entry.vision === 'boolean') vision = entry.vision;
      }
    }
  } catch { /* fallback defaults */ }

  return { model: defaultModel, context_length: maxCtx, max_tokens: Math.min(maxOut, maxCtx), supports_vision: vision, knownModels };
}

function findPythonWithYaml(hermesHome) {
  const candidates = [
    process.env.HERMES_PYTHON,
    path.join(path.dirname(hermesHome), 'runtime', 'bin', 'python'),
    path.join(path.dirname(hermesHome), 'venv', 'bin', 'python'),
    'python3',
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-c', 'import yaml'], { stdio: 'ignore', timeout: 3000 });
      return bin;
    } catch {
      // Try next
    }
  }
  return null;
}

function splitTopLevelYamlSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let current = { key: null, lines: [] };
  for (const line of lines) {
    const m = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (m) {
      if (current.key !== null || current.lines.length) sections.push(current);
      current = { key: m[1], lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.key !== null || current.lines.length) sections.push(current);
  return sections;
}

function updateConfigYamlPureNode(existing, spec, baseUrl) {
  const knownMap = new Map([...spec.knownModels].map(k => [k.toLowerCase(), k]));
  const sections = existing.trim() ? splitTopLevelYamlSections(existing) : [];

  // 1. Update or create top-level `model:` section
  let modelSec = sections.find(s => s.key === 'model');
  const existingModelEntries = [];
  const existingModelMap = new Map();
  if (modelSec) {
    for (const line of modelSec.lines.slice(1)) {
      const kv = /^\s{2}([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
      if (kv) {
        existingModelEntries.push([kv[1], kv[2].trim()]);
        existingModelMap.set(kv[1], kv[2].trim().replace(/^['"]|['"]$/g, ''));
      }
    }
  }
  const curDefault = existingModelMap.get('default') || '';
  const chosenModel = curDefault && (!knownMap.size || knownMap.has(curDefault.toLowerCase()))
    ? (knownMap.get(curDefault.toLowerCase()) || curDefault)
    : spec.model;
  const effectiveSpec = chosenModel === spec.model ? spec : loadDefaultModelSpec(chosenModel);

  const modelOrder = ['default', 'provider', 'base_url', 'api_mode', 'context_length', 'max_tokens', 'supports_vision'];
  const modelValues = new Map([
    ['default', chosenModel],
    ['provider', 'custom'],
    ['base_url', baseUrl],
    ['api_mode', existingModelMap.get('api_mode') || 'chat_completions'],
    ['context_length', String(effectiveSpec.context_length)],
    ['max_tokens', String(effectiveSpec.max_tokens)],
    ['supports_vision', effectiveSpec.supports_vision ? 'true' : 'false'],
  ]);
  const newModelLines = ['model:'];
  for (const k of modelOrder) newModelLines.push(`  ${k}: ${modelValues.get(k)}`);
  for (const [k, rawV] of existingModelEntries) {
    if (!modelValues.has(k)) newModelLines.push(`  ${k}: ${rawV}`);
  }
  if (modelSec) {
    modelSec.lines = newModelLines;
  } else {
    sections.unshift({ key: 'model', lines: newModelLines });
  }

  // 2. Update or create top-level `plugins:` section (preserve all existing enabled/disabled items)
  let pluginsSec = sections.find(s => s.key === 'plugins');
  if (!pluginsSec) {
    sections.push({
      key: 'plugins',
      lines: ['plugins:', '  enabled:', '    - qoder-proxy', '  disabled: []'],
    });
  } else {
    const enabled = [];
    const disabled = [];
    const otherLines = [];
    let sub = null;
    for (const line of pluginsSec.lines.slice(1)) {
      if (/^\s{2}enabled:\s*\[\s*\]\s*$/.test(line)) { sub = null; continue; }
      if (/^\s{2}disabled:\s*\[\s*\]\s*$/.test(line)) { sub = null; continue; }
      if (/^\s{2}enabled:\s*$/.test(line)) { sub = 'enabled'; continue; }
      if (/^\s{2}disabled:\s*$/.test(line)) { sub = 'disabled'; continue; }
      const item = /^\s*-\s*([^\s#]+)\s*$/.exec(line);
      if (item && sub === 'enabled') { enabled.push(item[1]); continue; }
      if (item && sub === 'disabled') { disabled.push(item[1]); continue; }
      if (/^\s{2}[A-Za-z0-9_.-]+:/.test(line)) sub = null;
      if (line.trim()) otherLines.push(line);
    }
    if (!enabled.includes('qoder-proxy')) enabled.push('qoder-proxy');
    const cleanDisabled = disabled.filter(x => x !== 'qoder-proxy');
    const rebuilt = ['plugins:'];
    if (enabled.length) {
      rebuilt.push('  enabled:');
      for (const p of enabled) rebuilt.push(`    - ${p}`);
    } else {
      rebuilt.push('  enabled: []');
    }
    if (cleanDisabled.length) {
      rebuilt.push('  disabled:');
      for (const p of cleanDisabled) rebuilt.push(`    - ${p}`);
    } else {
      rebuilt.push('  disabled: []');
    }
    rebuilt.push(...otherLines);
    pluginsSec.lines = rebuilt;
  }

  const output = sections
    .map(s => s.lines.join('\n').replace(/\n+$/, ''))
    .filter(Boolean)
    .join('\n') + '\n';
  return { yaml: output, model: chosenModel };
}

function updateConfigYaml(configPath, spec, { baseUrl = DEFAULT_BASE_URL, hermesHome }) {
  const py = findPythonWithYaml(hermesHome);
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';

  if (py) {
    const pyScript = `
import json, sys, yaml
cfg_path, spec_json, base_url = sys.argv[1], sys.argv[2], sys.argv[3]
spec = json.loads(spec_json)
known = {k.lower(): k for k in spec.get("known_models", [])}
try:
    with open(cfg_path, "r", encoding="utf-8") as f:
        data = yaml.safe_load(f)
except FileNotFoundError:
    data = {}
if not isinstance(data, dict):
    data = {}

model_cfg = data.get("model")
if not isinstance(model_cfg, dict):
    model_cfg = {}
    data["model"] = model_cfg

cur_default = str(model_cfg.get("default") or "").strip()
if cur_default and (not known or cur_default.lower() in known):
    chosen_model = known.get(cur_default.lower(), cur_default)
else:
    chosen_model = spec["model"]

model_cfg["default"] = chosen_model
model_cfg["provider"] = "custom"
model_cfg["base_url"] = base_url
model_cfg.setdefault("api_mode", "chat_completions")
if chosen_model == spec["model"]:
    model_cfg["context_length"] = int(spec["context_length"])
    model_cfg["max_tokens"] = int(spec["max_tokens"])
    model_cfg["supports_vision"] = bool(spec["supports_vision"])
else:
    model_cfg.setdefault("context_length", int(spec["context_length"]))
    model_cfg.setdefault("max_tokens", int(spec["max_tokens"]))
    model_cfg.setdefault("supports_vision", bool(spec["supports_vision"]))

plugins = data.get("plugins")
if not isinstance(plugins, dict):
    plugins = {}
    data["plugins"] = plugins
enabled = plugins.get("enabled")
if not isinstance(enabled, list):
    enabled = []
    plugins["enabled"] = enabled
if "qoder-proxy" not in enabled:
    enabled.append("qoder-proxy")
disabled = plugins.get("disabled")
if isinstance(disabled, list) and "qoder-proxy" in disabled:
    disabled.remove("qoder-proxy")

out = yaml.safe_dump(data, sort_keys=False, allow_unicode=True)
print(json.dumps({"yaml": out, "model": chosen_model}))
`;
    const raw = execFileSync(
      py,
      ['-c', pyScript, configPath, JSON.stringify({ ...spec, known_models: [...spec.knownModels] }), baseUrl],
      { encoding: 'utf8', timeout: 8000 }
    );
    const parsed = JSON.parse(raw);
    atomicWrite(configPath, parsed.yaml);
    return parsed.model;
  }

  const pure = updateConfigYamlPureNode(existing, spec, baseUrl);
  atomicWrite(configPath, pure.yaml);
  return pure.model;
}

function syncApiKeyEnv(hermesHome, { writeEnv = true } = {}) {
  if (!writeEnv) return false;
  let key = '';
  try {
    key = fs.readFileSync(API_KEY_FILE, 'utf8').trim();
  } catch {
    return false;
  }
  if (!key) return false;

  const envPath = path.join(hermesHome, '.env');
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  if (/^\s*OPENAI_API_KEY\s*=/m.test(existing)) {
    return false; // Preserve operator's existing key entry
  }
  const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
  const updated = `${prefix}OPENAI_API_KEY=${key}\nOPENAI_BASE_URL=${DEFAULT_BASE_URL}\n`;
  atomicWrite(envPath, updated, 0o600);
  return true;
}

function installPluginFiles(hermesHome) {
  const targetDir = path.join(hermesHome, 'plugins', 'qoder-proxy');
  fs.mkdirSync(targetDir, { recursive: true });
  const files = [
    'plugin.yaml',
    '__init__.py',
    'README.md',
    path.join('skills', 'model-switcher', 'SKILL.md'),
  ];
  for (const rel of files) {
    const src = path.join(PLUGIN_SRC, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(targetDir, rel);
    atomicWrite(dst, fs.readFileSync(src, 'utf8'));
  }
  return targetDir;
}

function setupHermes(options = {}) {
  const hermesHome = resolveHermesHome(options.hermesHome);
  const pluginDir = installPluginFiles(hermesHome);
  const spec = loadDefaultModelSpec(options.model);
  const configPath = path.join(hermesHome, 'config.yaml');
  const effectiveModel = updateConfigYaml(configPath, spec, {
    baseUrl: options.baseUrl || DEFAULT_BASE_URL,
    hermesHome,
  });
  // Refresh spec if an existing model was preserved so reported limits are accurate.
  const finalSpec = effectiveModel === spec.model ? spec : loadDefaultModelSpec(effectiveModel);
  const envUpdated = syncApiKeyEnv(hermesHome, { writeEnv: options.writeEnv !== false });
  return {
    ok: true,
    hermesHome,
    pluginDir,
    configPath,
    model: finalSpec.model,
    contextLength: finalSpec.context_length,
    maxTokens: finalSpec.max_tokens,
    supportsVision: finalSpec.supports_vision,
    envUpdated,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--hermes-home' && argv[i + 1]) opts.hermesHome = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--no-env') opts.writeEnv = false;
    else if (arg === '--json') opts.json = true;
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = setupHermes(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`✅ 已注入 Qoder Proxy 插件到 Hermes：${res.pluginDir}`);
      console.log(`• 配置文件：${res.configPath}`);
      console.log(`• 当前模型：${res.model}（上下文 ${res.contextLength} / 最大输出 ${res.maxTokens} / 可传图 ${res.supportsVision ? '是' : '否'}）`);
      if (res.envUpdated) console.log(`• 已同步本机 API Key 到 ${path.join(res.hermesHome, '.env')}（权限 600）`);
      console.log('• 兼容规则每 1 小时自动同步 /v1/qoder/compat；重启 Hermes 网关后立即生效。');
    }
  } catch (err) {
    console.error(`❌ 注入 Hermes 失败：${err.message}`);
    process.exit(1);
  }
}

module.exports = { setupHermes, resolveHermesHome, updateConfigYaml, installPluginFiles };
