'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');

const { VALID_KEY } = require('./capabilities');

// CLI 1.1.114+ reads model.preferences only from its user config root.
// Use a fresh root for each child, never change the user's settings or copy tokens.
function prepareOutputConfig(home, key, limit, parent = os.tmpdir()) {
  if (typeof key !== 'string' || !VALID_KEY.test(key) || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 393216) throw new Error('Invalid Qoder output configuration');
  const dir = fs.mkdtempSync(path.join(parent,'qorder-output-'));
  const cleanup = () => fs.rmSync(dir,{recursive:true,force:true,maxRetries:2});
  try {
    const config = {model:{preferences:{[key]:{maxTokens:limit}}}};
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify(config),{mode:0o600,flag:'wx'});
    const auth = path.join(home,'.auth');
    if (fs.existsSync(auth)) fs.symlinkSync(auth,path.join(dir,'.auth'),'dir');
    const flags = ['--config-dir',dir];
    const settings = path.join(home,'settings.json');
    if (fs.existsSync(settings)) flags.push('--settings',settings);
    return {flags,cleanup};
  } catch (err) {
    cleanup();
    throw err;
  }
}

function spawnQoder(command, args, options, backend, preference, limit) {
  if (!preference) return spawn(command,args,options);
  const config = prepareOutputConfig(backend.homeDir,preference,limit);
  try {
    const child = spawn(command,[...config.flags,...args],options);
    child.once('close',()=>{
      try { config.cleanup(); } catch { console.warn('Temporary Qoder config cleanup failed'); }
    });
    return child;
  } catch (err) {
    config.cleanup();
    throw err;
  }
}
module.exports = {prepareOutputConfig,spawnQoder};
