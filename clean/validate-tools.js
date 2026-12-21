'use strict';
const Ajv = require('ajv');
const {AppError} = require('./errors');

const AJV_OPTIONS = {strict:false, validateFormats:false, ownProperties:true, addUsedSchema:false, logger:false};

function compileSchema(parameters, name = 'response_format', drafts = new Map()) {
  try {
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) || parameters.$async) throw Error();
    const uri = parameters.$schema || '';
    const Draft = uri.includes('/2020-12/') ? require('ajv/dist/2020') :
      uri.includes('/2019-09/') ? require('ajv/dist/2019') : Ajv;
    if (!drafts.has(Draft)) drafts.set(Draft, new Draft(AJV_OPTIONS));
    const schema = /^https:\/\/json-schema.org\/draft-07\/schema#?$/.test(uri)
      ? {...parameters, $schema:'http://json-schema.org/draft-07/schema#'} : parameters;
    return drafts.get(Draft).compile(schema);
  } catch {
    throw new AppError(400,'invalid_schema','Invalid or unsupported schema for '+name+'.','invalid_request_error');
  }
}

function validators(tools) {
  const checks = new Map();
  const drafts = new Map();
  for(const {name,parameters} of tools){
    if(checks.has(name)) throw new AppError(400,'duplicate_tool','Duplicate tool name.');
    checks.set(name, compileSchema(parameters, name, drafts));
  }
  return parsed => {
    if(parsed?.type==='invalid') return 'invalid_tool_output';
    if(parsed?.type!=='tool_calls') return null;
    for(const call of parsed.toolCalls){
      const check=checks.get(call.name);
      if(!check) return 'invalid_function';
      const args=call.arguments;
      if(!args || typeof args!=='object' || Array.isArray(args) || !check(args)) return 'invalid_arguments';
    }
    return null;
  };
}
module.exports={validators, compileSchema};
