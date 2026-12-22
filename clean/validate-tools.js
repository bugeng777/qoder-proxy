'use strict';
const Ajv = require('ajv');
const { AppError } = require('./errors');

const AJV_OPTIONS = { strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false, logger: false };

function schemaTypes(propSchema) {
  if (!propSchema || typeof propSchema !== 'object') return [];
  if (typeof propSchema.type === 'string') return [propSchema.type];
  if (Array.isArray(propSchema.type)) return propSchema.type.filter(t => typeof t === 'string');
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(propSchema[key])) {
      return propSchema[key].flatMap(sub => schemaTypes(sub));
    }
  }
  return [];
}

function coerceValue(val, propSchema) {
  if (!propSchema || typeof propSchema !== 'object') return val;
  const types = schemaTypes(propSchema);

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!types.includes('string')) {
      if (types.includes('integer') && /^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isSafeInteger(n)) return n;
      }
      if (types.includes('number') && trimmed !== '' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
      if (types.includes('boolean')) {
        if (trimmed === 'true') return true;
        if (trimmed === 'false') return false;
      }
      if (types.includes('array') && trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return coerceValue(parsed, propSchema);
        } catch { /* keep raw */ }
      }
      if (types.includes('object') && trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return coerceToolArguments(parsed, propSchema);
          }
        } catch { /* keep raw */ }
      }
    }
  }

  if (Array.isArray(val) && propSchema.items && typeof propSchema.items === 'object') {
    return val.map(item => coerceValue(item, propSchema.items));
  }
  if (val && typeof val === 'object' && !Array.isArray(val) && propSchema.properties) {
    return coerceToolArguments(val, propSchema);
  }
  return val;
}

function coerceToolArguments(args, schema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
    return args;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out = { ...args };
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(out, key)) continue;
    const val = out[key];
    if (val === null && !required.has(key) && !schemaTypes(propSchema).includes('null')) {
      delete out[key];
      continue;
    }
    out[key] = coerceValue(val, propSchema);
  }
  return out;
}

function compileSchema(parameters, name = 'response_format', drafts = new Map()) {
  try {
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) || parameters.$async) throw Error();
    const uri = parameters.$schema || '';
    const Draft = uri.includes('/2020-12/') ? require('ajv/dist/2020') :
      uri.includes('/2019-09/') ? require('ajv/dist/2019') : Ajv;
    if (!drafts.has(Draft)) drafts.set(Draft, new Draft(AJV_OPTIONS));
    const schema = /^https:\/\/json-schema.org\/draft-07\/schema#?$/.test(uri)
      ? { ...parameters, $schema: 'http://json-schema.org/draft-07/schema#' } : parameters;
    return drafts.get(Draft).compile(schema);
  } catch {
    throw new AppError(400, 'invalid_schema', 'Invalid or unsupported schema for ' + name + '.', 'invalid_request_error');
  }
}

function validators(tools) {
  const checks = new Map();
  const schemas = new Map();
  const drafts = new Map();
  for (const { name, parameters } of tools) {
    if (checks.has(name)) throw new AppError(400, 'duplicate_tool', 'Duplicate tool name.');
    checks.set(name, compileSchema(parameters, name, drafts));
    schemas.set(name, parameters);
  }
  return parsed => {
    if (parsed?.type === 'invalid') return 'invalid_tool_output';
    if (parsed?.type !== 'tool_calls') return null;
    for (const call of parsed.toolCalls) {
      const check = checks.get(call.name);
      if (!check) return 'invalid_function';
      if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
        return 'invalid_arguments';
      }
      const coerced = coerceToolArguments(call.arguments, schemas.get(call.name));
      if (check(coerced)) {
        call.arguments = coerced;
      } else {
        return 'invalid_arguments';
      }
    }
    return null;
  };
}

module.exports = { validators, compileSchema, coerceToolArguments };
