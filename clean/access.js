'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { timingSafeEqual, randomBytes } = require('node:crypto');

function loadKey() {
  const dir = path.join(os.homedir(), '.local', 'state', 'qorder-local');
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const file = path.join(dir, 'api-key');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, randomBytes(32).toString('hex') + '\n', {flag:'wx', mode:0o600});
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw Error('API key must be a private file (0600)');
  }
  const key = fs.readFileSync(file, 'utf8').trim();
  if (key.length < 32) throw Error('Invalid local API key');
  return key;
}

function bearer(key) {
  if (!key || !key.trim()) throw Error('API key required');
  const expected = Buffer.from('Bearer ' + key);
  return (req,res,next) => {
    const anthropic = /^\/v1\/messages(?:\/count_tokens)?\/?$/.test(req.path);
    const actual = Buffer.from(req.get('authorization') || (anthropic && req.get('x-api-key') ? 'Bearer '+req.get('x-api-key') : ''));
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return next();
    res.set('WWW-Authenticate','Bearer').status(401).json({
      ...(anthropic ? {type:'error'} : {}),
      error: {type:'authentication_error',code:'invalid_api_key',message:'Invalid API key.'}
    });
  };
}
module.exports = { loadKey, bearer };
