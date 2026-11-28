// ==UserScript==
// @name         Bilibili Live Danmaku Shell
// @namespace    https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance
// @version      0.2.2
// @description  为 Bilibili 直播间弹幕输入框增加类 Shell 的历史记录与快捷编辑功能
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
    MAX_HISTORY: 100,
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

  // ── Settings ──────────────────────────────────────────────────
  //
  // 设置是全局的（不按房间区分）。目前只有 confirmSend 一项：
  // 开启时只有"站点清空了输入框"才记历史；关闭时退回 Enter/点击即记。

  var SETTINGS_KEY = CONFIG.STORAGE_PREFIX + '_settings';

  const SETTINGS_SCHEMA = [
    {
      key: 'confirmSend',
      label: '发送确认后记入历史',
      desc: '开启：输入框被清空（发送成功）才记录；关闭：按 Enter / 点发送即记录',
    },
  ];

  const Settings = {
    _data: { confirmSend: true },

    load() {
      try {
        var raw = GM_getValue(SETTINGS_KEY, null);
        if (raw && typeof raw === 'object') {
          for (var k in this._data) {
            if (Object.prototype.hasOwnProperty.call(raw, k)) {
              this._data[k] = !!raw[k];
            }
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
      this._data[key] = !!value;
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
      try {
        const raw = GM_getValue(storageKey('history'), null);
        if (Array.isArray(raw)) {
          this._history = raw.filter(function (s) { return typeof s === 'string' && s.trim().length > 0; });
        } else {
          this._history = [];
        }
      } catch (e) {
        console.warn(LOG_PREFIX, '加载历史记录失败：', e);
        this._history = [];
      }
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
        if (this._history[i] === t) {
          this._history.splice(i, 1);
        }
      }
      this._history.push(t);
      // 超过上限则删除最早记录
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
      this._browseValue = this._history[this._index];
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
      this._browseValue = this._history[this._index];
      return this._browseValue;
    },

    search(keyword) {
      var kw = keyword.trim().toLowerCase();
      if (!kw) return null;
      for (var i = this._history.length - 1; i >= 0; i--) {
        if (this._history[i].toLowerCase().indexOf(kw) !== -1) {
          return this._history[i];
        }
      }
      return null;
    },

    searchAll(keyword) {
      var kw = keyword.trim().toLowerCase();
      if (!kw) return [];
      var results = [];
      for (var i = this._history.length - 1; i >= 0; i--) {
        if (this._history[i].toLowerCase().indexOf(kw) !== -1) {
          results.push(this._history[i]);
        }
      }
      return results; // 从新到旧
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

    getRecent(count) {
      count = count || CONFIG.HISTORY_PANEL_LIMIT;
      var start = Math.max(0, this._history.length - count);
      var result = this._history.slice(start);
      result.reverse();
      return result;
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
        if (!panel.contains(e.target)) {
          closeFn();
        }
      };
      panel._bdsClickOutside = clickOutside;
      setTimeout(function () {
        if (!panel.parentNode) return;
        document.addEventListener('click', clickOutside, true);
      }, 0);
    },

    _panelEl: null,

    showHistoryPanel(historyList, input, title) {
      this.hideAllPanels();
      title = title || '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）';

      var shell = this._createPanelShell(title, function () { UI.hideHistoryPanel(); },
        '↑↓ 选择 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;
      var navItems = [];

      if (historyList.length === 0) {
        var emptyEl = document.createElement('div');
        emptyEl.textContent = '暂无历史弹幕';
        emptyEl.style.setProperty('color', UI._theme.textSecondary, 'important');
        emptyEl.style.setProperty('text-align', 'center', 'important');
        emptyEl.style.setProperty('padding', '16px 0', 'important');
        body.appendChild(emptyEl);
      } else {
        for (var i = 0; i < historyList.length; i++) {
          (function (text) {
            var item = document.createElement('div');
            UI._setPanelItemBase(item);

            var applyHistoryItem = function () {
              InputAdapter.setValue(input, text);
              InputAdapter.moveCursorToEnd(input);
              UI.hideHistoryPanel();
              UI.showToast('已填入历史弹幕');
            };

            var num = document.createElement('span');
            num.textContent = (i + 1) + '. ';
            num.style.setProperty('color', UI._theme.textMuted, 'important');
            num.style.setProperty('font-size', '11px', 'important');
            num.style.setProperty('flex-shrink', '0', 'important');
            num.style.setProperty('min-width', '24px', 'important');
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

            // 星标按钮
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
            body.appendChild(item);
          })(historyList[i]);
        }
      }

      this._setNav(navItems);
      document.body.appendChild(panel);
      this._panelEl = panel;
      this._registerClickOutside(panel, function () { UI.hideHistoryPanel(); });
    },

    hideHistoryPanel() {
      var panel = this._panelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._panelEl = null;
    },

    _pinsPanelEl: null,

    showPinsPanel(input) {
      this.hideAllPanels();
      var pins = PinManager.getAll();

      var shell = this._createPanelShell('收藏列表（' + pins.length + ' 条）',
        function () { UI.hidePinsPanel(); }, '↑↓ 选择 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;
      var navItems = [];

      if (pins.length === 0) {
        var emptyEl = document.createElement('div');
        emptyEl.textContent = '暂无收藏';
        emptyEl.style.setProperty('color', UI._theme.textSecondary, 'important');
        emptyEl.style.setProperty('text-align', 'center', 'important');
        emptyEl.style.setProperty('padding', '16px 0', 'important');
        body.appendChild(emptyEl);
      } else {
        for (var i = 0; i < pins.length; i++) {
          (function (index, text) {
            var item = document.createElement('div');
            UI._setPanelItemBase(item);

            var applyPinItem = function () {
              InputAdapter.setValue(input, text);
              InputAdapter.moveCursorToEnd(input);
              UI.hidePinsPanel();
              UI.showToast('已填入收藏弹幕');
            };

            // 序号 badge
            var badge = document.createElement('span');
            badge.textContent = '#' + (index + 1);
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

            // 文本
            var span = document.createElement('span');
            span.textContent = text;
            span.style.setProperty('cursor', 'pointer', 'important');
            span.style.setProperty('word-break', 'break-word', 'important');
            span.style.setProperty('color', UI._theme.textPrimary, 'important');
            span.style.setProperty('font-size', '13.5px', 'important');
            span.style.setProperty('line-height', '1.5', 'important');
            span.style.setProperty('flex', '1', 'important');
            span.addEventListener('click', applyPinItem);
            item.appendChild(span);

            // 操作按钮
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
              PinManager.moveUp(index);
              UI.showPinsPanel(input);
            });
            actions.appendChild(upBtn);

            var downBtn = makeBtn('↓', '下移');
            downBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              PinManager.moveDown(index);
              UI.showPinsPanel(input);
            });
            actions.appendChild(downBtn);

            var delBtn = makeBtn('✕', '删除');
            delBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              PinManager.remove(index);
              UI.showPinsPanel(input);
            });
            actions.appendChild(delBtn);

            item.appendChild(actions);
            navItems.push({ el: item, apply: applyPinItem });
            body.appendChild(item);
          })(i, pins[i]);
        }
      }

      this._setNav(navItems);
      document.body.appendChild(panel);
      this._pinsPanelEl = panel;
      this._registerClickOutside(panel, function () { UI.hidePinsPanel(); });
    },

    hidePinsPanel() {
      var panel = this._pinsPanelEl;
      this._nav = null;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._pinsPanelEl = null;
    },

    _helpPanelEl: null,

    showHelpPanel() {
      this.hideAllPanels();
      var shell = this._createPanelShell('命令帮助', function () { UI.hideHelpPanel(); }, 'Esc 关闭');
      var body = shell.body;
      var rows = [
        ['/his', '查看最近历史弹幕'],
        ['/pins', '查看收藏列表'],
        ['/pin 内容', '收藏一条弹幕'],
        ['#N', '发送第 N 条收藏（如 #1）'],
        ['!关键词', '搜索历史弹幕'],
        ['//文本', '发送以 / 开头的原文（去掉一个 /）'],
        ['/clear', '清空本房间历史'],
        ['/debug', '输出输入框诊断信息到控制台'],
        ['/settings', '打开设置'],
        ['/help', '显示本帮助'],
        ['↑ / ↓', '在输入框内浏览历史'],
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
        '↑↓ 选择 · Enter 切换 · Esc 关闭');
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

          var on = Settings.get(def.key);
          var state = document.createElement('span');
          state.textContent = on ? '开' : '关';
          state.style.setProperty('flex-shrink', '0', 'important');
          state.style.setProperty('margin-left', '12px', 'important');
          state.style.setProperty('padding', '2px 10px', 'important');
          state.style.setProperty('border-radius', '10px', 'important');
          state.style.setProperty('font-size', '12px', 'important');
          state.style.setProperty('color', on ? '#0b0b0b' : UI._theme.textSecondary, 'important');
          state.style.setProperty('background', on ? UI._theme.accent : 'rgba(255,255,255,0.08)', 'important');
          row.appendChild(state);

          var apply = function () {
            Settings.toggle(def.key);
            UI.showSettingsPanel(input);
          };
          row.addEventListener('click', apply);
          navItems.push({ el: row, apply: apply });
          body.appendChild(row);
        })(SETTINGS_SCHEMA[i]);
      }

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

      // /settings
      if (trimmed === '/settings') {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(activeEl);
        UI.showSettingsPanel(activeEl);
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
        var recent = HistoryManager.getRecent();
        UI.showHistoryPanel(recent, activeEl, '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）');
        if (recent.length === 0) UI.showToast('暂无历史弹幕');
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
        var matches = HistoryManager.searchAll(keyword);
        UI.hideHistoryPanel();
        if (matches.length > 0) {
          UI.showHistoryPanel(matches, activeEl, '搜索 "' + keyword + '"（' + matches.length + ' 条匹配）');
        } else {
          UI.showToast('未找到匹配历史：' + keyword);
        }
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
      console.log(LOG_PREFIX, 'v0.2.2 启动完成，房间 ' + getRoomId() +
        '，历史 ' + HistoryManager.length + ' 条，收藏 ' + PinManager._pins.length +
        ' 条，发送确认=' + (Settings.get('confirmSend') ? '开' : '关'));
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
