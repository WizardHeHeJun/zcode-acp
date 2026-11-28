/*
 * ZCode ACP - logic page (browser sandbox, launch: resident).
 * Detects local ZCode CLI via Node worker and publishes engine metadata with PUT /harnesses.
 */
(function () {
  'use strict';

  var CHANNEL_NAME = 'zcode-acp';
  var HARNESS_ID = 'zcode';
  var DETECT_TIMEOUT_MS = 30000;

  var lastSnapshot = null;
  var inflight = null;
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  async function publishHarness(detectResult) {
    var entry = {
      id: HARNESS_ID,
      available: Boolean(detectResult && detectResult.available),
    };
    if (entry.available) entry.reportsUsage = true;
    if (!entry.available) {
      if (detectResult && detectResult.reason) entry.reason = String(detectResult.reason);
      if (detectResult && detectResult.message) entry.message = String(detectResult.message).slice(0, 200);
    } else {
      if (detectResult.version) entry.version = String(detectResult.version).slice(0, 64);
      if (Array.isArray(detectResult.models) && detectResult.models.length > 0) {
        entry.models = detectResult.models;
      }
      if (Array.isArray(detectResult.modes) && detectResult.modes.length > 0) {
        entry.modes = detectResult.modes;
        if (detectResult.defaultMode) entry.defaultMode = detectResult.defaultMode;
      }
    }

    try {
      var res = await fetch('/harnesses', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ harnesses: [entry] }),
      });
      return { ok: res.ok, status: res.status };
    } catch (err) {
      return { ok: false, status: 0, error: String(err && err.message ? err.message : err) };
    }
  }

  function runDetect() {
    if (inflight) return inflight;
    inflight = (async function () {
      var checkedAt = Date.now();
      try {
        var rpc = await cindy.node.request({
          method: 'detect',
          params: {},
          timeoutMs: DETECT_TIMEOUT_MS,
        });
        if (!rpc || !rpc.ok) {
          var errMsg = (rpc && rpc.message) || 'Worker request failed';
          var failed = {
            available: false,
            reason: 'worker-error',
            message: String(errMsg).slice(0, 200),
            path: null,
            version: null,
            models: [],
            modes: [],
          };
          var pubFail = await publishHarness(failed);
          lastSnapshot = { detect: failed, publish: pubFail, checkedAt: checkedAt, error: errMsg };
          return lastSnapshot;
        }
        var data = rpc.result || {};
        var pub = await publishHarness(data);
        lastSnapshot = { detect: data, publish: pub, checkedAt: checkedAt, error: null };
        return lastSnapshot;
      } catch (err) {
        var msg = String(err && err.message ? err.message : err);
        lastSnapshot = {
          detect: { available: false, reason: 'detect-error', message: msg.slice(0, 200), models: [], modes: [] },
          publish: { ok: false, status: 0 },
          checkedAt: checkedAt,
          error: msg,
        };
        return lastSnapshot;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  if (channel) {
    channel.onmessage = function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'detect-request') {
        channel.postMessage({ type: 'detect-ack', reqId: msg.reqId });
        if (msg.useCache && lastSnapshot) {
          channel.postMessage({ type: 'detect-result', reqId: msg.reqId, snapshot: lastSnapshot });
          return;
        }
        runDetect().then(function (snapshot) {
          channel.postMessage({ type: 'detect-result', reqId: msg.reqId, snapshot: snapshot });
        });
      }
    };
  }

  cindy.onHostMessage(function (msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'harnesses-refresh-requested') {
      runDetect();
      return;
    }
    if (msg.type === 'tool-call') {
      cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: false,
        errorCode: 'UNSUPPORTED',
        message: 'This plugin provides an execution engine (harness) rather than chat tools.',
      });
    }
  });

  runDetect();
})();
