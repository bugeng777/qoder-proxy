'use strict';
const {createHash}=require('node:crypto');
const { acceptsImages } = require('./images');
const { REASONING_EFFORTS } = require('./models');
const {contextOptions,DEFAULT_BUDGET}=require('./inference-options');
const { outputPolicy } = require('./output-policy');

function outputTest(sample, id) {
  const run = sample?.output_tests?.[id];
  if (!run || !/^\d{4}-\d{2}-\d{2}$/.test(run.date) ||
      !['stop','length'].includes(run.finish_reason) ||
      ![run.request_tokens,run.characters,run.matching_prefix_characters].every(n=>Number.isSafeInteger(n) && n>0) ||
      run.matching_prefix_characters > run.characters) return null;
  return {date:run.date,request_tokens:run.request_tokens,characters:run.characters,
    matching_prefix_characters:run.matching_prefix_characters,finish_reason:run.finish_reason};
}

function modelInfo(model, config) {
  const {id, observation:sampled, capabilities:cap, probedAt} = model;
  const profile = config.profiles[id];
  const opts = profile ?? {};
  const vision = acceptsImages(id, model) && profile?.images !== false;
  const configured = opts.maxOutputTokens ?? null;
  const policy = outputPolicy(model, configured);
  const windows = contextOptions(model);
  const extended = policy.maximum > 32768;
  const narrow = extended && !profile?.override && configured > 200000
    ? policy.options.filter(n=>n<200000).at(-1) : null;
  const info = {
    id, object:'model', created:0, owned_by:'qoder', name:id,
    is_default:id === config.defaultModel,
    context_window:opts.contextWindow ?? null,
    context_length:opts.contextWindow ?? null,
    context_window_options:windows,
    max_context_tokens:windows?.at(-1) ?? null,
    max_completion_tokens:policy.maximum,
    supported_endpoints:['/v1/chat/completions','/v1/responses','/v1/messages'],
    supported_parameters:['context_window','max_tokens','max_completion_tokens','max_output_tokens',
      'thinking','thinking_budget','reasoning_effort','max_retries','stream','tools','tool_choice','response_format','stop'],
    output_policy:{
      max_request_tokens:policy.maximum,guaranteed_output_tokens:null,
      inherited_output_at_200k:narrow,
      incremental_text_above_tokens:extended ? 32768 : null,
      timeout_seconds:config.timeout,
      timeout_resets_on_text_above_tokens:extended ? 32768 : null,
      chat_truncation_finish_reason:'length',responses_truncation_status:'incomplete'
    },
    thinking_modes:['auto','adaptive','enabled','disabled'],
    reasoning_effort_options:REASONING_EFFORTS,
    default_enabled_thinking_budget:DEFAULT_BUDGET,
    max_output_tokens:policy.maximum,
    expected_request_max_tokens:policy.expected,
    max_output_tokens_options:policy.options,
    input_modalities:vision ? ['text','image'] : ['text'],
    output_modalities:['text'],
    capabilities:{
      vision, streaming:true, tools:true,
      reasoning:cap?.reasoning ?? (windows ? true : null),
      ...(cap?.thinking_controllable != null ? {thinking_controllable:cap.thinking_controllable} : {}),
      tool_call_mode:'prompt',
      ...(cap?.tool_format ? {tool_format:cap.tool_format} : {}),
    },
    ...(cap?.category ? {category:cap.category} : {}),
    ...(cap?.summary ? {summary:cap.summary} : {}),
    ...(cap?.internal_key ? {internal_key:cap.internal_key} : {}),
    ...(probedAt ? {probed_at:probedAt} : {}),
    defaults:{
      context_window:opts.contextWindow ?? null,
      max_output_tokens:configured,
      thinking:opts.thinking ?? null,
      thinking_budget:opts.thinkingBudget ?? null,
      reasoning_effort:opts.reasoningEffort ?? null,
      priority:profile?.override ? 'proxy' : 'client'
    },
    observed:sampled ? {
      cli_version:sampled.cli_version, date:sampled.date,
      output_test:outputTest(sampled,id),
      fallback_request_max_tokens:sampled.request_max_tokens, context_accounting_tokens:sampled.context_accounting_tokens
    } : null
  };
  const revision=createHash('sha256').update(JSON.stringify(info)).digest('hex').slice(0,20);
  return {...info,model_revision:revision};
}
module.exports = {modelInfo};
