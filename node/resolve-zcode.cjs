'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveNodeExecutable() {
  const isWin = process.platform === 'win32';
  const candidates = [];

  if (process.env.ZCODE_NODE_PATH && process.env.ZCODE_NODE_PATH.trim()) {
    candidates.push(process.env.ZCODE_NODE_PATH.trim());
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const binName = isWin ? 'node.exe' : 'node';
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, binName));
  }

  if (isWin) {
    candidates.push('C:\\Program Files\\nodejs\\node.exe');
    candidates.push('D:\\nodejs\\node.exe');
    candidates.push('C:\\Program Files (x86)\\nodejs\\node.exe');
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
    }
  } else {
    candidates.push('/opt/homebrew/bin/node');
    candidates.push('/usr/local/bin/node');
    candidates.push('/usr/bin/node');
  }

  for (const c of [...new Set(candidates)]) {
    if (isFile(c)) return c;
  }
  return null;
}

function resolveZCodeEntry() {
  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const candidates = [];

  if (process.env.ZCODE_CLI_PATH && process.env.ZCODE_CLI_PATH.trim()) {
    candidates.push(process.env.ZCODE_CLI_PATH.trim());
  }

  if (isWin) {
    candidates.push('D:\\zcode\\resources\\glm\\zcode.cjs');
    candidates.push('C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs');
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    }
    candidates.push(path.join(home, 'AppData', 'Local', 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs');
    candidates.push(path.join(home, 'Applications', 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'));
  } else {
    candidates.push('/opt/ZCode/resources/glm/zcode.cjs');
    candidates.push('/opt/ZCode/app/resources/glm/zcode.cjs');
    candidates.push('/usr/lib/zcode/resources/glm/zcode.cjs');
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, 'zcode.cjs'));
    if (!isWin) candidates.push(path.join(dir, 'zcode'));
  }

  for (const c of [...new Set(candidates)]) {
    if (isFile(c)) return c;
  }
  return null;
}

function resolveBuiltinProviderConfig(entryPath) {
  if (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && isFile(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)) {
    return process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  }
  if (!entryPath) return null;
  const entryDir = path.dirname(entryPath);
  const candidates = [
    path.join(entryDir, 'provider', 'zcode-builtin.json'),
    path.resolve(entryDir, '..', 'config', 'provider', 'zcode-builtin.json'),
    path.resolve(entryDir, '..', '..', 'config', 'provider', 'zcode-builtin.json'),
  ];
  for (const c of candidates) {
    if (isFile(c)) return c;
  }
  return null;
}

function resolvePersonalProviderConfig() {
  if (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE && process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE.trim()) {
    return process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE.trim();
  }
  return path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
}

function buildZCodeEnv(entryPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'NODE_OPTIONS' ||
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper === 'NODE_CHANNEL_FD' ||
      upper === 'NODE_CHANNEL_SERIALIZATION_MODE' ||
      upper === 'NODE_UNIQUE_ID' ||
      upper === 'CINDY_NODE_BOOTSTRAP'
    ) {
      delete env[key];
    }
  }
  const builtinCfg = resolveBuiltinProviderConfig(entryPath);
  const personalCfg = resolvePersonalProviderConfig();
  if (builtinCfg && !env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinCfg;
  }
  if (personalCfg && !env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) {
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalCfg;
  }
  return env;
}

function resolveZCode() {
  const entryPath = resolveZCodeEntry();
  if (!entryPath) {
    return { ok: false, reason: 'not-installed', message: 'ZCode CLI (zcode.cjs) not found on this computer.' };
  }
  const nodePath = resolveNodeExecutable();
  if (!nodePath) {
    return {
      ok: false,
      reason: 'node-not-found',
      entryPath,
      message: 'Standalone Node.js runtime not found. Install Node.js 18+ or set ZCODE_NODE_PATH.',
    };
  }
  return {
    ok: true,
    nodePath,
    entryPath,
    builtinConfigPath: resolveBuiltinProviderConfig(entryPath),
    personalConfigPath: resolvePersonalProviderConfig(),
  };
}

function spawnZCode(resolved, args, options = {}) {
  const env = buildZCodeEnv(resolved.entryPath);
  return spawn(resolved.nodePath, [resolved.entryPath, ...args], {
    windowsHide: true,
    env,
    ...options,
  });
}

function killTree(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      try { child.kill(); } catch {}
    }
    return;
  }
  try {
    child.kill(signal);
  } catch {}
}

module.exports = {
  resolveZCode,
  spawnZCode,
  killTree,
};
