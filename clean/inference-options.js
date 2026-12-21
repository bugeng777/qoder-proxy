'use strict';
const {AppError}=require('./errors');
const {cliVersionAtLeast}=require('./version');
const DEFAULT_BUDGET=4096;
const WINDOWS=Object.freeze([200000,1000000]);

function contextOptions(route) {
  if (!cliVersionAtLeast(route?.cliVersion, '1.1.114')) return null;
  if (Array.isArray(route?.capabilities?.context_windows) && route.capabilities.context_windows.length) {
    return route.capabilities.context_windows;
  }
  return ['DeepSeek-Flash','DeepSeek-V4-Pro'].includes(route.id) ? WINDOWS : null;
}

function clientThinking(body, client, claudeCode = false) {
  const value=body.thinking ?? body.enable_thinking ?? body.enableThinking;
  const mode=typeof value==='object' && value!==null ? value.type : value;
  client.thinking = typeof mode==='boolean' ? (mode?'enabled':'disabled') : mode;
  client.thinkingBudget=body.thinking_budget ?? body.thinkingBudget ?? value?.budget_tokens;
  // CC Switch converts Claude thinking to reasoning_effort, omitting it when off.
  // Only infer the missing toggle for identified Claude Code requests.
  if (claudeCode && value == null && client.thinkingBudget == null) {
    client.thinking = client.reasoningEffort && client.reasoningEffort !== 'none' ? 'enabled' : 'disabled';
    if (client.reasoningEffort === 'xhigh') client.reasoningEffort = 'max';
  }
  if (client.reasoningEffort==='none') {
    client.thinking ??= 'disabled';
    client.reasoningEffort=undefined;
  }
  if (value!=null && client.thinking==null && client.thinkingBudget==null) {
    throw new AppError(400,'invalid_thinking','Invalid thinking mode.','invalid_request_error');
  }
}

function applyInferenceOptions(route,opts) {
  const windows=contextOptions(route);
  if(windows && opts.contextWindow!=null && !windows.includes(opts.contextWindow)){
    throw new AppError(400,'unsupported_context_window','Use context_window '+windows.join(' or ')+', or omit it.','invalid_request_error');
  }
  // CLI 1.1.114 exits before inference for --thinking enabled without a budget.
  if(opts.thinking==='enabled' && opts.thinkingBudget==null){
    opts.thinkingBudget=Math.min(DEFAULT_BUDGET,(opts.maxOutputTokens ?? 32768)-1);
  }
}
module.exports={contextOptions,clientThinking,applyInferenceOptions,DEFAULT_BUDGET};
