const { randomUUID } = require('node:crypto');
const { AppError } = require('./errors');

function responsesInput(body) {
  const bad = () => { throw new AppError(400,'unsupported_input','Send full message history and function calls. Stored responses are unavailable.'); };
  if (body.previous_response_id || body.conversation) bad();
  const input = typeof body.input === 'string' ? [{role:'user',content:body.input}] : body.input;
  if (!Array.isArray(input) || !input.length) bad();
  const messages = body.instructions ? [{role:'system',content:body.instructions}] : [];
  for (const item of input) {
    if (item?.role) messages.push(item);
    else if (item?.type === 'function_call') messages.push({role:'assistant',tool_calls:[
      {id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}}
    ]});
    else if (item?.type === 'function_call_output') messages.push({role:'tool',tool_call_id:item.call_id,content:item.output});
    else bad();
  }
  return messages;
}

function responsesWriter(res,model,stream) {
  const response = {id:'resp_'+randomUUID(),object:'response',created_at:Math.floor(Date.now()/1000),
    status:'in_progress',model,output:[],error:null,store:false};
  let seq = 0;
  function emit(type,data) {
    if (stream) res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:seq++,...data})+'\n\n');
  }
  emit('response.created',{response});
  emit('response.in_progress',{response});
  let item;
  const part = {type:'output_text',text:'',annotations:[]};
  function add(output) {
    item = output;
    emit('response.output_item.added',{output_index:response.output.length,item});
  }
  function done(status='completed') {
    item.status = status;
    emit('response.output_item.done',{output_index:response.output.length,item});
    response.output.push(item);
  }
  function delta(text) {
    if (!item) {
      add({type:'message',role:'assistant',id:'msg_'+randomUUID(),content:[],status:'in_progress'});
      emit('response.content_part.added',{item_id:item.id,output_index:0,content_index:0,part});
    }
    part.text += text;
    emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:text});
  }
  function finish({message,finish_reason},usage) {
    const status = finish_reason === 'length' ? 'incomplete' : 'completed';
    if (usage) response.usage = {input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,total_tokens:usage.total_tokens};
    if (item) {
      const loc = {item_id:item.id,output_index:0,content_index:0};
      emit('response.output_text.done',{...loc,text:part.text});
      emit('response.content_part.done',{...loc,part});
      item.content.push(part);
      done(status);
    }
    for (const call of message.tool_calls || []) {
      add({id:'fc_'+randomUUID(),type:'function_call',status:'in_progress',name:call.function.name,call_id:call.id,arguments:''});
      const loc = {item_id:item.id,output_index:response.output.length};
      item.arguments = call.function.arguments;
      emit('response.function_call_arguments.delta',{...loc,delta:item.arguments});
      emit('response.function_call_arguments.done',{...loc,name:item.name,arguments:item.arguments});
      done();
    }
    response.status = status;
    if (status === 'incomplete') response.incomplete_details = {reason:'max_output_tokens'};
    emit('response.'+status,{response});
    if (stream) res.end();
    else res.json(response);
  }
  return {delta,finish};
}
module.exports = {responsesInput,responsesWriter};
