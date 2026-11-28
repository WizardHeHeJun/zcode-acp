'use strict';

/**
 * Account usage reader for the ZCode coding plan.
 *
 * ZCode stores its OAuth credentials in ~/.zcode/v2/credentials.json, encrypted as
 * `enc:v2:os:<fingerprint>:<iv>.<tag>.<ciphertext>` where the AES-256-GCM key lives
 * in the OS keychain (service "ZCode Credential Encryption", account = sha256 of the
 * absolute credentials path) and is stored base64url encoded.
 *
 * The coding plan quota comes from the ZCode billing endpoint, which needs the ZCode
 * JWT plus the desktop device id (`X-Device-Mid`); without that header the server
 * answers 3001 "parameter error".
 *
 * Everything stays local: the snapshot is built inside this worker and never written
 * into the harness list.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const KEYRING_SERVICE = 'ZCode Credential Encryption';
const REQUEST_TIMEOUT_MS = 8000;
const MAX_LABEL = 80;

let cachedKeyringExport = null;
let cachedKeyringPath = null;

function logErr(msg) {
  try {
    process.stderr.write(`[zcode-usage] ${msg}\n`);
  } catch {}
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const raw = readText(file);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function zcodeHome() {
  const fromEnv = process.env.ZCODE_HOME && process.env.ZCODE_HOME.trim();
  return fromEnv || path.join(os.homedir(), '.zcode');
}

function credentialsPath() {
  return path.join(zcodeHome(), 'v2', 'credentials.json');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function findKeyringAddon(resourcesRoot) {
  const bases = [];
  if (resourcesRoot) bases.push(path.join(resourcesRoot, 'app.asar.unpacked', 'node_modules', '@napi-rs'));
  if (process.env.ZCODE_KEYRING_ADDON && process.env.ZCODE_KEYRING_ADDON.trim()) {
    return process.env.ZCODE_KEYRING_ADDON.trim();
  }
  for (const base of bases) {
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^keyring-/.test(entry.name)) continue;
      const dir = path.join(base, entry.name);
      let files;
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const hit = files.find((name) => /^keyring\..*\.node$/.test(name));
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

function loadKeyring(addonPath) {
  if (cachedKeyringExport && cachedKeyringPath === addonPath) return cachedKeyringExport;
  const mod = { exports: {} };
  process.dlopen(mod, addonPath);
  const exported = mod.exports || {};
  if (!exported.AsyncEntry && !exported.Entry) {
    throw new Error('keyring addon exposes no Entry class');
  }
  cachedKeyringExport = exported;
  cachedKeyringPath = addonPath;
  return exported;
}

async function readKeychainSecret(addonPath, account) {
  const exported = loadKeyring(addonPath);
  const EntryCtor = exported.AsyncEntry || exported.Entry;
  const entry = new EntryCtor(KEYRING_SERVICE, account);
  let value = null;
  if (typeof entry.getPassword === 'function') {
    value = await entry.getPassword();
  } else if (typeof entry.getSecret === 'function') {
    value = await entry.getSecret();
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim();
}

function readFallbackSecret(dir) {
  const fromEnv = process.env.ZCODE_CREDENTIAL_SECRET;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const file = path.join(dir, 'credential-secret');
  const raw = readText(file);
  if (!raw) return null;
  const size = Buffer.byteLength(raw, 'utf8');
  if (size < 32 || size > 4096) return null;
  return raw;
}

function decryptValue(value, key) {
  const prefix = 'enc:v2:os:';
  if (typeof value !== 'string' || !value.startsWith(prefix)) return value;
  const rest = value.slice(prefix.length);
  const colon = rest.indexOf(':');
  if (colon <= 0) throw new Error('malformed credential envelope');
  const payload = rest.slice(colon + 1);
  const parts = payload.split('.');
  if (parts.length !== 3) throw new Error('malformed credential payload');
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  const ciphertext = Buffer.from(parts[2], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('unexpected credential iv/tag length');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function loadCredentialValues(resourcesRoot) {
  const file = credentialsPath();
  const raw = readJson(file);
  if (!raw) return null;
  const dir = path.dirname(file);

  const addonPath = findKeyringAddon(resourcesRoot);
  const account = crypto.createHash('sha256').update(path.resolve(file)).digest('hex');

  return {
    file,
    raw,
    dir,
    account,
    addonPath,
  };
}

async function decryptAll(store) {
  const values = {};
  const raw = store.raw;

  const fallbackSecret = readFallbackSecret(store.dir);
  let key = null;

  if (store.addonPath) {
    try {
      const secret = await readKeychainSecret(store.addonPath, store.account);
      if (secret) key = Buffer.from(secret, 'base64url');
    } catch (err) {
      logErr(`keychain read failed: ${err && err.message ? err.message : err}`);
    }
  }
  if (!key && fallbackSecret) key = sha256(fallbackSecret);

  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    if (!value.startsWith('enc:v2:')) {
      values[name] = value;
      continue;
    }
    if (!key) continue;
    try {
      values[name] = decryptValue(value, key);
    } catch (err) {
      logErr(`decrypt failed for ${name}: ${err && err.message ? err.message : err}`);
    }
  }
  return values;
}

function readDeviceMid() {
  const root = path.join(zcodeHome());
  for (const candidate of [
    path.join(root, 'v2', 'onboarding-record.json'),
    path.join(root, 'v2', 'telemetry-state.json'),
  ]) {
    const json = readJson(candidate);
    if (json && typeof json.deviceMid === 'string' && json.deviceMid.trim()) {
      return json.deviceMid.trim();
    }
  }
  return null;
}

function tokenCandidates(values) {
  const tokens = [];
  const push = (token) => {
    const value = typeof token === 'string' ? token.trim() : '';
    if (value && !tokens.includes(value)) tokens.push(value);
  };
  push(values['zcodejwttoken']);
  push(values['oauth:zai_cn:access_token']);
  push(values['oauth:zai:access_token']);
  push(values['oauth:bigmodel:access_token']);
  const linked = values['oauth:linked_bigmodel'];
  if (typeof linked === 'string' && linked.trim().startsWith('{')) {
    try {
      push(JSON.parse(linked).accessToken);
    } catch {}
  }
  return tokens;
}

async function fetchJson(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json };
  } finally {
    clearTimeout(timer);
  }
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function planNameById(plans) {
  const map = new Map();
  if (!Array.isArray(plans)) return map;
  for (const plan of plans) {
    if (!plan || typeof plan !== 'object') continue;
    const id = plan.plan_id || plan.planId;
    const name = plan.name;
    if (id && typeof name === 'string' && name.trim()) map.set(String(id), name.trim());
  }
  return map;
}

function buildSnapshot(payload) {
  const data = payload && payload.data ? payload.data : null;
  if (!data || typeof data !== 'object') return null;
  const names = planNameById(data.plans);
  const balances = Array.isArray(data.balances) ? data.balances : [];
  const windows = [];
  const seen = new Set();

  for (const bucket of balances) {
    if (!bucket || typeof bucket !== 'object') continue;
    const total = Number(bucket.total_units);
    const remaining = Number(
      bucket.available_units !== undefined && bucket.available_units !== null
        ? bucket.available_units
        : bucket.remaining_units,
    );
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remaining)) continue;
    const percent = clampPercent((remaining / total) * 100);
    if (percent === null) continue;

    const planName = names.get(String(bucket.plan_id || bucket.planId || '')) || '';
    const bucketName = String(bucket.show_name || bucket.showName || '').trim();
    const label = [planName, bucketName].filter(Boolean).join(' · ').slice(0, MAX_LABEL) || '额度';
    if (seen.has(label)) continue;
    seen.add(label);

    const window = { label, remainingPercent: percent };
    const expiresAt = Number(bucket.expires_at);
    const periodEnd = Number(bucket.period_end);
    const resetsAt = Number.isFinite(expiresAt) && expiresAt > 0
      ? expiresAt * 1000
      : (Number.isFinite(periodEnd) && periodEnd > 0 ? periodEnd * 1000 : undefined);
    if (resetsAt !== undefined) window.resetsAt = resetsAt;
    windows.push(window);
  }

  if (windows.length === 0) return null;
  return { updatedAt: Date.now(), windows };
}

async function queryBalance(token, deviceMid, appVersion) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'X-Device-Mid': deviceMid,
  };
  if (appVersion) headers['X-ZCode-App-Version'] = appVersion;

  const urls = [];
  const versions = [];
  if (appVersion) versions.push(appVersion);
  versions.push('4.0.0');
  for (const version of versions) {
    urls.push(`https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=${encodeURIComponent(version)}`);
  }
  urls.push('https://zcode.z.ai/api/v1/zcode-plan/billing/balance');

  for (const url of urls) {
    const res = await fetchJson(url, { headers });
    if (!res.ok || !res.json) continue;
    if (res.json.code !== 0) continue;
    const snapshot = buildSnapshot(res.json);
    if (snapshot) return snapshot;
  }
  return null;
}

async function readUsage(options = {}) {
  const resourcesRoot = options.resourcesRoot || null;
  const appVersion = options.appVersion || null;

  const store = loadCredentialValues(resourcesRoot);
  if (!store) return null;

  const deviceMid = readDeviceMid();
  if (!deviceMid) return null;

  const values = await decryptAll(store);
  const tokens = tokenCandidates(values);
  if (tokens.length === 0) return null;

  for (const token of tokens) {
    try {
      const snapshot = await queryBalance(token, deviceMid, appVersion);
      if (snapshot) return snapshot;
    } catch (err) {
      logErr(`balance query failed: ${err && err.message ? err.message : err}`);
    }
  }
  return null;
}

module.exports = { readUsage };
