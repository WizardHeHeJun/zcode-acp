'use strict';

/**
 * JSON-RPC stdio worker for zcode-acp.
 * Detects local ZCode CLI, standalone Node.js runtime, version, and available models via our ACP bridge.
 */

const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, execFileSync } = require('node:child_process');
const { resolveZCode, killTree } = require('./resolve-zcode.cjs');
const { readUsage } = require('./usage.cjs');

const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_MODES = new Set(['default', 'acceptEdits', 'auto', 'plan']);
const USAGE_TTL_MS = 30_000;

let usageCache = { at: 0, value: null };

async function usageSnapshot() {
  const now = Date.now();
  if (usageCache.at > 0 && now - usageCache.at < USAGE_TTL_MS) return usageCache.value;
  let value = null;
  try {
    const resolved = resolveZCode();
    const resourcesRoot = resolved && resolved.entryPath
      ? path.dirname(path.dirname(resolved.entryPath))
      : null;
    value = await readUsage({
      resourcesRoot,
      appVersion: process.env.ZCODE_APP_VERSION || null,
    });
  } catch (err) {
    process.stderr.write(`[zcode-usage] ${err && err.message ? err.message : err}\n`);
    value = null;
  }
  usageCache = { at: Date.now(), value };
  return value;
}

function reply(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function readVersion(resolved) {
  try {
    const out = execFileSync(resolved.nodePath, [resolved.entryPath, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const m = String(out || '').trim().match(/\d+\.\d+\.\d+[^\s]*/);
    return m ? m[0] : String(out || '').trim().slice(0, 64) || null;
  } catch {
    return null;
  }
}

function probeBridge(resolved) {
  return new Promise((resolve) => {
    const bridgePath = path.join(__dirname, 'zcode-acp.cjs');
    let settled = false;
    let child;

    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      resolve(res);
    };

    try {
      child = spawn(resolved.nodePath, [bridgePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) });
      return;
    }

    const timer = setTimeout(() => {
      done({ ok: false, error: 'Timed out probing ZCode ACP bridge.' });
    }, 15000);

    let buf = '';
    let stderr = '';
    let initRes = null;

    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.on('error', (err) => {
      done({ ok: false, error: String(err && err.message ? err.message : err) });
    });

    child.on('exit', (code) => {
      if (!settled) {
        done({ ok: false, error: stderr.trim() || `ZCode bridge exited with code ${code}` });
      }
    });

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }

        if (msg.id === 1) {
          if (msg.error) {
            done({ ok: false, error: msg.error.message || 'initialize failed' });
            return;
          }
          initRes = msg.result || {};
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: { cwd: os.tmpdir(), mcpServers: [] },
          }) + '\n');
        } else if (msg.id === 2) {
          if (msg.error) {
            done({ ok: false, error: msg.error.message || 'session/new failed' });
            return;
          }
          const r = msg.result || {};
          const configOptions = Array.isArray(r.configOptions) ? r.configOptions : [];
          const modelOpt = configOptions.find((c) => c.category === 'model' || c.id === 'model');
          const thoughtOpt = configOptions.find((c) => c.category === 'thought_level' || c.id === 'thought_level');
          const modeOpt = configOptions.find((c) => c.category === 'mode' || c.id === 'mode');

          const efforts = [];
          if (thoughtOpt && Array.isArray(thoughtOpt.options)) {
            for (const o of thoughtOpt.options) {
              const v = String(o.value || '');
              if (VALID_EFFORTS.has(v) && !efforts.includes(v)) efforts.push(v);
            }
          }
          const defaultEffort = thoughtOpt && VALID_EFFORTS.has(String(thoughtOpt.currentValue || ''))
            ? String(thoughtOpt.currentValue)
            : undefined;

          const models = [];
          const seen = new Set();
          if (modelOpt && Array.isArray(modelOpt.options)) {
            for (const o of modelOpt.options) {
              const id = String(o.value || '').trim();
              if (!id || seen.has(id) || id.length > 256) continue;
              seen.add(id);
              const entry = { id, name: String(o.name || id).slice(0, 200) };
              if (efforts.length > 0) entry.efforts = efforts;
              if (defaultEffort) entry.defaultEffort = defaultEffort;
              models.push(entry);
            }
          }

          const modes = [];
          if (modeOpt && Array.isArray(modeOpt.options)) {
            for (const o of modeOpt.options) {
              const v = String(o.value || '');
              if (VALID_MODES.has(v) && !modes.includes(v)) modes.push(v);
            }
          }
          const defaultMode = modeOpt && VALID_MODES.has(String(modeOpt.currentValue || ''))
            ? String(modeOpt.currentValue)
            : 'default';

          done({
            ok: true,
            version: initRes?.agentInfo?.version || null,
            models: models.slice(0, 200),
            modes,
            defaultMode,
          });
        }
      }
    });

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    }) + '\n');
  });
}

async function detect() {
  const resolved = resolveZCode();
  if (!resolved.ok) {
    return {
      available: false,
      reason: resolved.reason || 'not-installed',
      message: resolved.message || 'ZCode CLI not found.',
      path: resolved.entryPath || null,
      nodePath: null,
      version: null,
      models: [],
      modes: [],
      defaultMode: null,
      needsCliLogin: false,
    };
  }

  const cliVersion = readVersion(resolved);
  const probe = await probeBridge(resolved);
  if (!probe.ok) {
    return {
      available: false,
      reason: 'probe-failed',
      message: (probe.error || 'Could not start ZCode app-server.').slice(0, 200),
      path: resolved.entryPath,
      nodePath: resolved.nodePath,
      version: cliVersion,
      models: [],
      modes: [],
      defaultMode: null,
      needsCliLogin: false,
    };
  }

  const models = probe.models || [];
  return {
    available: true,
    reason: null,
    message: null,
    path: resolved.entryPath,
    nodePath: resolved.nodePath,
    version: (probe.version || cliVersion || '').slice(0, 64) || null,
    models,
    modes: probe.modes || ['default', 'acceptEdits', 'auto', 'plan'],
    defaultMode: probe.defaultMode || 'default',
    needsCliLogin: models.length === 0,
    loginCommand: `"${resolved.nodePath}" "${resolved.entryPath}" login bigmodel`,
  };
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  try {
    if (req.method === 'detect') {
      const result = await detect();
      reply({ jsonrpc: '2.0', id, result });
      return;
    }
    if (req.method === 'usage') {
      const result = await usageSnapshot();
      reply({ jsonrpc: '2.0', id, result: result || null });
      return;
    }
    reply({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err && err.message ? err.message : err) },
    });
  }
});
