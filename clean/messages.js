'use strict';

const express = require('express');
const {randomUUID} = require('node:crypto');
const {AppError} = require('./errors');
const {validateAnthropicMessagesRequest} = require('./anthropic');

function requireField(ok, message) {
  if (!ok) throw new AppError(400, 'invalid_request', message, 'invalid_request_error');
}
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const string = x => typeof x === 'string' && x.length > 0;

function textAndImages(parts, images) {
  if (typeof parts === 'string') return parts;
  requireField(Array.isArray(parts), 'Expected a string or content blocks.');
  const blocks = parts.map(p => {
    if (p?.type === 'text' && typeof p.text === 'string') return {type:'text',text:p.text};
    if (images && p?.type === 'document' && p.source && typeof p.source === 'object') return p;
    requireField(images && p?.type === 'image' && p.source?.type === 'base64', 'Unsupported content block.');
    return p;
  });
  return blocks.some(b => b.type === 'image' || b.type === 'document') ? blocks : blocks.map(b=>b.text).join('\n');
}

function chatBody(body, count) {
  validateAnthropicMessagesRequest(body);
  requireField(string(body.model), 'model is required.');
  requireField(count || (Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0), 'Expected positive max_tokens.');
  requireField(body.stream === undefined || typeof body.stream === 'boolean', 'Invalid stream.');
  requireField(body.stop_sequences === undefined || (Array.isArray(body.stop_sequences) && body.stop_sequences.length <= 4 && body.stop_sequences.every(s => typeof s === 'string' && s.length > 0)), 'Invalid stop_sequences.');
  const messages = [];
  const outstanding = new Set();
  if (body.system != null) messages.push({role:'system',content:textAndImages(body.system,false)});
  for (const {role,content} of body.messages) {
    requireField(role === 'user' || role === 'assistant','Use top-level system for system instructions.');
    requireField(Array.isArray(content) || typeof content === 'string','Invalid message content.');
    const parts = typeof content === 'string' ? [{type:'text',text:content}] : content;
    const calls = [], regular = [];
    for (const p of parts) {
      if (role === 'assistant' && p?.type === 'tool_use') {
        requireField(string(p.id) && !outstanding.has(p.id) && string(p.name) && object(p.input),'Invalid tool_use.');
        outstanding.add(p.id);
        calls.push({type:'function',id:p.id,function:{name:p.name,arguments:JSON.stringify(p.input)}});
      } else if (role === 'user' && p?.type === 'tool_result') {
        requireField(!regular.length && outstanding.delete(p.tool_use_id),'Expected a matching tool_use before tool_result.');
        let value = textAndImages(p.content ?? '',true);
        if (p.is_error) value = typeof value === 'string' ? '[error] '+value : [{type:'text',text:'[error]'},...value];
        messages.push({role:'tool',tool_call_id:p.tool_use_id,content:value});
      } else if (role === 'assistant' && ['thinking','redacted_thinking'].includes(p?.type)) {
        // Opaque Claude reasoning blocks cannot be replayed on Qoder.
        continue;
      } else regular.push(p);
    }
    if (role === 'user') requireField(!outstanding.size,'Missing tool_result for the preceding assistant call.');
    if (regular.length || calls.length) messages.push({role,content:textAndImages(regular,role==='user'),
      ...(calls.length ? {tool_calls:calls} : {})});
  }
  requireField(count || !outstanding.size,'Missing tool_result.');
  requireField(body.tools === undefined || Array.isArray(body.tools),'Invalid tools.');
  const tools = (body.tools || []).map(t => {
    requireField(string(t?.name) && object(t.input_schema),'Only client tools with input_schema are supported.');
    return {type:'function',function:{name:t.name,description:t.description,parameters:t.input_schema,strict:t.strict}};
  });
  const choice = body.tool_choice || {type:'auto'};
  requireField(['auto','any','tool','none'].includes(choice.type),'Invalid tool_choice.');
  const tool_choice = choice.type === 'tool' ? {type:'function',function:{name:choice.name}}
    : choice.type === 'any' ? 'required' : choice.type;
  return {model:body.model,messages,tools,tool_choice,max_tokens:body.max_tokens,
    parallel_tool_calls:!choice.disable_parallel_tool_use,stream:body.stream,stream_options:{include_usage:true},
    ...(body.stop_sequences?.length ? {stop:body.stop_sequences} : {}),
    context_window:body.context_window,thinking:body.thinking,reasoning_effort:body.output_config?.effort};
}

function errorBody(status,message) {
  const type = ({401:'authentication_error',403:'permission_error',404:'not_found_error',
    413:'request_too_large',429:'rate_limit_error',529:'overloaded_error'})[status]
    || (status >= 500 ? 'api_error' : 'invalid_request_error');
  return {type:'error',error:{type,message:message || 'Request failed.'}};
}
function reason(stop) {
  return stop === 'tool_calls' ? 'tool_use' : stop === 'length' ? 'max_tokens' : 'end_turn';
}
function start(model,usage) {
  return {type:'message',id:'msg_'+randomUUID().replaceAll('-',''),model,role:'assistant',
    content:[],stop_reason:null,stop_sequence:null,
    usage:{input_tokens:usage?.prompt_tokens ?? 0,output_tokens:usage?.completion_tokens ?? 0}};
}
function fromChat(data) {
  const result = start(data.model,data.usage);
  const {message,finish_reason} = data.choices[0];
  result.stop_reason = reason(finish_reason);
  if (message.reasoning_content) result.content.push({type:'thinking',thinking:message.reasoning_content,signature:''});
  if (message.content) result.content.push({type:'text',text:message.content});
  for (const c of message.tool_calls || []) {
    result.content.push({type:'tool_use',id:c.id,name:c.function.name,input:JSON.parse(c.function.arguments)});
  }
  return result;
}

// The local chat writer emits one complete SSE frame per write, with one
// complete tool_calls delta after validation. Preserve live text delivery.
function adaptResponse(req,res,next) {
  const json = res.json.bind(res);
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  let index = 0, textOpen = false, thinkingOpen = false, stop = 'stop', usage, started = false;
  res.json = data => json(data?.error ? errorBody(res.statusCode,data.error.message)
    : data?.choices ? fromChat(data) : data);
  function emit(type,fields={}) {
    return write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
  }
  function closeBlock() {
    emit('content_block_stop',{index:index++});
    textOpen = false;
    thinkingOpen = false;
  }
  res.write = frame => {
    if (!String(frame).startsWith('data: ')) return write(frame);
    const chunk = JSON.parse(String(frame).slice(6));
    if (!started) {
      started = true;
      emit('message_start',{message:start(chunk.model)});
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices[0];
    if (!choice) return true;
    if (choice.finish_reason) stop = choice.finish_reason;
    const delta = choice.delta;
    if (delta.reasoning_content) {
      if (textOpen) closeBlock();
      if (!thinkingOpen) emit('content_block_start',{index,content_block:{type:'thinking',thinking:''}});
      thinkingOpen = true;
      emit('content_block_delta',{index,delta:{type:'thinking_delta',thinking:delta.reasoning_content}});
    }
    if (delta.content) {
      if (thinkingOpen) closeBlock();
      if (!textOpen) emit('content_block_start',{index,content_block:{type:'text',text:''}});
      textOpen = true;
      emit('content_block_delta',{index,delta:{type:'text_delta',text:delta.content}});
    }
    for (const c of delta.tool_calls || []) {
      if (thinkingOpen || textOpen) closeBlock();
      emit('content_block_start',{index,content_block:{type:'tool_use',id:c.id,name:c.function.name,input:{}}});
      emit('content_block_delta',{index,delta:{type:'input_json_delta',partial_json:c.function.arguments}});
      closeBlock();
    }
    return true;
  };
  res.end = (...args) => {
    if (!started) return end(...args);
    if (String(args[0]).trim() !== 'data: [DONE]') {
      emit('error',{error:errorBody(502,'Upstream stream interrupted.').error});
    } else {
      if (thinkingOpen || textOpen) closeBlock();
      emit('message_delta',{delta:{stop_reason:reason(stop),stop_sequence:null},
        usage:{input_tokens:usage?.prompt_tokens ?? 0, output_tokens:usage?.completion_tokens ?? 0}});
      emit('message_stop');
    }
    return end();
  };
  next();
}

function installMessages(app) {
  app.post(['/v1/messages','/v1/messages/count_tokens'],adaptResponse,express.json({limit:'20mb'}),(req,res,next)=>{
    const count = req.path.endsWith('/count_tokens');
    const body = chatBody(req.body,count);
    if (count) {
      // The CLI provides no standalone tokenizer. Label this approximation explicitly.
      const bytes = Buffer.byteLength(JSON.stringify([body.messages,body.tools]));
      return res.set('X-Qoder-Token-Count','estimate').json({input_tokens:Math.max(1,Math.ceil(bytes/4))});
    }
    req.body = body;
    req.url = '/v1/chat/completions';
    next();
  });
}
module.exports = {installMessages};
