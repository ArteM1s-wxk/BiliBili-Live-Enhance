// ==UserScript==
// @name         Bilibili Live Danmaku Shell
// @namespace    https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance
// @version      0.2.4
// @description  为 Bilibili 直播间弹幕输入框增加类 Shell 的历史记录、搜索翻页与快捷编辑功能
// @author       ArteM1s-wxk
// @match        https://live.bilibili.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  // 最早期的日志，验证脚本是否被注入
  console.log('%c[BiliDanmakuShell] %c脚本已注入，等待页面就绪...',
    'color:#00a1d6;font-weight:bold', 'color:inherit');

  const LOG_PREFIX = '[BiliDanmakuShell]';
  const CONFIG = {
    STORAGE_PREFIX: 'bili_live_danmaku_shell',
    // 本地存储的硬上限；面板显示多少由设置里的 historyLimit 决定，互不影响
    MAX_HISTORY: 1000,
    MAX_PINS: 50,
    HISTORY_PANEL_LIMIT: 10,
    TOAST_DURATION: 2000,
    OBSERVER_DEBOUNCE_MS: 300,
    // knownInput 注册表的最低分：低于它说明既没有弹幕语义、也不在聊天区
    KNOWN_INPUT_MIN_SCORE: 45,
    // 发送确认的三次采样时刻（毫秒）：站点清空输入框才算发送成功
    SEND_CONFIRM_DELAYS: [0, 350, 1200],
    _debug: false,
  };

  // ── Room ID ────────────────────────────────────────────────────

  function getRoomId() {
    var parts = window.location.pathname.split('/').filter(Boolean);
    var last = parts[parts.length - 1];
    if (/^\d+$/.test(last)) return last;
    // 也检查倒数第二段（如 /blanc/123456）
    if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 2])) {
      return parts[parts.length - 2];
    }
    return '_global';
  }

  function storageKey(base) {
    return CONFIG.STORAGE_PREFIX + '_' + base + '_' + getRoomId();
  }

  // SPA 站内切换直播间不会刷新页面：storageKey 已经指向新房间，
  // 但 Manager 内存里还是上一个房间的数据。所以每次交互前校验一次。
  var _loadedRoomId = null;

  function ensureRoomContext() {
    var current = getRoomId();
    if (current === _loadedRoomId) return;
    _loadedRoomId = current;
    HistoryManager.load();
    PinManager.load();
    UI.hideAllPanels();
    // 换房间后弹幕框很可能是新节点，缓存作废
    resolveKnownInput(true);
  }

  // ── Time & Data helpers ───────────────────────────────────────

  // 历史条目 { text, ts }；旧版本存的是纯字符串，迁移时 ts 记 0（面板不显示时间）
  function normalizeHistoryEntry(item) {
    if (typeof item === 'string') {
      var s = item.trim();
      return s ? { text: s, ts: 0 } : null;
    }
    if (item && typeof item.text === 'string') {
      var t = item.text.trim();
      if (!t) return null;
      var ts = Number(item.ts);
      return { text: t, ts: isFinite(ts) && ts > 0 ? ts : 0 };
    }
    return null;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatTimeAgo(ts) {
    if (!ts) return '';
    var now = Date.now();
    var diff = Math.max(0, now - ts);
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    var d = new Date(ts);
    var today = new Date(now);
    if (d.toDateString() === today.toDateString()) {
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    if (d.toDateString() === new Date(now - 86400000).toDateString()) return '昨天';
    if (diff < 7 * 86400000) return Math.floor(diff / 86400000) + ' 天前';
    if (d.getFullYear() === today.getFullYear()) {
      return (d.getMonth() + 1) + '月' + d.getDate() + '日';
    }
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function formatFullTime(ts) {
    if (!ts) return '';
    try {
      var d = new Date(ts);
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
        ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    } catch (e) {
      return '';
    }
  }

  function formatStamp(d) {
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  // ── 导入 / 导出 ───────────────────────────────────────────────
  //
  // 数据只在本地 Tampermonkey 存储里，导出成 JSON 方便备份/换浏览器。
  // 导入只合并到当前房间：按文本去重，时间戳保留较新的；不访问网络。

  function buildExportPayload() {
    return {
      app: 'bili-live-danmaku-shell',
      version: '0.2.4',
      exportedAt: new Date().toISOString(),
      roomId: getRoomId(),
      history: HistoryManager.toExport(),
      pins: PinManager.toExport(),
    };
  }

  function startDownload(filename, data) {
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.setProperty('display', 'none', 'important');
    // 面板打开时程序化触发下载，不应被当成“点击面板外部”而关闭面板
    a.setAttribute('data-bds-ignore-outside', '1');
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      if (a.parentNode) a.remove();
    }, 0);
  }

  var _importInput = null;

  function readJSONFile(onSuccess, onError) {
    if (_importInput && _importInput.parentNode) _importInput.remove();
    var input = document.createElement('input');
    _importInput = input;
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.setProperty('display', 'none', 'important');
    // 选择文件期间保持面板打开：这次程序化 click 不算点外部
    input.setAttribute('data-bds-ignore-outside', '1');

    function cleanup() {
      if (input.parentNode) input.remove();
      if (_importInput === input) _importInput = null;
    }

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) {
        cleanup();
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        cleanup();
        onError('文件过大（超过 5MB）');
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        cleanup();
        onSuccess(String(reader.result));
      };
      reader.onerror = function () {
        cleanup();
        onError('读取文件失败');
      };
      reader.readAsText(file);
    });
    input.addEventListener('cancel', cleanup);
    document.body.appendChild(input);
    input.click();
  }

  function validateImportPayload(data) {
    if (!data || typeof data !== 'object') return '文件内容不是有效 JSON 对象';
    if (!Array.isArray(data.history)) return '缺少 history 数组';
    if (data.history.length > 5000) return '历史条目过多（最多 5000）';
    if (data.pins !== undefined && !Array.isArray(data.pins)) return 'pins 必须是数组';
    return '';
  }

  function exportCurrentRoom(onDone) {
    var msg;
    try {
      var payload = buildExportPayload();
      startDownload('bili-danmaku-' + payload.roomId + '-' + formatStamp(new Date()) + '.json', payload);
      msg = '已导出 ' + payload.history.length + ' 条历史、' + payload.pins.length + ' 条收藏';
      UI.showToast(msg);
      if (onDone) onDone({ ok: true, message: msg });
      return true;
    } catch (err) {
      console.warn(LOG_PREFIX, '导出失败：', err);
      msg = '导出失败：' + (err && err.message ? err.message : err);
      UI.showToast(msg);
      if (onDone) onDone({ ok: false, message: msg });
      return false;
    }
  }

  function importCurrentRoom(onDone) {
    function fail(msg) {
      UI.showToast(msg);
      if (onDone) onDone({ ok: false, message: msg });
    }
    readJSONFile(function (text) {
      var data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        fail('导入失败：文件不是有效 JSON');
        return;
      }
      var invalid = validateImportPayload(data);
      if (invalid) {
        fail('导入失败：' + invalid);
        return;
      }
      var addedHistory = HistoryManager.mergeEntries(data.history);
      var addedPins = PinManager.mergePins(data.pins || []);
      // 命令导入保持原样：导入后收起面板；面板按钮导入则保留面板并显示结果
      if (!onDone) UI.hideAllPanels();
      var msg = '导入完成：历史 +' + addedHistory + ' 条，收藏 +' + addedPins + ' 条';
      if (data.roomId && String(data.roomId) !== getRoomId()) {
        msg += '（来自房间 ' + data.roomId + '）';
      }
      UI.showToast(msg);
      if (onDone) onDone({ ok: true, message: msg });
    }, function (msg) {
      fail('导入失败：' + msg);
    });
  }

  // ── Settings ──────────────────────────────────────────────────
  //
  // 设置是全局的（不按房间区分）：confirmSend 控制历史记录时机，
  // historyLimit 只控制 /his 面板与搜索能看到最近多少条，不会删除已保存数据。

  var SETTINGS_KEY = CONFIG.STORAGE_PREFIX + '_settings';

  const SETTINGS_SCHEMA = [
    {
      key: 'confirmSend',
      type: 'boolean',
      default: true,
      label: '发送确认后记入历史',
      desc: '开启：输入框被清空（发送成功）才记录；关闭：按 Enter / 点发送即记录',
    },
    {
      key: 'historyLimit',
      type: 'number',
      default: 100,
      min: 50,
      max: 1000,
      step: 50,
      label: '历史面板显示条数',
      desc: '只影响 /his 面板与搜索能查看的最近条数，不会删除已保存的历史；最多 1000',
    },
  ];

  function getSettingDef(key) {
    for (var i = 0; i < SETTINGS_SCHEMA.length; i++) {
      if (SETTINGS_SCHEMA[i].key === key) return SETTINGS_SCHEMA[i];
    }
    return null;
  }

  function clampSetting(def, value) {
    var n = parseInt(value, 10);
    if (isNaN(n)) n = def.default;
    if (def.min !== undefined && n < def.min) n = def.min;
    if (def.max !== undefined && n > def.max) n = def.max;
    return n;
  }

  const Settings = {
    _data: { confirmSend: true, historyLimit: 100 },

    load() {
      try {
        var raw = GM_getValue(SETTINGS_KEY, null);
        if (raw && typeof raw === 'object') {
          for (var i = 0; i < SETTINGS_SCHEMA.length; i++) {
            var def = SETTINGS_SCHEMA[i];
            if (!Object.prototype.hasOwnProperty.call(raw, def.key)) continue;
            this._data[def.key] = def.type === 'number'
              ? clampSetting(def, raw[def.key])
              : !!raw[def.key];
          }
        }
      } catch (e) {
        console.warn(LOG_PREFIX, '加载设置失败：', e);
      }
    },

    get(key) {
      return this._data[key];
    },

    set(key, value) {
      var def = getSettingDef(key);
      if (def && def.type === 'number') {
        this._data[key] = clampSetting(def, value);
      } else {
        this._data[key] = !!value;
      }
      try {
        GM_setValue(SETTINGS_KEY, this._data);
      } catch (e) {
        console.warn(LOG_PREFIX, '保存设置失败：', e);
      }
    },

    toggle(key) {
      this.set(key, !this._data[key]);
      return this._data[key];
    },
  };

  // ── InputAdapter ──────────────────────────────────────────────

  const InputAdapter = {
    getValue(input) {
      if (!input) return '';
      if (input.value !== undefined) return input.value;
      if (input.innerText !== undefined) return input.innerText;
      return '';
    },

    setValue(input, value) {
      if (!input) return;
      const val = String(value);
      if (input.value !== undefined) {
        // 必须走原型上的原生 setter：直接 input.value = x 会同步更新 React 的
        // InputValueTracking.currentValue，随后派发的 input 事件被判定为“值没变”，
        // 受控组件的 onChange 不会触发，下一次 render 会把回填内容覆盖掉。
        var setter = this._findValueSetter(input);
        if (setter) {
          setter.call(input, val);
        } else {
          input.value = val;
        }
      } else if (input.isContentEditable || input.getAttribute('contenteditable') !== null) {
        input.textContent = val;
      } else if (input.innerText !== undefined) {
        input.innerText = val;
      }
      this._dispatchInput(input, val);
    },

    _findValueSetter(input) {
      try {
        var proto = Object.getPrototypeOf(input);
        while (proto) {
          var desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && typeof desc.set === 'function') return desc.set;
          proto = Object.getPrototypeOf(proto);
        }
      } catch (e) { /* 某些宿主对象可能拒绝访问 */ }
      return null;
    },

    clear(input) {
      this.setValue(input, '');
    },

    moveCursorToEnd(input) {
      if (!input) return;
      var len = this.getValue(input).length;
      // textarea / input[type=text]
      if (typeof input.setSelectionRange === 'function') {
        input.setSelectionRange(len, len);
      } else if (typeof input.selectionStart !== 'undefined') {
        input.selectionStart = len;
        input.selectionEnd = len;
      }
      // contenteditable div
      if (typeof input.focus === 'function') {
        input.focus();
        try {
          var sel = window.getSelection();
          if (sel && input.lastChild) {
            var range = document.createRange();
            range.setStartAfter(input.lastChild);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch (e) { /* 某些情况下选区操作可能失败 */ }
      }
    },

    _dispatchInput(input, data) {
      var ev;
      try {
        ev = new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: data === undefined ? null : String(data),
        });
      } catch (e) {
        // 老浏览器没有 InputEvent 构造器
        try {
          ev = new Event('input', { bubbles: true, cancelable: true });
        } catch (e2) {
          return;
        }
      }
      input.dispatchEvent(ev);
      // 额外派发 change 事件，兼容不同框架的事件监听
      try {
        input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
      } catch (e3) { /* ignore */ }
    },
  };

  // ── HistoryManager ────────────────────────────────────────────

  const HistoryManager = {
    _history: [],
    _index: 0,
    _draft: '',
    // 最近一次由脚本回填进输入框的历史文本，用于识别"用户中途手动改过输入"
    _browseValue: null,

    load() {
      var migrated = false;
      try {
        var raw = GM_getValue(storageKey('history'), null);
        if (Array.isArray(raw)) {
          var list = [];
          for (var i = 0; i < raw.length; i++) {
            var entry = normalizeHistoryEntry(raw[i]);
            if (entry) list.push(entry);
            else if (typeof raw[i] === 'string') migrated = true;
            if (typeof raw[i] === 'string' && entry) migrated = true;
          }
          this._history = list.slice(-CONFIG.MAX_HISTORY);
        } else {
          this._history = [];
        }
      } catch (e) {
        console.warn(LOG_PREFIX, '加载历史记录失败：', e);
        this._history = [];
      }
      if (migrated) this.persist();
      this._index = this._history.length;
      this._draft = '';
      this._browseValue = null;
    },

    persist() {
      try {
        GM_setValue(storageKey('history'), this._history);
      } catch (e) {
        console.warn(LOG_PREFIX, '保存历史记录失败：', e);
      }
    },

    save(text) {
      var t = text.trim();
      if (!t) return;
      // 去重：先删除旧记录，再追加到末尾
      for (var i = this._history.length - 1; i >= 0; i--) {
        if (this._history[i].text === t) {
          this._history.splice(i, 1);
        }
      }
      this._history.push({ text: t, ts: Date.now() });
      // 存储只受硬上限约束；historyLimit 只决定面板展示多少，见 getAll()
      while (this._history.length > CONFIG.MAX_HISTORY) {
        this._history.shift();
      }
      this.persist();
      this._index = this._history.length;
      this._draft = '';
      this._browseValue = null;
    },

    get length() {
      return this._history.length;
    },

    // 浏览历史途中用户手动改了输入框：把当前内容当作新草稿，退出浏览态
    _syncBrowse(currentValue) {
      if (this._index < this._history.length && currentValue !== this._browseValue) {
        this._index = this._history.length;
        this._draft = currentValue || '';
        this._browseValue = null;
      }
    },

    previous(currentValue) {
      if (this._history.length === 0) return null;
      this._syncBrowse(currentValue);
      // 首次从底部进入历史浏览时保存草稿
      if (this._index === this._history.length) {
        this._draft = currentValue || '';
      }
      if (this._index > 0) {
        this._index--;
      }
      this._browseValue = this._history[this._index].text;
      return this._browseValue;
    },

    next(currentValue) {
      if (this._history.length === 0) return null;
      this._syncBrowse(currentValue);
      // 已在底部（未处于浏览态）：没有下一条，交给浏览器原生行为
      if (this._index >= this._history.length) return null;
      this._index++;
      if (this._index >= this._history.length) {
        this._browseValue = this._draft;
        return this._draft;
      }
      this._browseValue = this._history[this._index].text;
      return this._browseValue;
    },

    search(keyword) {
      var kw = keyword.trim().toLowerCase();
      if (!kw) return null;
      for (var i = this._history.length - 1; i >= 0; i--) {
        if (this._history[i].text.toLowerCase().indexOf(kw) !== -1) {
          return this._history[i].text;
        }
      }
      return null;
    },

    searchAll(keyword) {
      var kw = keyword.trim().toLowerCase();
      if (!kw) return [];
      var visible = this.getAll();
      var results = [];
      for (var i = 0; i < visible.length; i++) {
        if (visible[i].text.toLowerCase().indexOf(kw) !== -1) {
          results.push(visible[i]);
        }
      }
      return results; // 从新到旧，范围与 /his 面板一致
    },

    clear() {
      this._history = [];
      this._index = 0;
      this._draft = '';
      this._browseValue = null;
      try {
        GM_setValue(storageKey('history'), []);
      } catch (e) {
        console.warn(LOG_PREFIX, '清空历史记录失败：', e);
      }
    },

    // 面板可查看的历史：最近 historyLimit 条，从新到旧（不改动 _history）
    getAll() {
      var limit = Settings.get('historyLimit') || CONFIG.MAX_HISTORY;
      var result = this._history.slice(Math.max(0, this._history.length - limit));
      result.reverse();
      return result;
    },

    // 导出全部已保存历史（旧到新），时间戳为 0 的条目导出为 ts: 0
    toExport() {
      return this._history.map(function (e) {
        return { text: e.text, ts: e.ts };
      });
    },

    // 导入合并：按文本去重，重复条目保留较新的时间戳；返回新增条数
    mergeEntries(list) {
      if (!Array.isArray(list)) return 0;
      var indexByText = {};
      for (var i = 0; i < this._history.length; i++) {
        indexByText[this._history[i].text] = i;
      }
      var added = 0;
      for (var j = 0; j < list.length; j++) {
        var entry = normalizeHistoryEntry(list[j]);
        if (!entry) continue;
        if (Object.prototype.hasOwnProperty.call(indexByText, entry.text)) {
          var existing = this._history[indexByText[entry.text]];
          if (entry.ts > existing.ts) existing.ts = entry.ts;
        } else {
          indexByText[entry.text] = this._history.length;
          this._history.push(entry);
          added++;
        }
      }
      while (this._history.length > CONFIG.MAX_HISTORY) {
        this._history.shift();
      }
      this.persist();
      this._index = this._history.length;
      this._draft = '';
      this._browseValue = null;
      return added;
    },
  };

  // ── SendTracker ───────────────────────────────────────────────
  //
  // B 站发送成功后会把输入框清空；被拒绝（超长、禁言、频率限制）时内容
  // 留在原地。所以用"输入框被清空"作为发送成功的唯一信号，按几个时间点
  // 采样（部分框架要等接口返回后才清空）。confirmSend 关闭时退回旧行为。

  const SendTracker = {
    _pending: null,
    _timers: [],

    arm(text, input) {
      var t = String(text || '').trim();
      if (!t || !input) return;
      this.cancel();
      if (!Settings.get('confirmSend')) {
        HistoryManager.save(t);
        return;
      }
      var self = this;
      this._pending = { text: t, input: input };
      for (var i = 0; i < CONFIG.SEND_CONFIRM_DELAYS.length; i++) {
        (function (delay, isLast) {
          self._timers.push(setTimeout(function () {
            self._check(isLast);
          }, delay));
        })(CONFIG.SEND_CONFIRM_DELAYS[i], i === CONFIG.SEND_CONFIRM_DELAYS.length - 1);
      }
    },

    cancel() {
      this._clearTimers();
      this._pending = null;
    },

    _check(isLast) {
      var p = this._pending;
      if (!p) return;
      if (!isConnected(p.input)) {
        this._pending = null;
        this._clearTimers();
        return;
      }
      var current = '';
      try {
        current = String(InputAdapter.getValue(p.input) || '').trim();
      } catch (e) { /* ignore */ }
      if (current === '') {
        this._commit(p);
        return;
      }
      if (isLast) {
        // 超时仍未清空：发送失败（或用户自己改过内容），不写历史
        this._pending = null;
      }
    },

    _commit(p) {
      this._clearTimers();
      this._pending = null;
      HistoryManager.save(p.text);
    },

    _clearTimers() {
      for (var i = 0; i < this._timers.length; i++) {
        clearTimeout(this._timers[i]);
      }
      this._timers = [];
    },
  };

  // ── PinManager ────────────────────────────────────────────────

  const PinManager = {
    _pins: [],

    load() {
      try {
        var raw = GM_getValue(storageKey('pins'), null);
        if (Array.isArray(raw)) {
          this._pins = raw.filter(function (s) { return typeof s === 'string' && s.trim().length > 0; });
        } else {
          this._pins = [];
        }
      } catch (e) {
        console.warn(LOG_PREFIX, '加载收藏列表失败：', e);
        this._pins = [];
      }
    },

    persist() {
      try {
        GM_setValue(storageKey('pins'), this._pins);
      } catch (e) {
        console.warn(LOG_PREFIX, '保存收藏列表失败：', e);
      }
    },

    add(text) {
      var t = text.trim();
      if (!t) return;
      // 去重
      for (var i = this._pins.length - 1; i >= 0; i--) {
        if (this._pins[i] === t) {
          this._pins.splice(i, 1);
        }
      }
      this._pins.push(t);
      while (this._pins.length > CONFIG.MAX_PINS) {
        this._pins.shift();
      }
      this.persist();
    },

    remove(index) {
      if (index < 0 || index >= this._pins.length) return;
      this._pins.splice(index, 1);
      this.persist();
    },

    moveUp(index) {
      if (index <= 0 || index >= this._pins.length) return;
      var item = this._pins[index];
      this._pins.splice(index, 1);
      this._pins.splice(index - 1, 0, item);
      this.persist();
    },

    moveDown(index) {
      if (index < 0 || index >= this._pins.length - 1) return;
      var item = this._pins[index];
      this._pins.splice(index, 1);
      this._pins.splice(index + 1, 0, item);
      this.persist();
    },

    isPinned(text) {
      var t = text.trim();
      for (var i = 0; i < this._pins.length; i++) {
        if (this._pins[i] === t) return true;
      }
      return false;
    },

    togglePin(text) {
      var t = text.trim();
      if (!t) return false;
      for (var i = this._pins.length - 1; i >= 0; i--) {
        if (this._pins[i] === t) {
          this._pins.splice(i, 1);
          this.persist();
          return false; // 已取消收藏
        }
      }
      this._pins.push(t);
      while (this._pins.length > CONFIG.MAX_PINS) {
        this._pins.shift();
      }
      this.persist();
      return true; // 已收藏
    },

    getAll() {
      return this._pins.slice();
    },

    toExport() {
      return this._pins.slice();
    },

    // 导入合并：按文本去重，超出上限时丢弃最早的收藏；返回新增条数
    mergePins(list) {
      if (!Array.isArray(list)) return 0;
      var added = 0;
      for (var i = 0; i < list.length; i++) {
        if (typeof list[i] !== 'string') continue;
        var t = list[i].trim();
        if (!t || this.isPinned(t)) continue;
        this._pins.push(t);
        added++;
      }
      while (this._pins.length > CONFIG.MAX_PINS) {
        this._pins.shift();
      }
      this.persist();
      return added;
    },
  };

  // ── UI ────────────────────────────────────────────────────────

  const UI = {
    _theme: {
      panelBg: 'rgba(22, 22, 24, 0.97)',
      panelBorder: '1px solid rgba(255, 255, 255, 0.08)',
      textPrimary: '#e8e8e8',
      textSecondary: '#999',
      textMuted: '#555',
      accent: '#00a1d6',
      starGold: '#f0c040',
    },

    _toastTimer: null,
    _toastEl: null,

    showToast(message) {
      if (this._toastTimer) {
        clearTimeout(this._toastTimer);
      }
      if (this._toastEl) {
        this._toastEl.remove();
      }
      var el = document.createElement('div');
      el.textContent = message;
      var s = el.style;
      s.setProperty('position', 'fixed', 'important');
      s.setProperty('bottom', '80px', 'important');
      s.setProperty('left', '50%', 'important');
      s.setProperty('transform', 'translateX(-50%) translateY(8px)', 'important');
      s.setProperty('background-color', 'rgba(30, 30, 30, 0.92)', 'important');
      s.setProperty('backdrop-filter', 'blur(12px)', 'important');
      s.setProperty('-webkit-backdrop-filter', 'blur(12px)', 'important');
      s.setProperty('color', '#fff', 'important');
      s.setProperty('padding', '10px 24px', 'important');
      s.setProperty('border-radius', '20px', 'important');
      s.setProperty('font-size', '13px', 'important');
      s.setProperty('letter-spacing', '0.3px', 'important');
      s.setProperty('z-index', '2147483647', 'important');
      s.setProperty('pointer-events', 'none', 'important');
      s.setProperty('transition', 'opacity 0.25s, transform 0.25s', 'important');
      s.setProperty('opacity', '0', 'important');
      s.setProperty('white-space', 'nowrap', 'important');
      s.setProperty('border', '1px solid rgba(255,255,255,0.1)', 'important');
      s.setProperty('box-shadow', '0 4px 16px rgba(0,0,0,0.4)', 'important');
      document.body.appendChild(el);
      // 入场动画
      requestAnimationFrame(function () {
        el.style.setProperty('opacity', '1', 'important');
        el.style.setProperty('transform', 'translateX(-50%) translateY(0)', 'important');
      });
      this._toastEl = el;
      var self = this;
      this._toastTimer = setTimeout(function () {
        el.style.setProperty('opacity', '0', 'important');
        el.style.setProperty('transform', 'translateX(-50%) translateY(-4px)', 'important');
        setTimeout(function () {
          if (el.parentNode) el.remove();
          if (self._toastEl === el) self._toastEl = null;
        }, 250);
      }, CONFIG.TOAST_DURATION);
    },

    // 创建面板外壳（公用）
    _createPanelShell(title, closeCallback, hint) {
      var panel = document.createElement('div');
      var s = panel.style;
      s.setProperty('position', 'fixed', 'important');
      s.setProperty('bottom', '60px', 'important');
      s.setProperty('left', '50%', 'important');
      s.setProperty('transform', 'translateX(-50%)', 'important');
      s.setProperty('background-color', this._theme.panelBg, 'important');
      s.setProperty('backdrop-filter', 'blur(20px)', 'important');
      s.setProperty('-webkit-backdrop-filter', 'blur(20px)', 'important');
      s.setProperty('color', this._theme.textPrimary, 'important');
      s.setProperty('border-radius', '12px', 'important');
      s.setProperty('padding', '16px 20px', 'important');
      s.setProperty('z-index', '2147483646', 'important');
      s.setProperty('min-width', '340px', 'important');
      s.setProperty('max-width', '520px', 'important');
      s.setProperty('max-height', '400px', 'important');
      s.setProperty('overflow-y', 'auto', 'important');
      s.setProperty('box-shadow', '0 8px 32px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.03) inset', 'important');
      s.setProperty('font-size', '13px', 'important');
      s.setProperty('line-height', '1.6', 'important');
      s.setProperty('border', this._theme.panelBorder, 'important');

      // 自定义滚动条
      s.setProperty('scrollbar-width', 'thin', 'important');
      s.setProperty('scrollbar-color', 'rgba(255,255,255,0.12) transparent', 'important');

      var header = document.createElement('div');
      header.textContent = title;
      header.style.setProperty('font-size', '13px', 'important');
      header.style.setProperty('font-weight', '500', 'important');
      header.style.setProperty('color', this._theme.textSecondary, 'important');
      header.style.setProperty('margin-bottom', '10px', 'important');
      header.style.setProperty('padding-bottom', '10px', 'important');
      header.style.setProperty('border-bottom', '1px solid rgba(255,255,255,0.06)', 'important');
      header.style.setProperty('display', 'flex', 'important');
      header.style.setProperty('justify-content', 'space-between', 'important');
      header.style.setProperty('align-items', 'center', 'important');

      var closeBtn = document.createElement('span');
      closeBtn.textContent = '✕';
      closeBtn.style.setProperty('cursor', 'pointer', 'important');
      closeBtn.style.setProperty('font-size', '18px', 'important');
      closeBtn.style.setProperty('color', '#666', 'important');
      closeBtn.style.setProperty('padding', '0 4px', 'important');
      closeBtn.style.setProperty('line-height', '1', 'important');
      closeBtn.style.setProperty('user-select', 'none', 'important');
      closeBtn.style.setProperty('transition', 'color 0.15s', 'important');
      closeBtn.addEventListener('mouseenter', function () {
        closeBtn.style.setProperty('color', '#ccc', 'important');
      });
      closeBtn.addEventListener('mouseleave', function () {
        closeBtn.style.setProperty('color', '#666', 'important');
      });
      closeBtn.addEventListener('click', closeCallback);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      var body = document.createElement('div');
      panel.appendChild(body);

      if (hint) {
        var footer = document.createElement('div');
        footer.textContent = hint;
        footer.style.setProperty('margin-top', '10px', 'important');
        footer.style.setProperty('padding-top', '8px', 'important');
        footer.style.setProperty('border-top', '1px solid rgba(255,255,255,0.06)', 'important');
        footer.style.setProperty('font-size', '11px', 'important');
        footer.style.setProperty('color', this._theme.textMuted, 'important');
        footer.style.setProperty('text-align', 'right', 'important');
        footer.style.setProperty('user-select', 'none', 'important');
        panel.appendChild(footer);
      }

      return { panel: panel, header: header, body: body };
    },

    _setPanelItemBase(item) {
      item.style.setProperty('display', 'flex', 'important');
      item.style.setProperty('align-items', 'center', 'important');
      item.style.setProperty('padding', '8px 4px', 'important');
      item.style.setProperty('border-bottom', '1px solid rgba(255,255,255,0.04)', 'important');
      item.style.setProperty('border-radius', '6px', 'important');
      item.style.setProperty('transition', 'background-color 0.15s', 'important');
      item.addEventListener('mouseenter', function () {
        item.style.setProperty('background-color', 'rgba(255,255,255,0.04)', 'important');
      });
      item.addEventListener('mouseleave', function () {
        item.style.setProperty('background-color', 'transparent', 'important');
      });
    },

    // 面板顶部的搜索输入框
    _makeSearchInput(placeholder) {
      var search = document.createElement('input');
      search.type = 'text';
      search.placeholder = placeholder;
      search.style.setProperty('width', '100%', 'important');
      search.style.setProperty('box-sizing', 'border-box', 'important');
      search.style.setProperty('background', 'rgba(255,255,255,0.06)', 'important');
      search.style.setProperty('border', '1px solid rgba(255,255,255,0.08)', 'important');
      search.style.setProperty('border-radius', '6px', 'important');
      search.style.setProperty('padding', '6px 10px', 'important');
      search.style.setProperty('color', this._theme.textPrimary, 'important');
      search.style.setProperty('font-size', '12.5px', 'important');
      search.style.setProperty('outline', 'none', 'important');
      search.style.setProperty('margin-bottom', '8px', 'important');
      search.addEventListener('keydown', function (e) { e.stopPropagation(); });
      return search;
    },

    // 面板键盘导航状态：{ items: [{ el, apply }], index }
    _nav: null,

    _setNav(items) {
      this._nav = items && items.length ? { items: items, index: -1 } : null;
    },

    _paintNav(nav) {
      for (var i = 0; i < nav.items.length; i++) {
        var item = nav.items[i].el;
        if (i === nav.index) {
          item.style.setProperty('background-color', 'rgba(0, 161, 214, 0.18)', 'important');
          try {
            item.scrollIntoView({ block: 'nearest' });
          } catch (e) { /* ignore */ }
        } else {
          item.style.setProperty('background-color', 'transparent', 'important');
        }
      }
    },

    navMove(delta) {
      var nav = this._nav;
      if (!nav || nav.items.length === 0) return false;
      if (nav.index === -1) {
        // 列表按“最新在上”排，第一次按键（无论 ↑↓）都从最新一条开始
        nav.index = 0;
      } else {
        nav.index += delta;
        if (nav.index < 0) nav.index = nav.items.length - 1;
        if (nav.index >= nav.items.length) nav.index = 0;
      }
      this._paintNav(nav);
      return true;
    },

    navApply() {
      var nav = this._nav;
      if (!nav || nav.index < 0 || nav.index >= nav.items.length) return false;
      var item = nav.items[nav.index];
      this._nav = null;
      item.apply();
      return true;
    },

    hasOpenPanel() {
      return !!(this._panelEl || this._pinsPanelEl || this._helpPanelEl || this._settingsPanelEl);
    },

    panelContains(el) {
      var panels = [this._panelEl, this._pinsPanelEl, this._helpPanelEl, this._settingsPanelEl];
      for (var i = 0; i < panels.length; i++) {
        if (panels[i] && panels[i].contains(el)) return true;
      }
      return false;
    },

    hideAllPanels() {
      this.hideHistoryPanel();
      this.hidePinsPanel();
      this.hideHelpPanel();
      this.hideSettingsPanel();
    },

    // clickOutside 跟着面板实例走：注册前先确认面板还在 DOM 里，
    // 关闭时统一注销，避免监听器泄漏。
    _registerClickOutside(panel, closeFn) {
      var clickOutside = function (e) {
        if (panel.contains(e.target)) return;
        if (e.target && e.target.getAttribute && e.target.getAttribute('data-bds-ignore-outside') === '1') return;
        // 面板边缘留 8px 容错：点击翻页按钮时轻微点偏不应直接把面板关掉
        try {
          var r = panel.getBoundingClientRect();
          var x = e.clientX;
          var y = e.clientY;
          if (typeof x === 'number' && typeof y === 'number' &&
              x >= r.left - 8 && x <= r.right + 8 &&
              y >= r.top - 8 && y <= r.bottom + 8) {
            return;
          }
        } catch (err) { /* 忽略不支持 rect 的环境 */ }
        closeFn();
      };
      panel._bdsClickOutside = clickOutside;
      setTimeout(function () {
        if (!panel.parentNode) return;
        document.addEventListener('click', clickOutside, true);
      }, 0);
    },

    _panelEl: null,

    showHistoryPanel(historyList, input, title, initialQuery) {
      this.hideAllPanels();
      var self = this;
      var all = (historyList || []).slice();
      var pageSize = CONFIG.HISTORY_PANEL_LIMIT;
      var state = { query: initialQuery || '', page: 0, pages: 1 };

      var shell = this._createPanelShell(title || '历史弹幕',
        function () { UI.hideHistoryPanel(); },
        '输入搜索 · ↑↓ 选择 · ←→ 翻页 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;
      panel.style.setProperty('max-height', 'min(560px, calc(100vh - 140px))', 'important');

      var search = this._makeSearchInput('搜索历史弹幕…');
      search.value = state.query;
      body.appendChild(search);

      var listEl = document.createElement('div');
      body.appendChild(listEl);

      var pager = document.createElement('div');
      pager.style.setProperty('display', 'flex', 'important');
      pager.style.setProperty('align-items', 'center', 'important');
      pager.style.setProperty('justify-content', 'space-between', 'important');
      pager.style.setProperty('gap', '8px', 'important');
      pager.style.setProperty('margin-top', '8px', 'important');
      pager.style.setProperty('font-size', '11.5px', 'important');
      pager.style.setProperty('color', this._theme.textSecondary, 'important');
      pager.style.setProperty('user-select', 'none', 'important');

      var prevBtn = document.createElement('span');
      prevBtn.textContent = '‹ 上一页';
      prevBtn.style.setProperty('cursor', 'pointer', 'important');
      prevBtn.style.setProperty('padding', '4px 10px', 'important');
      prevBtn.style.setProperty('border-radius', '4px', 'important');
      prevBtn.style.setProperty('min-width', '64px', 'important');
      prevBtn.style.setProperty('text-align', 'center', 'important');

      var pageLabel = document.createElement('span');
      pageLabel.style.setProperty('flex', '1', 'important');
      pageLabel.style.setProperty('text-align', 'center', 'important');

      var nextBtn = document.createElement('span');
      nextBtn.textContent = '下一页 ›';
      nextBtn.style.setProperty('cursor', 'pointer', 'important');
      nextBtn.style.setProperty('padding', '4px 10px', 'important');
      nextBtn.style.setProperty('border-radius', '4px', 'important');
      nextBtn.style.setProperty('min-width', '64px', 'important');
      nextBtn.style.setProperty('text-align', 'center', 'important');

      pager.appendChild(prevBtn);
      pager.appendChild(pageLabel);
      pager.appendChild(nextBtn);
      body.appendChild(pager);

      function render() {
        var q = state.query.trim().toLowerCase();
        var items = [];
        for (var i = 0; i < all.length; i++) {
          if (!q || all[i].text.toLowerCase().indexOf(q) !== -1) items.push(all[i]);
        }

        var pages = Math.max(1, Math.ceil(items.length / pageSize));
        if (state.page >= pages) state.page = pages - 1;
        if (state.page < 0) state.page = 0;
        state.pages = pages;
        var start = state.page * pageSize;
        var pageItems = items.slice(start, start + pageSize);

        while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
        var navItems = [];

        if (items.length === 0) {
          var emptyEl = document.createElement('div');
          emptyEl.textContent = all.length === 0 ? '暂无历史弹幕' : '没有匹配的历史弹幕';
          emptyEl.style.setProperty('color', UI._theme.textSecondary, 'important');
          emptyEl.style.setProperty('text-align', 'center', 'important');
          emptyEl.style.setProperty('padding', '16px 0', 'important');
          listEl.appendChild(emptyEl);
        } else {
          for (var j = 0; j < pageItems.length; j++) {
            (function (entry, rank) {
              var text = entry.text;
              var item = document.createElement('div');
              UI._setPanelItemBase(item);

              var applyHistoryItem = function () {
                InputAdapter.setValue(input, text);
                InputAdapter.moveCursorToEnd(input);
                UI.hideHistoryPanel();
                UI.showToast('已填入历史弹幕');
              };

              var num = document.createElement('span');
              num.textContent = rank + '. ';
              num.style.setProperty('color', UI._theme.textMuted, 'important');
              num.style.setProperty('font-size', '11px', 'important');
              num.style.setProperty('flex-shrink', '0', 'important');
              num.style.setProperty('min-width', '28px', 'important');
              item.appendChild(num);

              var span = document.createElement('span');
              span.textContent = text;
              span.style.setProperty('cursor', 'pointer', 'important');
              span.style.setProperty('word-break', 'break-word', 'important');
              span.style.setProperty('color', UI._theme.textPrimary, 'important');
              span.style.setProperty('font-size', '13.5px', 'important');
              span.style.setProperty('line-height', '1.5', 'important');
              span.style.setProperty('flex', '1', 'important');
              item.appendChild(span);

              if (entry.ts) {
                var timeEl = document.createElement('span');
                timeEl.textContent = formatTimeAgo(entry.ts);
                timeEl.title = formatFullTime(entry.ts);
                timeEl.style.setProperty('color', UI._theme.textMuted, 'important');
                timeEl.style.setProperty('font-size', '10.5px', 'important');
                timeEl.style.setProperty('flex-shrink', '0', 'important');
                timeEl.style.setProperty('margin-left', '6px', 'important');
                timeEl.style.setProperty('user-select', 'none', 'important');
                item.appendChild(timeEl);
              }

              var star = document.createElement('span');
              var isPinned = PinManager.isPinned(text);
              star.textContent = isPinned ? '★' : '☆';
              star.style.setProperty('font-size', '16px', 'important');
              star.style.setProperty('cursor', 'pointer', 'important');
              star.style.setProperty('padding', '0 6px', 'important');
              star.style.setProperty('flex-shrink', '0', 'important');
              star.style.setProperty('color', isPinned ? UI._theme.starGold : UI._theme.textMuted, 'important');
              star.style.setProperty('transition', 'color 0.2s, transform 0.15s', 'important');
              star.style.setProperty('user-select', 'none', 'important');
              star.addEventListener('mouseenter', function () {
                star.style.setProperty('transform', 'scale(1.2)', 'important');
              });
              star.addEventListener('mouseleave', function () {
                star.style.setProperty('transform', 'scale(1)', 'important');
              });
              star.addEventListener('click', function (e) {
                e.stopPropagation();
                var nowPinned = PinManager.togglePin(text);
                star.textContent = nowPinned ? '★' : '☆';
                star.style.setProperty('color', nowPinned ? UI._theme.starGold : UI._theme.textMuted, 'important');
              });
              item.appendChild(star);

              item.addEventListener('click', function () {
                applyHistoryItem();
              });
              navItems.push({ el: item, apply: applyHistoryItem });
              listEl.appendChild(item);
            })(pageItems[j], start + j + 1);
          }
        }

        self._setNav(navItems);
        pageLabel.textContent = items.length === 0
          ? '共 0 条'
          : '第 ' + (start + 1) + '–' + Math.min(start + pageSize, items.length) + ' 条 / 共 ' + items.length + ' 条';

        var arrowDisplay = pages > 1 ? 'inline' : 'none';
        var prevOpacity = state.page > 0 ? '1' : '0.3';
        var nextOpacity = state.page < pages - 1 ? '1' : '0.3';
        prevBtn.style.setProperty('display', arrowDisplay, 'important');
        nextBtn.style.setProperty('display', arrowDisplay, 'important');
        prevBtn.style.setProperty('opacity', prevOpacity, 'important');
        nextBtn.style.setProperty('opacity', nextOpacity, 'important');
      }

      function go(delta) {
        var next = state.page + delta;
        if (next < 0 || next >= state.pages) return;
        state.page = next;
        render();
        try {
          search.focus({ preventScroll: true });
        } catch (e) {
          search.focus();
        }
      }

      // 供键盘 ←/→ 翻页使用
      panel._bdsFlipPage = go;

      search.addEventListener('input', function () {
        state.query = search.value;
        state.page = 0;
        render();
      });
      prevBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        go(-1);
      });
      nextBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        go(1);
      });

      render();
      document.body.appendChild(panel);
      this._panelEl = panel;
      panel._restoreFocus = input;
      this._registerClickOutside(panel, function () { UI.hideHistoryPanel(); });
      try {
        search.focus({ preventScroll: true });
      } catch (e) {
        search.focus();
      }
    },

    hideHistoryPanel() {
      var panel = this._panelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      var restore = panel._restoreFocus;
      var shouldRestore = restore && (document.activeElement === document.body || panel.contains(document.activeElement));
      panel.remove();
      this._panelEl = null;
      if (shouldRestore && typeof restore.focus === 'function') {
        try {
          restore.focus();
        } catch (e) { /* ignore */ }
      }
    },

    _pinsPanelEl: null,

    showPinsPanel(input) {
      this.hideAllPanels();
      var self = this;
      var state = { query: '' };

      var shell = this._createPanelShell('收藏列表',
        function () { UI.hidePinsPanel(); },
        '输入搜索 · ↑↓ 选择 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;

      var search = this._makeSearchInput('搜索收藏…');
      body.appendChild(search);

      var listEl = document.createElement('div');
      body.appendChild(listEl);

      var countEl = document.createElement('div');
      countEl.style.setProperty('margin-top', '8px', 'important');
      countEl.style.setProperty('font-size', '11.5px', 'important');
      countEl.style.setProperty('color', this._theme.textMuted, 'important');
      countEl.style.setProperty('text-align', 'right', 'important');
      body.appendChild(countEl);

      function afterMutation() {
        render();
        try {
          search.focus({ preventScroll: true });
        } catch (e) {
          search.focus();
        }
      }

      function render() {
        var pins = PinManager.getAll();
        var q = state.query.trim().toLowerCase();
        var entries = [];
        for (var i = 0; i < pins.length; i++) {
          if (!q || pins[i].toLowerCase().indexOf(q) !== -1) {
            entries.push({ index: i, text: pins[i] });
          }
        }

        while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
        var navItems = [];

        if (pins.length === 0) {
          var emptyEl = document.createElement('div');
          emptyEl.textContent = '暂无收藏';
          emptyEl.style.setProperty('color', UI._theme.textSecondary, 'important');
          emptyEl.style.setProperty('text-align', 'center', 'important');
          emptyEl.style.setProperty('padding', '16px 0', 'important');
          listEl.appendChild(emptyEl);
        } else if (entries.length === 0) {
          var noMatchEl = document.createElement('div');
          noMatchEl.textContent = '没有匹配的收藏';
          noMatchEl.style.setProperty('color', UI._theme.textSecondary, 'important');
          noMatchEl.style.setProperty('text-align', 'center', 'important');
          noMatchEl.style.setProperty('padding', '16px 0', 'important');
          listEl.appendChild(noMatchEl);
        } else {
          for (var j = 0; j < entries.length; j++) {
            (function (entry) {
              var item = document.createElement('div');
              UI._setPanelItemBase(item);

              var applyPinItem = function () {
                InputAdapter.setValue(input, entry.text);
                InputAdapter.moveCursorToEnd(input);
                UI.hidePinsPanel();
                UI.showToast('已填入收藏弹幕');
              };

              var badge = document.createElement('span');
              badge.textContent = '#' + (entry.index + 1);
              badge.style.setProperty('flex-shrink', '0', 'important');
              badge.style.setProperty('margin-right', '8px', 'important');
              badge.style.setProperty('font-size', '11px', 'important');
              badge.style.setProperty('font-weight', '600', 'important');
              badge.style.setProperty('color', UI._theme.accent, 'important');
              badge.style.setProperty('background', 'rgba(0,161,214,0.12)', 'important');
              badge.style.setProperty('border-radius', '4px', 'important');
              badge.style.setProperty('padding', '2px 8px', 'important');
              badge.style.setProperty('min-width', '30px', 'important');
              badge.style.setProperty('text-align', 'center', 'important');
              item.appendChild(badge);

              var span = document.createElement('span');
              span.textContent = entry.text;
              span.style.setProperty('cursor', 'pointer', 'important');
              span.style.setProperty('word-break', 'break-word', 'important');
              span.style.setProperty('color', UI._theme.textPrimary, 'important');
              span.style.setProperty('font-size', '13.5px', 'important');
              span.style.setProperty('line-height', '1.5', 'important');
              span.style.setProperty('flex', '1', 'important');
              span.addEventListener('click', applyPinItem);
              item.appendChild(span);

              var actions = document.createElement('span');
              actions.style.setProperty('flex-shrink', '0', 'important');
              actions.style.setProperty('display', 'flex', 'important');
              actions.style.setProperty('gap', '4px', 'important');
              actions.style.setProperty('margin-left', '10px', 'important');

              function makeBtn(ch, title) {
                var btn = document.createElement('span');
                btn.textContent = ch;
                btn.title = title;
                btn.style.setProperty('cursor', 'pointer', 'important');
                btn.style.setProperty('font-size', '11px', 'important');
                btn.style.setProperty('color', UI._theme.textSecondary, 'important');
                btn.style.setProperty('width', '24px', 'important');
                btn.style.setProperty('height', '24px', 'important');
                btn.style.setProperty('display', 'inline-flex', 'important');
                btn.style.setProperty('align-items', 'center', 'important');
                btn.style.setProperty('justify-content', 'center', 'important');
                btn.style.setProperty('border-radius', '5px', 'important');
                btn.style.setProperty('background', 'rgba(255,255,255,0.06)', 'important');
                btn.style.setProperty('user-select', 'none', 'important');
                btn.style.setProperty('transition', 'background 0.15s', 'important');
                btn.addEventListener('mouseenter', function () {
                  btn.style.setProperty('background', 'rgba(255,255,255,0.15)', 'important');
                  btn.style.setProperty('color', '#e0e0e0', 'important');
                });
                btn.addEventListener('mouseleave', function () {
                  btn.style.setProperty('background', 'rgba(255,255,255,0.06)', 'important');
                  btn.style.setProperty('color', UI._theme.textSecondary, 'important');
                });
                return btn;
              }

              var upBtn = makeBtn('↑', '上移');
              upBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                PinManager.moveUp(entry.index);
                afterMutation();
              });
              actions.appendChild(upBtn);

              var downBtn = makeBtn('↓', '下移');
              downBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                PinManager.moveDown(entry.index);
                afterMutation();
              });
              actions.appendChild(downBtn);

              var delBtn = makeBtn('✕', '删除');
              delBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                PinManager.remove(entry.index);
                afterMutation();
              });
              actions.appendChild(delBtn);

              item.appendChild(actions);
              navItems.push({ el: item, apply: applyPinItem });
              listEl.appendChild(item);
            })(entries[j]);
          }
        }

        self._setNav(navItems);
        countEl.textContent = q
          ? '匹配 ' + entries.length + ' / ' + pins.length + ' 条'
          : '共 ' + pins.length + ' 条';
      }

      search.addEventListener('input', function () {
        state.query = search.value;
        render();
      });

      render();
      document.body.appendChild(panel);
      this._pinsPanelEl = panel;
      panel._restoreFocus = input;
      this._registerClickOutside(panel, function () { UI.hidePinsPanel(); });
      try {
        search.focus({ preventScroll: true });
      } catch (e) {
        search.focus();
      }
    },

    hidePinsPanel() {
      var panel = this._pinsPanelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      var restore = panel._restoreFocus;
      var shouldRestore = restore && (document.activeElement === document.body || panel.contains(document.activeElement));
      panel.remove();
      this._pinsPanelEl = null;
      if (shouldRestore && typeof restore.focus === 'function') {
        try {
          restore.focus();
        } catch (e) { /* ignore */ }
      }
    },

    _helpPanelEl: null,

    showHelpPanel() {
      this.hideAllPanels();
      var shell = this._createPanelShell('命令帮助', function () { UI.hideHelpPanel(); }, 'Esc 关闭');
      var body = shell.body;
      var rows = [
        ['/his', '查看历史（支持搜索、翻页）'],
        ['/pins', '查看收藏列表'],
        ['/pin 内容', '收藏一条弹幕'],
        ['#N', '发送第 N 条收藏（如 #1）'],
        ['!关键词', '打开历史并搜索关键词'],
        ['//文本', '发送以 / 开头的原文（去掉一个 /）'],
        ['/export', '导出当前房间历史与收藏（JSON）'],
        ['/import', '从 JSON 合并历史与收藏到当前房间'],
        ['/clear', '清空本房间历史'],
        ['/debug', '输出输入框诊断信息到控制台'],
        ['/settings', '打开设置（/set 同效）'],
        ['/help', '显示本帮助'],
        ['↑ / ↓', '在输入框内浏览历史'],
        ['← / →', '在历史面板翻页（搜索为空时）'],
        ['Ctrl+U', '清空输入框'],
      ];

      for (var i = 0; i < rows.length; i++) {
        var row = document.createElement('div');
        row.style.setProperty('display', 'flex', 'important');
        row.style.setProperty('gap', '14px', 'important');
        row.style.setProperty('padding', '6px 2px', 'important');
        row.style.setProperty('border-bottom', '1px solid rgba(255,255,255,0.04)', 'important');

        var cmd = document.createElement('span');
        cmd.textContent = rows[i][0];
        cmd.style.setProperty('flex-shrink', '0', 'important');
        cmd.style.setProperty('min-width', '96px', 'important');
        cmd.style.setProperty('color', this._theme.accent, 'important');
        cmd.style.setProperty('font-size', '12.5px', 'important');

        var desc = document.createElement('span');
        desc.textContent = rows[i][1];
        desc.style.setProperty('color', this._theme.textSecondary, 'important');
        desc.style.setProperty('font-size', '12.5px', 'important');

        row.appendChild(cmd);
        row.appendChild(desc);
        body.appendChild(row);
      }

      document.body.appendChild(shell.panel);
      this._helpPanelEl = shell.panel;
      this._registerClickOutside(shell.panel, function () { UI.hideHelpPanel(); });
    },

    hideHelpPanel() {
      var panel = this._helpPanelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._helpPanelEl = null;
    },

    _settingsPanelEl: null,

    showSettingsPanel(input) {
      this.hideAllPanels();
      var shell = this._createPanelShell('设置', function () { UI.hideSettingsPanel(); },
        '↑↓ 选择 · Enter 执行 · Esc 关闭');
      var body = shell.body;
      var navItems = [];

      for (var i = 0; i < SETTINGS_SCHEMA.length; i++) {
        (function (def) {
          var row = document.createElement('div');
          UI._setPanelItemBase(row);
          row.style.setProperty('cursor', 'pointer', 'important');

          var left = document.createElement('div');
          left.style.setProperty('flex', '1', 'important');
          left.style.setProperty('min-width', '0', 'important');

          var label = document.createElement('div');
          label.textContent = def.label;
          label.style.setProperty('font-size', '13.5px', 'important');
          label.style.setProperty('color', UI._theme.textPrimary, 'important');

          var desc = document.createElement('div');
          desc.textContent = def.desc;
          desc.style.setProperty('font-size', '11.5px', 'important');
          desc.style.setProperty('color', UI._theme.textMuted, 'important');
          desc.style.setProperty('margin-top', '2px', 'important');
          desc.style.setProperty('line-height', '1.4', 'important');

          left.appendChild(label);
          left.appendChild(desc);
          row.appendChild(left);

          var apply;

          if (def.type === 'number') {
            var controls = document.createElement('span');
            controls.style.setProperty('display', 'flex', 'important');
            controls.style.setProperty('align-items', 'center', 'important');
            controls.style.setProperty('gap', '6px', 'important');
            controls.style.setProperty('flex-shrink', '0', 'important');
            controls.style.setProperty('margin-left', '12px', 'important');

            function makeStepBtn(label) {
              var btn = document.createElement('span');
              btn.textContent = label;
              btn.style.setProperty('cursor', 'pointer', 'important');
              btn.style.setProperty('width', '22px', 'important');
              btn.style.setProperty('height', '22px', 'important');
              btn.style.setProperty('display', 'inline-flex', 'important');
              btn.style.setProperty('align-items', 'center', 'important');
              btn.style.setProperty('justify-content', 'center', 'important');
              btn.style.setProperty('border-radius', '5px', 'important');
              btn.style.setProperty('background', 'rgba(255,255,255,0.08)', 'important');
              btn.style.setProperty('font-size', '13px', 'important');
              btn.style.setProperty('color', UI._theme.textPrimary, 'important');
              btn.style.setProperty('user-select', 'none', 'important');
              return btn;
            }

            var minusBtn = makeStepBtn('−');
            var valueEl = document.createElement('span');
            valueEl.textContent = Settings.get(def.key);
            valueEl.style.setProperty('min-width', '34px', 'important');
            valueEl.style.setProperty('text-align', 'center', 'important');
            valueEl.style.setProperty('font-size', '13px', 'important');
            valueEl.style.setProperty('font-weight', '600', 'important');
            valueEl.style.setProperty('color', UI._theme.accent, 'important');
            var plusBtn = makeStepBtn('+');

            var adjust = function (delta) {
              Settings.set(def.key, Settings.get(def.key) + delta);
              UI.showSettingsPanel(input);
              UI.showToast('历史面板显示：' + Settings.get(def.key) + ' 条');
            };

            minusBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              adjust(-def.step);
            });
            plusBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              adjust(def.step);
            });

            controls.appendChild(minusBtn);
            controls.appendChild(valueEl);
            controls.appendChild(plusBtn);
            row.appendChild(controls);

            apply = function () { adjust(def.step); };
          } else {
            var on = Settings.get(def.key);
            var stateEl = document.createElement('span');
            stateEl.textContent = on ? '开' : '关';
            stateEl.style.setProperty('flex-shrink', '0', 'important');
            stateEl.style.setProperty('margin-left', '12px', 'important');
            stateEl.style.setProperty('padding', '2px 10px', 'important');
            stateEl.style.setProperty('border-radius', '10px', 'important');
            stateEl.style.setProperty('font-size', '12px', 'important');
            stateEl.style.setProperty('color', on ? '#0b0b0b' : UI._theme.textSecondary, 'important');
            stateEl.style.setProperty('background', on ? UI._theme.accent : 'rgba(255,255,255,0.08)', 'important');
            row.appendChild(stateEl);

            apply = function () {
              Settings.toggle(def.key);
              UI.showSettingsPanel(input);
            };
          }

          row.addEventListener('click', apply);
          navItems.push({ el: row, apply: apply });
          body.appendChild(row);
        })(SETTINGS_SCHEMA[i]);
      }

      // 数据操作：导出/导入当前房间的历史与收藏
      var dataTitle = document.createElement('div');
      dataTitle.textContent = '数据';
      dataTitle.style.setProperty('margin-top', '12px', 'important');
      dataTitle.style.setProperty('padding-top', '10px', 'important');
      dataTitle.style.setProperty('border-top', '1px solid rgba(255,255,255,0.06)', 'important');
      dataTitle.style.setProperty('font-size', '11px', 'important');
      dataTitle.style.setProperty('letter-spacing', '0.5px', 'important');
      dataTitle.style.setProperty('color', UI._theme.textMuted, 'important');
      body.appendChild(dataTitle);

      var dataRow = document.createElement('div');
      dataRow.style.setProperty('display', 'flex', 'important');
      dataRow.style.setProperty('gap', '8px', 'important');
      dataRow.style.setProperty('margin-top', '8px', 'important');
      body.appendChild(dataRow);

      var dataStatus = document.createElement('div');
      dataStatus.setAttribute('role', 'status');
      dataStatus.style.setProperty('display', 'none', 'important');
      dataStatus.style.setProperty('margin-top', '8px', 'important');
      dataStatus.style.setProperty('font-size', '11.5px', 'important');
      dataStatus.style.setProperty('line-height', '1.5', 'important');
      dataStatus.style.setProperty('word-break', 'break-all', 'important');
      body.appendChild(dataStatus);

      function showDataStatus(res) {
        dataStatus.textContent = res.message;
        dataStatus.style.setProperty('color', res.ok ? UI._theme.accent : '#ff7b7b', 'important');
        dataStatus.style.setProperty('display', 'block', 'important');
      }

      function makeDataButton(label, apply) {
        var btn = document.createElement('div');
        btn.textContent = label;
        btn.style.setProperty('flex', '1', 'important');
        btn.style.setProperty('padding', '8px 10px', 'important');
        btn.style.setProperty('border-radius', '6px', 'important');
        btn.style.setProperty('border', '1px solid rgba(0,161,214,0.35)', 'important');
        btn.style.setProperty('background', 'rgba(0,161,214,0.12)', 'important');
        btn.style.setProperty('color', UI._theme.accent, 'important');
        btn.style.setProperty('font-size', '12.5px', 'important');
        btn.style.setProperty('text-align', 'center', 'important');
        btn.style.setProperty('cursor', 'pointer', 'important');
        btn.style.setProperty('user-select', 'none', 'important');
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          apply();
        });
        navItems.push({ el: btn, apply: apply });
        dataRow.appendChild(btn);
        return btn;
      }

      makeDataButton('导出 JSON', function () {
        exportCurrentRoom(showDataStatus);
      });
      makeDataButton('导入 JSON', function () {
        importCurrentRoom(showDataStatus);
      });

      this._setNav(navItems);
      document.body.appendChild(shell.panel);
      this._settingsPanelEl = shell.panel;
      this._registerClickOutside(shell.panel, function () { UI.hideSettingsPanel(); });
    },

    hideSettingsPanel() {
      var panel = this._settingsPanelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._settingsPanelEl = null;
    },
  };

  // ── Input Finder ──────────────────────────────────────────────

  /**
   * 收集 DOM 树中所有可输入元素（穿透 Shadow DOM 和 iframe）
   */
  function collectAllInputs(root) {
    var results = [];
    try {
      // 查找所有可能的输入元素
      var tags = root.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
      for (var i = 0; i < tags.length; i++) {
        results.push({ el: tags[i], score: 0 });
      }
    } catch (e) { /* skip */ }

    // 穿透 shadowRoot
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      if (all[j].shadowRoot) {
        var nested = collectAllInputs(all[j].shadowRoot);
        for (var k = 0; k < nested.length; k++) {
          results.push(nested[k]);
        }
      }
    }

    // 穿透 iframe
    var frames = root.querySelectorAll('iframe');
    for (var f = 0; f < frames.length; f++) {
      try {
        var doc = frames[f].contentDocument || frames[f].contentWindow.document;
        if (doc) {
          var frameInputs = collectAllInputs(doc);
          for (var g = 0; g < frameInputs.length; g++) {
            results.push(frameInputs[g]);
          }
        }
      } catch (e) { /* 跨域 iframe 无法访问 */ }
    }

    return results;
  }

  /**
   * 启发式评分：判断一个元素是否为弹幕输入框
   */
  function scoreInput(candidate) {
    var el = candidate.el;
    var score = 0;

    try {
      var rect = el.getBoundingClientRect();
      var cs = window.getComputedStyle(el);

      // 不可见元素大幅扣分
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
        score -= 200;
      }
      // 尺寸太小扣分
      if (rect.width < 30 || rect.height < 6) {
        score -= 100;
      }
      // 禁用/只读元素不可能是弹幕框
      if (el.disabled || el.readOnly) {
        score -= 100;
      }
      // 已脱离文档的元素（SPA 框架重建后残留的引用）
      if (typeof el.isConnected === 'boolean' && !el.isConnected) {
        score -= 200;
      }
      // 本脚本自己的面板内元素
      if (UI.panelContains(el)) {
        score -= 500;
      }

      // placeholder / data-placeholder 包含弹幕/发送关键词
      var ph = (el.placeholder || el.getAttribute('placeholder') || '').toLowerCase();
      var dph = (el.getAttribute('data-placeholder') || '').toLowerCase();
      if (ph.indexOf('弹幕') !== -1 || ph.indexOf('发送') !== -1) {
        score += 80;
      }
      if (dph && (dph.indexOf('弹幕') !== -1 || dph.indexOf('发送') !== -1 || dph.indexOf('danmaku') !== -1)) {
        score += 60;
      }

      // aria-label
      var al = (el.getAttribute('aria-label') || '').toLowerCase();
      if (al.indexOf('弹幕') !== -1 || al.indexOf('发送') !== -1 || al.indexOf('danmaku') !== -1) {
        score += 40;
      }

      // 在页面下半部分（聊天区通常在下方）
      if (rect.top > window.innerHeight * 0.4) {
        score += 30;
      }

      // 祖先元素包含聊天关键词
      var parent = el.parentElement;
      var depth = 0;
      while (parent && depth < 8) {
        var cls = (parent.className || '').toString().toLowerCase();
        var id = (parent.id || '').toLowerCase();
        var dm = parent.getAttribute('data-module') || '';
        if (cls.indexOf('chat') !== -1 || cls.indexOf('danm') !== -1 || cls.indexOf('input') !== -1 ||
            id.indexOf('chat') !== -1 || id.indexOf('danm') !== -1 ||
            dm.indexOf('danm') !== -1 || dm.indexOf('chat') !== -1 || dm.indexOf('editor') !== -1) {
          score += 20;
          break;
        }
        parent = parent.parentElement;
        depth++;
      }

      // 如果是 textarea 类型加分（弹幕框多为 textarea）
      if (el.tagName === 'TEXTAREA') {
        score += 15;
      }

      // 可以聚焦
      if (typeof el.focus === 'function') {
        score += 5;
      }

    } catch (e) { /* 某些跨域元素可能报错 */ }

    return score;
  }

  function findDanmakuInput(minScore) {
    var threshold = typeof minScore === 'number' ? minScore : 0;
    var candidates = collectAllInputs(document.body);

    var best = null;
    var bestScore = -Infinity;

    for (var i = 0; i < candidates.length; i++) {
      candidates[i].score = scoreInput(candidates[i]);
      var score = candidates[i].score;
      // 必须同时满足分数阈值和“像弹幕框”的语义/结构条件，
      // 否则页面顶部的搜索框、设置输入框也会被选中。
      if (score < threshold || !isPlausibleDanmaku(candidates[i].el)) continue;
      if (score > bestScore) {
        bestScore = score;
        best = candidates[i].el;
      }
    }

    if (CONFIG._debug) {
      console.log(LOG_PREFIX, '共找到 ' + candidates.length + ' 个输入候选，最高可用分：' + bestScore);
      if (!best) {
        for (var d = 0; d < candidates.length && d < 10; d++) {
          console.log(LOG_PREFIX, '  候选 ' + d + ': score=' + candidates[d].score,
            'tag=' + (candidates[d].el.tagName || '?'),
            'placeholder="' + (candidates[d].el.placeholder || '') + '"',
            'rect=' + candidates[d].el.getBoundingClientRect().width + 'x' + candidates[d].el.getBoundingClientRect().height);
        }
      }
    }

    if (!best) return null;
    console.log(LOG_PREFIX, '选定弹幕输入框（评分：' + bestScore + '）');
    return best;
  }

  /**
   * 对外暴露：收集所有候选输入框信息（供 /debug 命令使用）
   */
  function dumpInputCandidates() {
    var candidates = collectAllInputs(document.body);
    var scored = [];
    for (var i = 0; i < candidates.length; i++) {
      var s = scoreInput(candidates[i]);
      var el = candidates[i].el;
      scored.push({
        score: s,
        tag: el.tagName || '?',
        id: el.id || '',
        className: (el.className || '').toString().substring(0, 60),
        placeholder: el.placeholder || '',
        contenteditable: el.getAttribute('contenteditable') || '',
        rect: Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height),
        dataModule: el.getAttribute('data-module') || '',
        visible: el.getBoundingClientRect().width > 0,
      });
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    console.table(scored.slice(0, 15));
    return scored;
  }

  /**
   * 已知的弹幕输入框：解析一次后缓存，避免每次按键全量扫描。
   * 命中失败时重新解析；元素被站点重建时由 MutationObserver 兜底。
   */
  var _knownInput = null;

  function getAttr(el, name) {
    try {
      return el.getAttribute(name) || '';
    } catch (e) {
      return '';
    }
  }

  function hasChatAncestor(el) {
    var parent = el.parentElement;
    var depth = 0;
    while (parent && depth < 8) {
      var cls = (parent.className || '').toString().toLowerCase();
      var id = (parent.id || '').toLowerCase();
      var dm = getAttr(parent, 'data-module').toLowerCase();
      if (cls.indexOf('chat') !== -1 || cls.indexOf('danm') !== -1 || cls.indexOf('input') !== -1 ||
          id.indexOf('chat') !== -1 || id.indexOf('danm') !== -1 || id.indexOf('input') !== -1 ||
          dm.indexOf('chat') !== -1 || dm.indexOf('danm') !== -1 || dm.indexOf('editor') !== -1 ||
          dm.indexOf('input') !== -1) {
        return true;
      }
      parent = parent.parentElement;
      depth++;
    }
    return false;
  }

  function hasDanmakuSemantics(el) {
    var hints = [
      el.placeholder,
      getAttr(el, 'placeholder'),
      getAttr(el, 'aria-label'),
      getAttr(el, 'data-placeholder'),
      getAttr(el, 'title'),
    ];
    for (var i = 0; i < hints.length; i++) {
      var hint = String(hints[i] || '').toLowerCase();
      if (hint.indexOf('弹幕') !== -1 || hint.indexOf('发送') !== -1 || hint.indexOf('danmaku') !== -1) {
        return true;
      }
    }
    return hasChatAncestor(el);
  }

  function isPlausibleDanmaku(el) {
    if (!el || !el.tagName) return false;
    if (hasDanmakuSemantics(el)) return true;

    var tag = el.tagName;
    var ce = getAttr(el, 'contenteditable').toLowerCase();
    var isEditor = tag === 'TEXTAREA' || (tag !== 'INPUT' && (ce === 'true' || ce === '' || ce === 'plaintext-only'));
    if (!isEditor) return false;

    try {
      var rect = el.getBoundingClientRect();
      // 没有语义时只接受“聊天区里的宽编辑框”：下半屏、足够宽、位于聊天容器内。
      return rect.top > window.innerHeight * 0.5 && rect.width >= 150 && rect.height >= 20 && hasChatAncestor(el);
    } catch (e) {
      return false;
    }
  }

  function isConnected(el) {
    if (!el) return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    var node = el;
    while (node && node.parentElement) node = node.parentElement;
    return !!node && (node === document.body || node === document.documentElement);
  }

  function resolveKnownInput(force) {
    if (!force && _knownInput && isConnected(_knownInput)) return _knownInput;
    _knownInput = findDanmakuInput(CONFIG.KNOWN_INPUT_MIN_SCORE);
    return _knownInput;
  }

  function isDanmakuInput(el) {
    if (!el) return false;

    // 已知输入框（或其内部节点）直接放行
    if (_knownInput && isConnected(_knownInput) && (_knownInput === el || _knownInput.contains(el))) {
      return true;
    }

    var score = scoreInput({ el: el, score: 0 });
    if (isPlausibleDanmaku(el) && score >= CONFIG.KNOWN_INPUT_MIN_SCORE) {
      _knownInput = el;
      return true;
    }

    // 焦点元素不像弹幕框时，重新解析一次，防止 EVA 重建后缓存过期
    if (!_knownInput || !isConnected(_knownInput)) {
      resolveKnownInput(true);
    }
    return false;
  }

  function getDeepActiveElement() {
    var el = document.activeElement;
    var depth = 0;
    while (el && depth < 10) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        depth++;
        continue;
      }
      if (el.tagName === 'IFRAME') {
        try {
          var doc = el.contentDocument;
          if (doc && doc.activeElement) {
            el = doc.activeElement;
            depth++;
            continue;
          }
        } catch (e) { /* 跨域 iframe */ }
      }
      break;
    }
    return el;
  }

  function watchKnownInput() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    var timer = null;
    var observer = new MutationObserver(function () {
      // 只在缓存的输入框被移出文档时才重新解析，避免高频重排时反复全量扫描
      if (!_knownInput || isConnected(_knownInput)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        resolveKnownInput(true);
      }, CONFIG.OBSERVER_DEBOUNCE_MS);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── Document-Level Event Handler ──────────────────────────────

  var _keySeen = false;

  function onDocumentKeydown(e) {
    // 先校验房间：SPA 切房间后旧面板/旧历史都应当立刻作废
    ensureRoomContext();

    var activeEl = getDeepActiveElement();

    // 面板打开时优先处理面板自身：Esc 关闭、↑↓ 选择、Enter 应用
    if (UI.hasOpenPanel()) {
      // 搜索框里用输入法选词时，方向键/Enter 属于 IME，不要拦截
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        UI.hideAllPanels();
        return;
      }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
          !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        UI.navMove(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      // 历史面板 ←/→ 翻页；搜索框有内容时让方向键正常移动光标
      var historyPanel = UI._panelEl;
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
          historyPanel && historyPanel._bdsFlipPage &&
          !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey &&
          !(activeEl && activeEl.tagName === 'INPUT' && activeEl.value !== '')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        historyPanel._bdsFlipPage(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter' && UI.navApply()) {
        // 面板里按 Enter 只负责“填入”，不发送：吞掉这次 Enter，
        // 否则填入的弹幕会被站点立刻发出去。
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
    }

    if (!isDanmakuInput(activeEl)) return;

    if (!_keySeen) {
      _keySeen = true;
      console.log(LOG_PREFIX, '首次截获按键 key=' + e.key +
        ' tag=' + (activeEl.tagName || '?') +
        ' placeholder="' + (activeEl.placeholder || '') + '"');
    }

    if (e.isComposing) return;

    var text = InputAdapter.getValue(activeEl);

    // Ctrl+U / Cmd+U: 清空输入
    if ((e.ctrlKey || e.metaKey) && (e.key === 'u' || e.key === 'U')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      return;
    }

    // 方向键历史浏览
    // Shift / Ctrl / Alt / Cmd 组合键交给浏览器，避免破坏文本选择与段落跳转
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      if (HistoryManager.length === 0) return;
      var browsed = e.key === 'ArrowUp'
        ? HistoryManager.previous(text)
        : HistoryManager.next(text);
      if (browsed === null) return; // 已在底部/没有下一条：保持原生行为，不清空输入
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.setValue(activeEl, browsed);
      InputAdapter.moveCursorToEnd(activeEl);
      return;
    }

    // Enter
    if (e.key === 'Enter') {
      var trimmed = text.trim();

      // 任何一次真正的 Enter 都先收起浮层，避免面板开着却把消息发出去
      UI.hideAllPanels();

      if (trimmed && (trimmed.charAt(0) === '/' || trimmed.charAt(0) === '!' || trimmed.charAt(0) === '！')) {
        console.log(LOG_PREFIX, 'Enter命令: trimmed="' + trimmed + '" len=' + trimmed.length);
      }

      // //文本 — 发送以 / 开头的原文（去掉一个 /），避免命令被误触发
      if (trimmed.length >= 2 && trimmed.charAt(0) === '/' && trimmed.charAt(1) === '/') {
        var literal = trimmed.slice(1);
        if (!literal) {
          e.preventDefault();
          e.stopImmediatePropagation();
          InputAdapter.clear(activeEl);
          return;
        }
        InputAdapter.setValue(activeEl, literal);
        InputAdapter.moveCursorToEnd(activeEl);
        SendTracker.arm(literal, activeEl);
        // 不 preventDefault — 让 Bilibili 正常发送
        return;
      }

      // /help 或 /?
      if (trimmed === '/help' || trimmed === '/?') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        UI.showHelpPanel();
        return;
      }

      // /settings 或 /set
      if (trimmed === '/settings' || trimmed === '/set') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        UI.showSettingsPanel(activeEl);
        return;
      }

      // /export — 导出当前房间的历史与收藏为 JSON
      if (trimmed === '/export') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        exportCurrentRoom();
        return;
      }

      // /import — 从 JSON 合并到当前房间
      if (trimmed === '/import') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        importCurrentRoom();
        return;
      }

      // /clear
      if (trimmed === '/clear') {
        e.preventDefault();
        e.stopImmediatePropagation();
        HistoryManager.clear();
        InputAdapter.clear(activeEl);
        UI.showToast('历史记录已清空');
        return;
      }

      // /pin xxx — 快速收藏
      var pinMatch = trimmed.match(/^\/pin\s+(.+)/);
      if (pinMatch) {
        e.preventDefault();
        e.stopImmediatePropagation();
        var pinContent = pinMatch[1].trim();
        if (pinContent) {
          PinManager.add(pinContent);
          InputAdapter.clear(activeEl);
          UI.showToast('已收藏：' + pinContent);
        }
        return;
      }

      // /pins — 查看收藏列表
      if (trimmed === '/pins') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        UI.hidePinsPanel();
        UI.showPinsPanel(activeEl);
        return;
      }

      // /his 或 /history
      if (trimmed === '/his' || trimmed === '/history') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        UI.hideHistoryPanel();
        var allHistory = HistoryManager.getAll();
        UI.showHistoryPanel(allHistory, activeEl, '历史弹幕');
        if (allHistory.length === 0) UI.showToast('暂无历史弹幕');
        return;
      }

      // /debug
      if (trimmed === '/debug') {
        e.preventDefault();
        e.stopImmediatePropagation();
        resolveKnownInput(true);
        var scored = dumpInputCandidates();
        InputAdapter.clear(activeEl);
        UI.showToast('已找到 ' + scored.length + ' 个输入候选，详情查看控制台 (F12)');
        return;
      }

      // !关键词搜索（兼容半角 ! 和全角 ！）
      if (trimmed.length > 1 && (trimmed.charAt(0) === '!' || trimmed.charAt(0) === '！')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        var keyword = trimmed.slice(1).trim();
        if (!keyword) return;
        var allHistory = HistoryManager.getAll();
        var matches = HistoryManager.searchAll(keyword);
        UI.hideHistoryPanel();
        if (matches.length === 0) UI.showToast('未找到匹配历史：' + keyword);
        UI.showHistoryPanel(allHistory, activeEl, '搜索 "' + keyword + '"', keyword);
        return;
      }

      // #N 快速发送收藏
      var hashMatch = trimmed.match(/^#(\d+)$/);
      if (hashMatch) {
        var n = parseInt(hashMatch[1], 10);
        if (n >= 1 && n <= PinManager._pins.length) {
          var pinContent = PinManager._pins[n - 1];
          InputAdapter.setValue(activeEl, pinContent);
          InputAdapter.moveCursorToEnd(activeEl);
          SendTracker.arm(pinContent, activeEl);
          // 不 preventDefault — 让 Bilibili 正常发送
          return;
        } else {
          e.preventDefault();
          e.stopImmediatePropagation();
          UI.showToast('收藏编号无效：#' + n + '（共 ' + PinManager._pins.length + ' 条）');
          return;
        }
      }

      // 普通弹幕
      SendTracker.arm(trimmed, activeEl);
    }
  }

  /**
   * 判断点击目标是否是"发送"按钮。
   * 只认按钮语义和发送文案，不再用输入框周围 50px 的空间启发式。
   */
  function isSendButtonClick(e, input) {
    var target = e.target;
    if (!target || target === document.body || target === document.documentElement) return false;
    if (target === input || (input && input.contains && input.contains(target))) return false;
    if (UI.panelContains(target)) return false;

    var node = target;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 4) {
      // 跳过包含输入框的容器（比如整个聊天面板）
      if (node.contains && node.contains(input)) {
        node = node.parentElement;
        depth++;
        continue;
      }

      var tag = (node.tagName || '').toUpperCase();
      var cls = (node.className || '').toString().toLowerCase();
      var role = (node.getAttribute('role') || '').toLowerCase();
      var aria = (node.getAttribute('aria-label') || '').toLowerCase();
      var label = (node.textContent || '').trim().slice(0, 8);
      var buttonish = tag === 'BUTTON' || tag === 'A' || role === 'button' || /(send|submit)/i.test(cls);

      if (buttonish) {
        var sendish = label.indexOf('发送') !== -1 || aria.indexOf('发送') !== -1 ||
          /send|submit/.test(cls) || /send|submit/.test(aria);
        if (sendish) return true;
      }

      node = node.parentElement;
      depth++;
    }
    return false;
  }

  function installKeyHandler() {
    document.addEventListener('keydown', onDocumentKeydown, true);
    console.log(LOG_PREFIX, '文档级键盘监听已安装（capturing 阶段）');

    // 鼠标点击"发送"按钮也记入历史
    document.addEventListener('mousedown', function (e) {
      var activeEl = getDeepActiveElement();
      if (!isDanmakuInput(activeEl)) return;
      ensureRoomContext();
      var text = InputAdapter.getValue(activeEl).trim();
      if (!text) return;
      if (isSendButtonClick(e, activeEl)) {
        SendTracker.arm(text, activeEl);
      }
    }, true);
    console.log(LOG_PREFIX, '文档级鼠标监听已安装（capturing 阶段）');
  }

  // ── Main ──────────────────────────────────────────────────────

  // 暴露到全局，方便在控制台手动调试
  window.__BDS__ = {
    findDanmakuInput: findDanmakuInput,
    dumpInputCandidates: dumpInputCandidates,
    getKnownInput: function () { return _knownInput; },
    refreshKnownInput: function () { return resolveKnownInput(true); },
    HistoryManager: HistoryManager,
    PinManager: PinManager,
    Settings: Settings,
    getRoomId: getRoomId,
    buildExportPayload: buildExportPayload,
    get config() { return CONFIG; },
  };

  function main() {
    try {
      console.log(LOG_PREFIX, 'main() 开始，readyState=' + document.readyState);
      Settings.load();
      HistoryManager.load();
      PinManager.load();
      _loadedRoomId = getRoomId();
      installKeyHandler();
      resolveKnownInput(true);
      watchKnownInput();
      console.log(LOG_PREFIX, 'v0.2.4 启动完成，房间 ' + getRoomId() +
        '，历史 ' + HistoryManager.length + ' 条（面板显示最近 ' + Settings.get('historyLimit') + ' 条），收藏 ' +
        PinManager._pins.length + ' 条，发送确认=' + (Settings.get('confirmSend') ? '开' : '关'));
      UI.showToast('Danmaku Shell 已就绪');
    } catch (e) {
      console.error(LOG_PREFIX, '启动失败：', e);
      UI.showToast('Danmaku Shell 启动失败，查看控制台 (F12)');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
