'use strict';

/**
 * ZCode-to-ACP v1 stdio bridge (`harnesses[].entry`).
 *
 * Speaks standard ACP v1 JSON-RPC 2.0 on process.stdin / process.stdout to Cindy,
 * while driving the locally installed ZCode CLI (`zcode.cjs app-server`) over its
 * native ZCode Protocol stdio channel.
 */

const os = require('node:os');
const readline = require('node:readline');
const { execFileSync } = require('node:child_process');
const { resolveZCode, spawnZCode, killTree } = require('./resolve-zcode.cjs');

const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const NOT_FOUND_EXIT_CODE = 127;
const REMOTE_WORKSPACE_EXIT_CODE = 78;

function logErr(msg) {
  try {
    process.stderr.write(`[zcode-acp] ${msg}\n`);
  } catch {}
}

function sendAcp(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {}
}

function readZCodeVersion(resolved) {
  try {
    const out = execFileSync(resolved.nodePath, [resolved.entryPath, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const m = String(out || '').trim().match(/\d+\.\d+\.\d+[^\s]*/);
    return m ? m[0] : String(out || '').trim().slice(0, 64) || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function mapAcpModeToZCode(mode) {
  switch (String(mode || '')) {
    case 'plan': return 'plan';
    case 'acceptEdits':
    case 'accept-edits':
    case 'edit': return 'edit';
    case 'auto': return 'auto';
    case 'yolo':
    case 'bypassPermissions': return 'yolo';
    case 'guarded': return 'guarded';
    case 'default':
    case 'build':
    default: return 'build';
  }
}

function mapZCodeModeToAcp(mode) {
  switch (String(mode || '')) {
    case 'plan': return 'plan';
    case 'edit': return 'acceptEdits';
    case 'auto': return 'auto';
    case 'yolo': return 'yolo';
    case 'build':
    case 'guarded':
    default: return 'default';
  }
}

function encodeModelId(item) {
  if (!item) return null;
  if (typeof item === 'string') return item;
  const providerId = item.providerId || item.provider || '';
  const modelId = item.modelId || item.id || '';
  if (providerId && modelId) return `${providerId}/${modelId}`;
  return modelId || null;
}

function decodeModelId(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  const slash = s.indexOf('/');
  if (slash > 0) {
    return {
      providerId: s.slice(0, slash),
      modelId: s.slice(slash + 1),
    };
  }
  return null;
}

function buildConfigOptionsFromSnapshot(settings) {
  const options = [];
  const modelInfo = settings && settings.model ? settings.model : {};
  const availableModels = Array.isArray(modelInfo.available) ? modelInfo.available : [];
  const currentModelId = encodeModelId(modelInfo.current) || (availableModels[0] ? encodeModelId(availableModels[0]) : '');

  if (availableModels.length > 0) {
    const modelChoices = [];
    const seen = new Set();
    for (const m of availableModels) {
      const val = encodeModelId(m);
      if (!val || seen.has(val)) continue;
      seen.add(val);
      const label = (m && (m.name || m.displayName || m.label || m.modelId)) || val;
      modelChoices.push({ value: val, name: String(label) });
    }
    if (modelChoices.length > 0) {
      options.push({
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: currentModelId || modelChoices[0].value,
        options: modelChoices,
      });
    }
  }

  const thoughtInfo = settings && settings.thoughtLevel ? settings.thoughtLevel : {};
  const availableThoughts = Array.isArray(thoughtInfo.available) ? thoughtInfo.available : [];
  const thoughtChoices = [];
  for (const t of availableThoughts) {
    const val = typeof t === 'string' ? t : (t && (t.value || t.id));
    if (val && VALID_EFFORTS.has(String(val))) {
      thoughtChoices.push({ value: String(val), name: String(val) });
    }
  }
  if (thoughtChoices.length > 0) {
    const curThought = thoughtInfo.current && VALID_EFFORTS.has(String(thoughtInfo.current))
      ? String(thoughtInfo.current)
      : thoughtChoices[0].value;
    options.push({
      type: 'select',
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: curThought,
      options: thoughtChoices,
    });
  }

  const currentMode = mapZCodeModeToAcp(settings && settings.mode ? settings.mode.current : 'build');
  const modeChoices = [
    { value: 'default', name: 'Build (Default)', description: 'Standard mode with confirmations.' },
    { value: 'acceptEdits', name: 'Edit', description: 'Auto-approve file edits.' },
    { value: 'auto', name: 'Auto', description: 'Auto-approve safe operations.' },
    { value: 'plan', name: 'Plan', description: 'Read-only planning mode.' },
  ];
  options.push({
    type: 'select',
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    currentValue: modeChoices.some((m) => m.value === currentMode) ? currentMode : 'default',
    options: modeChoices,
  });

  return {
    configOptions: options,
    modes: {
      currentModeId: modeChoices.some((m) => m.value === currentMode) ? currentMode : 'default',
      availableModes: modeChoices.map((m) => ({ id: m.value, name: m.name, description: m.description })),
    },
  };
}

function mapAcpMcpServers(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return undefined;
  const out = [];
  for (const s of mcpServers) {
    if (!s || typeof s !== 'object' || !s.name) continue;
    if (s.type === 'http' || s.type === 'sse') {
      if (!s.url) continue;
      const headers = Array.isArray(s.headers)
        ? s.headers.filter((h) => h && h.name).map((h) => ({ name: String(h.name), value: String(h.value ?? '') }))
        : [];
      out.push({ name: String(s.name), type: s.type, url: String(s.url), headers });
    } else if (s.command) {
      const args = Array.isArray(s.args) ? s.args.map(String) : [];
      const env = Array.isArray(s.env)
        ? s.env.filter((e) => e && e.name).map((e) => ({ name: String(e.name), value: String(e.value ?? '') }))
        : [];
      out.push({ name: String(s.name), command: String(s.command), args, env });
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractPromptText(promptBlocks) {
  if (typeof promptBlocks === 'string') return promptBlocks;
  if (!Array.isArray(promptBlocks)) return '';
  const parts = [];
  for (const block of promptBlocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource' && block.resource && typeof block.resource.text === 'string') {
      const uri = block.resource.uri ? `[${block.resource.uri}]\n` : '';
      parts.push(uri + block.resource.text);
    } else if (block.type === 'resource_link' && block.uri) {
      parts.push(`[Resource: ${block.name || block.uri}](${block.uri})`);
    }
  }
  return parts.join('\n\n').trim();
}

function formatZCodeError(errObj, resolved) {
  const rawMsg = (errObj && (errObj.underlyingErrorMessage || errObj.message || errObj.detail)) || 'ZCode turn failed';
  const code = errObj && errObj.code ? String(errObj.code) : '';
  if (code === 'CONFIGURATION_ERROR' || /select a model/i.test(rawMsg)) {
    const cmd = resolved ? `"${resolved.nodePath}" "${resolved.entryPath}" login bigmodel` : 'zcode login bigmodel';
    return `${rawMsg}. ZCode CLI has no standalone model/credentials configured yet. Run once in terminal: ${cmd} (or login zai), then retry.`;
  }
  return String(rawMsg);
}

class ZCodeAppServerClient {
  constructor(resolved) {
    this.resolved = resolved;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
    this.eventHandlers = new Set();
    this.serverRequestHandler = null;
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    this.child = spawnZCode(this.resolved, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stderr.on('data', (d) => {
      const txt = d.toString().trim();
      if (txt) logErr(`app-server stderr: ${txt}`);
    });

    this.child.on('error', (err) => {
      const e = new Error(`Failed to spawn ZCode app-server: ${err.message}`);
      if (this.readyReject) {
        this.readyReject(e);
        this.readyReject = null;
      }
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    });

    this.child.on('exit', (code, signal) => {
      const e = new Error(`ZCode app-server exited (${code ?? signal})`);
      if (this.readyReject) {
        this.readyReject(e);
        this.readyReject = null;
      }
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
      this.child = null;
    });

    let buf = '';
    this.child.stdout.on('data', (chunk) => {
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
        this.handleMessage(msg);
      }
    });

    return this.readyPromise;
  }

  handleMessage(msg) {
    if (msg.method === 'startup/storageState') {
      if (msg.params && msg.params.phase === 'ready' && this.readyResolve) {
        this.readyResolve();
        this.readyResolve = null;
        this.readyReject = null;
      }
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(String(msg.id));
      if (p) {
        this.pending.delete(String(msg.id));
        if (msg.error) {
          const err = new Error(msg.error.message || 'ZCode RPC error');
          err.code = msg.error.code;
          err.data = msg.error.data;
          p.reject(err);
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      this.handleServerRequest(msg);
      return;
    }

    if (msg.method) {
      for (const fn of this.eventHandlers) {
        try { fn(msg); } catch (err) { logErr(`event handler error: ${err.message}`); }
      }
    }
  }

  async handleServerRequest(msg) {
    if (msg.method === 'session/requestRuntimePreferences') {
      this.writeRaw({ id: msg.id, result: { nativeSearchEnhancementsEnabled: true } });
      return;
    }
    if (msg.method === 'session/readReplyLanguage') {
      this.writeRaw({ id: msg.id, result: {} });
      return;
    }
    if (this.serverRequestHandler) {
      try {
        const result = await this.serverRequestHandler(msg);
        if (result !== undefined) {
          this.writeRaw({ id: msg.id, result });
          return;
        }
      } catch (err) {
        this.writeRaw({ id: msg.id, error: { code: -32603, message: String(err.message || err) } });
        return;
      }
    }
    this.writeRaw({ id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
  }

  writeRaw(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {}
  }

  async request(method, params) {
    await this.start();
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeRaw({ id, method, params });
    });
  }

  onNotification(fn) {
    this.eventHandlers.add(fn);
    return () => this.eventHandlers.delete(fn);
  }

  stop() {
    if (this.child) {
      killTree(this.child);
      this.child = null;
    }
  }
}

function main() {
  if (process.argv.includes('--cindy-remote-workspace') || process.argv.includes('--cindy-guest-workspace')) {
    logErr('Remote/guest workspace mode is not enabled for this local ZCode plugin.');
    process.exit(REMOTE_WORKSPACE_EXIT_CODE);
    return;
  }

  const resolved = resolveZCode();
  if (!resolved.ok) {
    logErr(resolved.message);
    process.exit(NOT_FOUND_EXIT_CODE);
    return;
  }

  const zcodeVersion = readZCodeVersion(resolved);
  const client = new ZCodeAppServerClient(resolved);
  const sessions = new Map();
  const acpClientRequests = new Map();
  let acpOutgoingId = 1;

  function requestAcpClient(method, params) {
    const id = `zcode-bridge-${acpOutgoingId++}`;
    return new Promise((resolve, reject) => {
      acpClientRequests.set(id, { resolve, reject });
      sendAcp({ jsonrpc: '2.0', id, method, params });
    });
  }

  client.serverRequestHandler = async (msg) => {
    if (msg.method !== 'interaction/requestPermission') return undefined;
    const p = msg.params || {};
    const sessionId = p.sessionId;
    const rawOptions = Array.isArray(p.options) ? p.options : [];

    const acpOptions = rawOptions.length > 0
      ? rawOptions.map((o) => ({
          optionId: String(o.optionId),
          name: String(o.name || o.optionId),
          kind: o.kind === 'allow_always' ? 'allow_always'
            : (o.response && o.response.decision === 'allow') ? 'allow_once'
            : 'reject_once',
        }))
      : [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ];

    try {
      const resp = await requestAcpClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: String(p.toolCallId || p.requestId || 'perm'),
          title: String(p.toolName || 'Tool'),
          rawInput: p.input !== undefined ? p.input : {},
        },
        options: acpOptions,
      });

      const outcome = resp && resp.outcome;
      if (outcome && outcome.outcome === 'selected') {
        const matched = rawOptions.find((o) => String(o.optionId) === String(outcome.optionId));
        if (matched && matched.response) return matched.response;
        const isAllow = /allow/i.test(String(outcome.optionId));
        return { decision: isAllow ? 'allow' : 'deny' };
      }
      return { decision: 'deny', reason: 'Cancelled by user' };
    } catch {
      return { decision: 'deny', reason: 'Permission request failed' };
    }
  };

  client.onNotification((msg) => {
    if (msg.method !== 'session/event' || !msg.params) return;
    const ev = msg.params;
    const sessionId = ev.sessionId;
    const st = sessions.get(sessionId);
    if (!st) return;

    const payload = ev.payload || {};

    if (ev.type === 'part.delta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      if (payload.field === 'reasoning') {
        sendAcp({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: delta },
            },
          },
        });
      } else if (!payload.field || payload.field === 'text') {
        if (st.activeTurn) st.activeTurn.emittedText = true;
        sendAcp({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: delta },
            },
          },
        });
      }
      return;
    }

    if (ev.type === 'tool.updated') {
      const toolCallId = String(payload.toolCallId || '');
      if (!toolCallId) return;
      const title = String(payload.toolName || 'Tool');
      const kind = String(payload.kind || '');
      let status = 'in_progress';
      if (kind === 'scheduled') status = 'pending';
      else if (kind === 'completed' || kind === 'succeeded') status = 'completed';
      else if (kind === 'failed' || kind === 'error' || kind === 'cancelled') status = 'failed';

      const isNew = !st.seenToolCalls.has(toolCallId);
      st.seenToolCalls.add(toolCallId);
      const update = {
        sessionUpdate: isNew ? 'tool_call' : 'tool_call_update',
        toolCallId,
        title,
        status,
      };
      if (payload.input !== undefined) update.rawInput = payload.input;
      if (payload.output !== undefined) update.rawOutput = payload.output;
      else if (payload.result !== undefined) update.rawOutput = payload.result;
      else if (payload.error !== undefined) update.rawOutput = payload.error;

      sendAcp({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      });
      return;
    }

    if (ev.type === 'turn.completed') {
      const turn = st.activeTurn;
      if (turn) {
        st.activeTurn = null;
        if (!turn.emittedText && typeof payload.response === 'string' && payload.response.length > 0) {
          sendAcp({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: payload.response },
              },
            },
          });
        }
        turn.resolve({ stopReason: turn.cancelled ? 'cancelled' : 'end_turn' });
      }
      return;
    }

    if (ev.type === 'turn.failed') {
      const turn = st.activeTurn;
      if (turn) {
        st.activeTurn = null;
        if (turn.cancelled) {
          turn.resolve({ stopReason: 'cancelled' });
        } else {
          turn.reject(new Error(formatZCodeError(payload.error, resolved)));
        }
      }
    }
  });

  async function handleAcpRequest(req) {
    const { id, method, params } = req;
    const p = params || {};

    try {
      if (method === 'initialize') {
        await client.start();
        sendAcp({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: true },
            },
            agentInfo: { name: 'ZCode CLI', version: zcodeVersion },
          },
        });
        return;
      }

      if (method === 'session/new') {
        const cwd = p.cwd || os.tmpdir();
        const mcpServers = mapAcpMcpServers(p.mcpServers);
        const createParams = {
          workspace: { workspacePath: cwd, workspaceKey: cwd },
          persistence: 'deferred',
          titleGenerationEnabled: false,
        };
        if (mcpServers) createParams.mcpServers = mcpServers;

        const created = await client.request('session/create', createParams);
        const sessionId = created && created.session && created.session.sessionId;
        if (!sessionId) throw new Error('ZCode session/create did not return sessionId');

        const sub = await client.request('session/subscribe', {
          sessionId,
          deliveryKind: 'desktop-continuous',
          includeSnapshot: true,
        });

        const settings = (sub && sub.snapshot && sub.snapshot.settings) || created.settings || {};
        sessions.set(sessionId, { settings, activeTurn: null, seenToolCalls: new Set() });

        const { configOptions, modes } = buildConfigOptionsFromSnapshot(settings);
        sendAcp({
          jsonrpc: '2.0',
          id,
          result: { sessionId, configOptions, modes },
        });
        return;
      }

      if (method === 'session/load') {
        const sessionId = p.sessionId;
        const cwd = p.cwd || os.tmpdir();
        const mcpServers = mapAcpMcpServers(p.mcpServers);
        const resumeParams = {
          sessionId,
          workspace: { workspacePath: cwd, workspaceKey: cwd },
        };
        if (mcpServers) resumeParams.mcpServers = mcpServers;

        const resumed = await client.request('session/resume', resumeParams);
        const sub = await client.request('session/subscribe', {
          sessionId,
          deliveryKind: 'desktop-continuous',
          includeSnapshot: true,
        });

        const settings = (sub && sub.snapshot && sub.snapshot.settings) || (resumed && resumed.settings) || {};
        sessions.set(sessionId, { settings, activeTurn: null, seenToolCalls: new Set() });

        const { configOptions, modes } = buildConfigOptionsFromSnapshot(settings);
        sendAcp({
          jsonrpc: '2.0',
          id,
          result: { configOptions, modes },
        });
        return;
      }

      if (method === 'session/set_mode') {
        const sessionId = p.sessionId;
        const zMode = mapAcpModeToZCode(p.modeId);
        await client.request('session/setMode', { sessionId, mode: zMode });
        sendAcp({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'session/set_config_option') {
        const sessionId = p.sessionId;
        const configId = String(p.configId || '');
        const value = String(p.value || '');
        const st = sessions.get(sessionId);

        if (configId === 'model') {
          const decoded = decodeModelId(value);
          if (!decoded) throw new Error(`Invalid ZCode model id: ${value}`);
          await client.request('session/setModel', { sessionId, model: decoded });
        } else if (configId === 'thought_level' || configId === 'thinking') {
          await client.request('session/setThoughtLevel', { sessionId, thoughtLevel: value });
        } else if (configId === 'mode') {
          await client.request('session/setMode', { sessionId, mode: mapAcpModeToZCode(value) });
        }

        const { configOptions } = buildConfigOptionsFromSnapshot(st ? st.settings : {});
        for (const opt of configOptions) {
          if (opt.id === configId || opt.category === configId) opt.currentValue = value;
        }
        sendAcp({ jsonrpc: '2.0', id, result: { configOptions } });
        return;
      }

      if (method === 'session/prompt') {
        const sessionId = p.sessionId;
        const st = sessions.get(sessionId);
        if (!st) throw new Error(`Unknown sessionId: ${sessionId}`);
        if (st.activeTurn) throw new Error('A prompt is already running for this session');

        const content = extractPromptText(p.prompt);
        const turnPromise = new Promise((resolve, reject) => {
          st.activeTurn = { resolve, reject, emittedText: false, cancelled: false };
        });

        try {
          await client.request('session/send', { sessionId, content });
        } catch (err) {
          st.activeTurn = null;
          throw err;
        }

        const result = await turnPromise;
        sendAcp({ jsonrpc: '2.0', id, result });
        return;
      }

      if (method === 'session/cancel') {
        const sessionId = p.sessionId;
        const st = sessions.get(sessionId);
        if (st && st.activeTurn) st.activeTurn.cancelled = true;
        try {
          await client.request('session/stop', { sessionId });
        } catch {}
        if (id !== undefined) sendAcp({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (id !== undefined) {
        sendAcp({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (id !== undefined) {
        sendAcp({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: String(err && err.message ? err.message : err) },
        });
      }
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const pending = acpClientRequests.get(String(msg.id));
      if (pending) {
        acpClientRequests.delete(String(msg.id));
        if (msg.error) pending.reject(new Error(msg.error.message || 'Client RPC error'));
        else pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method) {
      handleAcpRequest(msg);
    }
  });

  const shutdown = () => {
    client.stop();
    process.exit(0);
  };

  rl.on('close', shutdown);
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const sig of signals) process.on(sig, shutdown);
}

main();
