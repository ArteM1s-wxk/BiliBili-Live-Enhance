// ==UserScript==
// @name         Bilibili Live Danmaku Shell
// @namespace    https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance
// @version      0.2.1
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
    POLLING_INTERVAL_MS: 2000,
    POLLING_MAX_ATTEMPTS: 30,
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
    UI.hideHistoryPanel();
    UI.hidePinsPanel();
  }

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
        input.value = val;
      } else if (input.innerText !== undefined) {
        input.innerText = val;
      }
      this._dispatchInput(input);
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

    _dispatchInput(input) {
      var ev = new InputEvent('input', { bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      // 额外派发 change 事件，兼容不同框架的事件监听
      var ce = new Event('change', { bubbles: true, cancelable: true });
      input.dispatchEvent(ce);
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
    _createPanelShell(title, closeCallback) {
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

    _panelEl: null,

    showHistoryPanel(historyList, input, title) {
      this.hideHistoryPanel();
      title = title || '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）';

      var shell = this._createPanelShell(title, function () { UI.hideHistoryPanel(); });
      var panel = shell.panel;
      var body = shell.body;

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
              InputAdapter.setValue(input, text);
              InputAdapter.moveCursorToEnd(input);
              UI.hideHistoryPanel();
              UI.showToast('已填入历史弹幕');
            });
            body.appendChild(item);
          })(historyList[i]);
        }
      }

      document.body.appendChild(panel);
      this._panelEl = panel;

      var clickOutside = function (e) {
        if (!panel.contains(e.target)) {
          UI.hideHistoryPanel();
        }
      };
      // 监听器跟着面板实例走，关闭面板时统一注销，避免残留
      panel._bdsClickOutside = clickOutside;
      setTimeout(function () {
        if (!panel.parentNode) return; // 面板在定时器执行前已关闭
        document.addEventListener('click', clickOutside, true);
      }, 0);
    },

    hideHistoryPanel() {
      var panel = this._panelEl;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._panelEl = null;
    },

    _pinsPanelEl: null,

    showPinsPanel(input) {
      this.hidePinsPanel();
      var pins = PinManager.getAll();

      var shell = this._createPanelShell('收藏列表（' + pins.length + ' 条）', function () { UI.hidePinsPanel(); });
      var panel = shell.panel;
      var body = shell.body;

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
            span.addEventListener('click', function () {
              InputAdapter.setValue(input, text);
              InputAdapter.moveCursorToEnd(input);
              UI.hidePinsPanel();
              UI.showToast('已填入收藏弹幕');
            });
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
            body.appendChild(item);
          })(i, pins[i]);
        }
      }

      document.body.appendChild(panel);
      this._pinsPanelEl = panel;

      var clickOutside = function (e) {
        if (!panel.contains(e.target)) {
          UI.hidePinsPanel();
        }
      };
      // 监听器跟着面板实例走，关闭面板时统一注销，避免残留
      panel._bdsClickOutside = clickOutside;
      setTimeout(function () {
        if (!panel.parentNode) return; // 面板在定时器执行前已关闭
        document.addEventListener('click', clickOutside, true);
      }, 0);
    },

    hidePinsPanel() {
      var panel = this._pinsPanelEl;
      if (!panel) return;
      if (panel._bdsClickOutside) {
        document.removeEventListener('click', panel._bdsClickOutside, true);
      }
      panel.remove();
      this._pinsPanelEl = null;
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

      // placeholder 包含弹幕/发送关键词
      var ph = (el.placeholder || el.getAttribute('placeholder') || '').toLowerCase();
      if (ph.indexOf('弹幕') !== -1 || ph.indexOf('发送') !== -1) {
        score += 80;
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

  function findDanmakuInput() {
    var candidates = collectAllInputs(document.body);

    // 打分
    var best = null;
    var bestScore = -Infinity;

    for (var i = 0; i < candidates.length; i++) {
      candidates[i].score = scoreInput(candidates[i]);
      if (candidates[i].score > bestScore) {
        bestScore = candidates[i].score;
        best = candidates[i].el;
      }
    }

    // 需要正分才认为是有效匹配（排除隐藏/微小的元素）
    if (bestScore < 0) {
      if (CONFIG._debug) {
        console.log(LOG_PREFIX, '未找到有效输入框，候选数：' + candidates.length + '，最高分：' + bestScore);
        for (var d = 0; d < candidates.length && d < 10; d++) {
          console.log(LOG_PREFIX, '  候选 ' + d + ': score=' + candidates[d].score,
            'tag=' + (candidates[d].el.tagName || '?'),
            'placeholder="' + (candidates[d].el.placeholder || '') + '"',
            'rect=' + candidates[d].el.getBoundingClientRect().width + 'x' + candidates[d].el.getBoundingClientRect().height);
        }
      }
      return null;
    }

    if (CONFIG._debug) {
      console.log(LOG_PREFIX, '共找到 ' + candidates.length + ' 个输入候选，最高分：' + bestScore);
      console.log(LOG_PREFIX, '选中元素：', best);
    }

    console.log(LOG_PREFIX, '找到弹幕输入框（评分：' + bestScore + '）');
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

  // ── Document-Level Event Handler ──────────────────────────────

  /**
   * 判断 activeElement 是否"像弹幕输入框"
   * 不再需要找到并绑定特定元素，直接检测当前焦点元素
   */
  function looksLikeDanmakuInput(el) {
    if (!el) return false;
    var tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      var t = (el.type || '').toLowerCase();
      if (t === 'text' || t === '') {
        return el.getBoundingClientRect().width > 80;
      }
      return false;
    }
    var ce = el.getAttribute('contenteditable');
    if (ce === 'true' || ce === '' || ce === 'plaintext-only') return true;
    return false;
  }

  var _keySeen = false;

  function onDocumentKeydown(e) {
    var activeEl = document.activeElement;
    if (!looksLikeDanmakuInput(activeEl)) return;

    ensureRoomContext();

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

      if (trimmed && (trimmed.charAt(0) === '/' || trimmed.charAt(0) === '!' || trimmed.charAt(0) === '！')) {
        console.log(LOG_PREFIX, 'Enter命令: trimmed="' + trimmed + '" len=' + trimmed.length);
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
          HistoryManager.save(pinContent);
          // 不 preventDefault — 让 Bilibili 正常发送
          return;
        } else {
          e.preventDefault();
          e.stopImmediatePropagation();
          UI.showToast('收藏编号无效：#' + n + '（共 ' + PinManager._pins.length + ' 条）');
          return;
        }
      }

      // 普通弹幕：保存历史
      HistoryManager.save(trimmed);
    }
  }

  function installKeyHandler() {
    document.addEventListener('keydown', onDocumentKeydown, true);
    console.log(LOG_PREFIX, '文档级键盘监听已安装（capturing 阶段）');

    // 鼠标点击"发送"按钮也保存历史
    document.addEventListener('mousedown', function (e) {
      var activeEl = document.activeElement;
      if (!looksLikeDanmakuInput(activeEl)) return;
      ensureRoomContext();
      var text = InputAdapter.getValue(activeEl).trim();
      if (!text) return;
      // 空间启发式：点击位置在输入框附近 50px 内
      var rect = activeEl.getBoundingClientRect();
      var margin = 50;
      if (e.clientX >= rect.left - margin &&
          e.clientX <= rect.right + margin &&
          e.clientY >= rect.top - margin &&
          e.clientY <= rect.bottom + margin) {
        HistoryManager.save(text);
      }
    }, true);
    console.log(LOG_PREFIX, '文档级鼠标监听已安装（capturing 阶段）');
  }

  // ── Main ──────────────────────────────────────────────────────

  // 暴露到全局，方便在控制台手动调试
  window.__BDS__ = {
    findDanmakuInput: findDanmakuInput,
    dumpInputCandidates: dumpInputCandidates,
    HistoryManager: HistoryManager,
    PinManager: PinManager,
    getRoomId: getRoomId,
    get config() { return CONFIG; },
  };

  function main() {
    try {
      console.log(LOG_PREFIX, 'main() 开始，readyState=' + document.readyState);
      HistoryManager.load();
      PinManager.load();
      _loadedRoomId = getRoomId();
      installKeyHandler();
      console.log(LOG_PREFIX, 'v0.2.1 启动完成，房间 ' + getRoomId() + '，历史 ' + HistoryManager.length + ' 条，收藏 ' + PinManager._pins.length + ' 条');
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
