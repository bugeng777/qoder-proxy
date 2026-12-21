'use strict';

function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cliVersionAtLeast(version, minimum = '1.1.114') {
  const actual = parseSemver(version);
  const target = parseSemver(minimum);
  if (!actual || !target) return false;
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== target[i]) return actual[i] > target[i];
  }
  return true;
}

module.exports = { parseSemver, cliVersionAtLeast };
