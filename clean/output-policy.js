'use strict';
const { cliVersionAtLeast } = require('./version');

const presets = Object.freeze([16384, 32768]);
const extended = Object.freeze([...presets, 65536, 131072, 262144, 393216]);
const modelKeys = new Map([['DeepSeek-Flash','dfmodel'],['DeepSeek-V4-Pro','dmodel']]);

function outputPolicy(model, requested) {
  const known = cliVersionAtLeast(model.cliVersion, '1.1.114');
  const cap = model?.capabilities;
  const fallbackKey = modelKeys.get(model.id);
  const key = known && process.platform === 'darwin'
    ? (cap?.internal_key && Array.isArray(cap.output_options) && cap.output_options.some(n => n > 32768)
      ? cap.internal_key
      : fallbackKey)
    : undefined;
  const options = key
    ? (cap?.output_options?.length ? cap.output_options : extended)
    : known ? presets : null;
  const maximum = options?.at(-1) ?? null;
  const value = maximum && Number.isSafeInteger(requested) && requested > maximum
    ? maximum : requested;
  const exact = presets.includes(value) && known;
  const preference = key && !exact && Number.isSafeInteger(value) && value > 0 ? key : undefined;
  const expected = exact || preference ? value : model.observation?.request_max_tokens ?? null;
  const mode = value !== requested ? 'capped' : exact ? 'preset' : preference ? 'model_preference'
    : value == null ? 'default' : options ? 'unsupported' : 'unknown';
  return {options, maximum, value, expected, mode, preference};
}
module.exports = {outputPolicy};
