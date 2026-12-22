'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { AppError } = require('./errors');
const { extractRequestOptions } = require('./app');
const {contextOptions,clientThinking,applyInferenceOptions}=require('./inference-options');
const { outputPolicy } = require('./output-policy');
const { MODELS, REASONING_EFFORTS } = require('./models');
const { acceptsImages } = require('./images');
const { createModelStats } = require('./model-stats');

const defaults = () => ({defaultModel:'auto', concurrency:2, timeout:300, profiles:{}});
function check(ok, message) {
  if (!ok) throw new AppError(400,'invalid_request',message,'invalid_request_error');
}
function number(value, max, name) {
  check(Number.isSafeInteger(value) && value > 0 && value <= max, name+' 需为 1 到 '+max+' 之间的整数');
  return value;
}
function tokens(o) {
  for (const [k,title] of [['thinkingBudget','思考预算'],['contextWindow','上下文窗口'],['maxOutputTokens','最大输出']]) {
    if (o[k] != null) number(o[k], 2147483647, title);
  }
  if (o.thinking != null) check(['enabled','disabled','auto','adaptive'].includes(o.thinking),'无效的思考模式');
  if (o.reasoningEffort != null) check(REASONING_EFFORTS.includes(o.reasoningEffort),'无效的思考强度');
  if (o.thinkingBudget != null) {
    check(!o.thinking || o.thinking === 'enabled','固定预算仅适用于开启思考');
    if (o.maxOutputTokens) check(o.thinkingBudget < o.maxOutputTokens,'思考预算必须小于最大输出');
  }
  if (o.contextWindow && o.maxOutputTokens) check(o.maxOutputTokens <= o.contextWindow,'最大输出不能超过上下文窗口');
  return o;
}
function validate(data) {
  const validName = id => typeof id === 'string' && /^[\w][\w.:-]{0,127}$/.test(id) && id !== '__proto__';
  check(validName(data.defaultModel),'默认模型无效');
  const profiles = {};
  for (const [id,p] of Object.entries(data.profiles)) {
    check(validName(id),'模型名无效');
    const {thinking,thinkingBudget,reasoningEffort,contextWindow,maxOutputTokens} = p;
    profiles[id] = tokens({thinking,thinkingBudget,reasoningEffort,contextWindow,maxOutputTokens,
      override:p.override === true, images:p.images !== false});
  }
  return {defaultModel:data.defaultModel, profiles, concurrency:number(data.concurrency,16,'并发数'),
    timeout:number(data.timeout,3600,'超时秒数')};
}

function resolveRequest(config,route,body,claudeCode=false) {
  const model = route.id;
  const profile = Object.hasOwn(config.profiles,model) ? config.profiles[model] : {};
  const client = extractRequestOptions(body);
  client.maxOutputTokens ??= body.max_completion_tokens;
  client.contextWindow ??= body.context_length;
  clientThinking(body,client,claudeCode);
  const opts = {timeoutMs:config.timeout*1000};
  for (const key of ['thinking','thinkingBudget','reasoningEffort','contextWindow','maxOutputTokens']) {
    opts[key] = profile.override ? profile[key] ?? client[key] : client[key] ?? profile[key];
  }
  // Mode and fixed budget form a single policy. Never re-enable a disabled mode by accident.
  const preferred = profile.override ? profile : client;
  if (preferred.thinkingBudget && !preferred.thinking) opts.thinking = 'enabled';
  if (opts.thinking && opts.thinking !== 'enabled') opts.thinkingBudget = undefined;
  if (opts.thinking === 'disabled') opts.reasoningEffort = undefined;
  if (opts.thinkingBudget) opts.thinking = 'enabled';
  // A client selecting 200K must not inherit a 384K output budget.
  // Keep explicitly conflicting requests invalid rather than rewriting them.
  let output = outputPolicy(route, opts.maxOutputTokens);
  if (!profile.override && client.maxOutputTokens == null && opts.contextWindow === 200000 &&
      output.preference && output.value > opts.contextWindow) {
    const stop = output.options.filter(n=>n < opts.contextWindow).at(-1);
    output = {...outputPolicy(route,stop),mode:'capped'};
  }
  opts.maxOutputTokens = output.value;
  if (output.preference && output.value > 200000) opts.contextWindow ??= 1000000;
  applyInferenceOptions(route,opts);
  return {opts:tokens(opts),output};
}

function resolveOptions(config,model,body) {
  return resolveRequest(config,MODELS.find(m=>m.id===model) ?? {id:model},body).opts;
}

function preferences(file, { statsFile = null, seedLogFile = null } = {}) {
  let config = file && fs.existsSync(file) ? validate(JSON.parse(fs.readFileSync(file,'utf8'))) : defaults();
  const modelStats = createModelStats({ file: statsFile, seedLogFile });
  const initialSnap = modelStats.snapshot();
  const stats = {
    started: Date.now(),
    since: initialSnap.since,
    updatedAt: initialSnap.updatedAt,
    active: 0,
    waiting: 0,
    success: 0,
    failed: 0,
    totals: initialSnap.totals,
    models: initialSnap.models,
  };
  function syncStats() {
    const snap = modelStats.snapshot();
    stats.since = snap.since;
    stats.updatedAt = snap.updatedAt;
    stats.totals = snap.totals;
    stats.models = snap.models;
  }
  function resetStats() {
    modelStats.reset();
    stats.success = 0;
    stats.failed = 0;
    delete stats.last;
    syncStats();
  }
  function save(data) {
    const next = validate(data);
    if (next.defaultModel !== config.defaultModel) check(MODELS.some(m=>m.id===next.defaultModel),'请重新选择可用模型');
    if (file) {
      const tmp = file+'.'+randomUUID();
      try {
        fs.writeFileSync(tmp,JSON.stringify(next,null,2),{flag:'wx',mode:0o600});
        fs.renameSync(tmp,file);
      } finally { fs.rmSync(tmp,{force:true}); }
    }
    config = next;
    api.drain?.();
  }
  function track(req,res,next) {
    const start = Date.now();
    res.once('close',()=>{
      const ok = res.writableFinished && res.statusCode < 400 && !res.locals.failed;
      const bucket = ok ? 'success' : 'failed';
      stats[bucket]++;
      const model = res.locals.model;
      if (!model) return;
      const ms = Math.max(0, Date.now() - start);
      const obs = res.locals.obs || {};
      modelStats.record({
        model,
        ok,
        ms,
        tools: obs.tools || 0,
        retries: obs.retries || 0,
        credits: obs.credits ?? null,
      });
      syncStats();
      stats.last = {
        model,
        ms,
        ok,
        tools: obs.tools || 0,
        retries: obs.retries || 0,
        ...(typeof obs.credits === 'number' ? { credits: obs.credits } : {}),
        ...res.locals.options,
      };
    });
    next();
  }
  const api = {get config(){return config;},stats,save,track,resetStats};
  return api;
}

// Only the menu bar child has this pipe. No settings or stats HTTP endpoint.
function connectMenu(child,prefs,prober=null,cliStatus=null) {
  child.stdin.on('error',()=>{});
  const lines = createInterface({input:child.stdout});
  async function writeSnapshot(extra = {}) {
    const models = MODELS.map(m => {
      const cap = m.capabilities;
      return {
        id: m.id,
        vision: acceptsImages(m.id, m),
        contextWindows: contextOptions(m),
        outputOptions: outputPolicy(m).options,
        category: cap?.category ?? null,
        summary: cap?.summary ?? null,
        reasoning: cap?.reasoning ?? null,
        thinkingControllable: cap?.thinking_controllable ?? null,
        internalKey: cap?.internal_key ?? null,
        toolFormat: cap?.tool_format ?? null,
        latencyMs: cap?.latency_ms ?? null,
        probedAt: m.probedAt ?? null,
      };
    });
    const probe = prober ? prober.getStatus() : null;
    const cli = cliStatus ? await cliStatus.fetchStatus().catch(() => null) : null;
    if (child.stdin.writable) {
      child.stdin.write(JSON.stringify({models,config:prefs.config,stats:prefs.stats,probe,cliStatus:cli,...extra})+'\n');
    }
  }
  prefs.notifyMenu = () => { writeSnapshot({ saved: false }).catch(() => {}); };
  lines.on('line',async line=>{
    let error;
    let saved = false;
    let hermesResult;
    try {
      const message = JSON.parse(line);
      if (message.save) { prefs.save(message.save); saved=true; }
      if (message.resetStats && typeof prefs.resetStats === 'function') { prefs.resetStats(); }
      if (message.probeModels && prober) {
        prober.check({ force: message.force === true, ignoreSchedule: true, background: true }).catch(() => {});
      }
      if (message.checkCliUpdate && cliStatus) {
        await cliStatus.fetchStatus({ checkUpdate: true, force: true }).catch(() => {});
      }
      if (message.updateCli && cliStatus) {
        cliStatus.runUpdate().then(() => writeSnapshot({ saved: false })).catch(() => {});
      }
      if (message.setupHermes) {
        const { setupHermes } = require('../scripts/setup-hermes');
        const info = setupHermes();
        hermesResult = {
          ok: true,
          message: `已注入插件到 ${info.pluginDir}\n当前模型：${info.model}（上下文 ${info.contextLength.toLocaleString('en-US')} / 输出 ${info.maxTokens.toLocaleString('en-US')}）\n兼容规则将每 1 小时自动同步，重启 Hermes 网关后生效。`,
        };
      }
    } catch(e) {
      if (line.includes('setupHermes')) {
        hermesResult = { ok: false, message: `注入 Hermes 失败：${e.message || '请检查配置文件'}` };
      } else {
        error = e instanceof AppError ? e.message : '设置保存失败，请检查配置文件';
      }
    }
    await writeSnapshot({ error, saved, hermesResult });
  });
}
module.exports = {preferences,resolveOptions,resolveRequest,connectMenu};
