(function () {
  'use strict';

  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('zcode-acp') : null;
  var statusEl = document.getElementById('status');
  var recheckBtn = document.getElementById('recheck');
  var detailsEl = document.getElementById('details');
  var modelsWrapEl = document.getElementById('models-wrap');
  var modelsEl = document.getElementById('models');
  var loginHintEl = document.getElementById('login-hint');
  var loginCmdEl = document.getElementById('login-cmd');
  var noteEl = document.getElementById('note');

  var reqCounter = 0;
  var activeReq = null;

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function addMeta(label, value, isMono) {
    var k = document.createElement('div');
    k.className = 'label';
    k.textContent = label;
    var v = document.createElement('div');
    if (isMono) v.className = 'mono';
    v.textContent = value;
    detailsEl.appendChild(k);
    detailsEl.appendChild(v);
  }

  function render(snapshot) {
    clearEl(detailsEl);
    clearEl(modelsEl);
    modelsWrapEl.style.display = 'none';
    loginHintEl.style.display = 'none';

    var d = snapshot && snapshot.detect ? snapshot.detect : null;
    if (!d) {
      statusEl.className = 'badge';
      statusEl.textContent = '检测中…';
      return;
    }

    if (d.available) {
      if (d.needsCliLogin) {
        statusEl.className = 'badge warn';
        statusEl.textContent = '待 CLI 登录';
        loginHintEl.style.display = 'block';
        loginCmdEl.textContent = d.loginCommand || 'zcode login bigmodel';
      } else {
        statusEl.className = 'badge ok';
        statusEl.textContent = '就绪';
      }
      if (d.version) addMeta('版本', d.version, true);
      if (d.path) addMeta('CLI 入口', d.path, true);
      if (d.nodePath) addMeta('Node 运行时', d.nodePath, true);
      if (Array.isArray(d.modes) && d.modes.length) {
        addMeta('工作模式', d.modes.join(' / '), false);
      }
      if (Array.isArray(d.models) && d.models.length) {
        modelsWrapEl.style.display = 'block';
        d.models.forEach(function (m) {
          var chip = document.createElement('span');
          chip.className = 'chip';
          chip.textContent = m.name || m.id;
          modelsEl.appendChild(chip);
        });
      }
      if (snapshot.publish && !snapshot.publish.ok) {
        noteEl.textContent = '检测成功，但同步给 Cindy 失败（HTTP ' + (snapshot.publish.status || '0') + '），请稍后重试。';
      } else {
        noteEl.textContent = '通过 ZCode 官方 app-server 协议桥接为 ACP 执行引擎，支持流式输出、工具调用与权限确认。';
      }
    } else {
      statusEl.className = 'badge err';
      statusEl.textContent = d.reason === 'not-installed' ? '未安装' : '不可用';
      if (d.path) addMeta('CLI 入口', d.path, true);
      if (d.message) addMeta('原因', d.message, false);
      noteEl.textContent = '请确认本机已安装 ZCode 客户端与 Node.js，然后点击重新检测。';
    }
  }

  function requestDetect(useCache) {
    if (!channel) {
      statusEl.className = 'badge err';
      statusEl.textContent = '插件后台未连接';
      return;
    }
    var reqId = 'req-' + (++reqCounter) + '-' + Date.now();
    activeReq = reqId;
    recheckBtn.disabled = true;
    statusEl.className = 'badge';
    statusEl.textContent = '检测中…';

    var acked = false;
    var retries = 0;
    var send = function () {
      if (activeReq !== reqId || acked) return;
      channel.postMessage({ type: 'detect-request', reqId: reqId, useCache: Boolean(useCache) });
      retries++;
      if (retries < 10) {
        setTimeout(send, 400);
      } else if (!acked && activeReq === reqId) {
        recheckBtn.disabled = false;
        statusEl.className = 'badge err';
        statusEl.textContent = '后台未响应';
      }
    };

    channel.onmessage = function (ev) {
      var msg = ev && ev.data;
      if (!msg || msg.reqId !== reqId) return;
      if (msg.type === 'detect-ack') {
        acked = true;
      } else if (msg.type === 'detect-result') {
        acked = true;
        recheckBtn.disabled = false;
        render(msg.snapshot);
      }
    };

    send();
  }

  recheckBtn.addEventListener('click', function () {
    requestDetect(false);
  });

  requestDetect(true);
})();
