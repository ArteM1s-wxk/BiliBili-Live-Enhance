// ==UserScript==
// @name         Bilibili Live Danmaku Shell
// @namespace    https://github.com/yourname/bilibili-live-danmaku-shell
// @version      0.1.0
// @description  为 Bilibili 直播间弹幕输入框增加类 Shell 的历史记录与快捷编辑功能
// @author       yourname
// @match        https://live.bilibili.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  const LOG_PREFIX = '[BiliDanmakuShell]';
  const CONFIG = {
    STORAGE_KEY: 'bili_live_danmaku_shell_history',
    MAX_HISTORY: 100,
    HISTORY_PANEL_LIMIT: 10,
    TOAST_DURATION: 2000,
    OBSERVER_DEBOUNCE_MS: 300,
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
      const len = this.getValue(input).length;
      if (input.setSelectionRange) {
        input.setSelectionRange(len, len);
      } else if (typeof input.selectionStart !== 'undefined') {
        input.selectionStart = len;
        input.selectionEnd = len;
      }
      input.focus();
    },

    _dispatchInput(input) {
      const ev = new InputEvent('input', { bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
    },
  };

  // ── HistoryManager ────────────────────────────────────────────

  const HistoryManager = {
    _history: [],
    _index: 0,
    _draft: '',

    load() {
      try {
        const raw = GM_getValue(CONFIG.STORAGE_KEY, null);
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
    },

    persist() {
      try {
        GM_setValue(CONFIG.STORAGE_KEY, this._history);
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
    },

    get length() {
      return this._history.length;
    },

    previous(currentValue) {
      if (this._history.length === 0) return null;
      // 首次从底部进入历史浏览时保存草稿
      if (this._index === this._history.length) {
        this._draft = currentValue || '';
      }
      if (this._index > 0) {
        this._index--;
      }
      return this._history[this._index];
    },

    next() {
      if (this._history.length === 0) return null;
      if (this._index < this._history.length) {
        this._index++;
      }
      if (this._index >= this._history.length) {
        return this._draft;
      }
      return this._history[this._index];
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

    clear() {
      this._history = [];
      this._index = 0;
      this._draft = '';
      try {
        GM_setValue(CONFIG.STORAGE_KEY, []);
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

  // ── UI ────────────────────────────────────────────────────────

  const UI = {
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
      s.position = 'fixed';
      s.bottom = '80px';
      s.left = '50%';
      s.transform = 'translateX(-50%)';
      s.backgroundColor = 'rgba(0,0,0,0.8)';
      s.color = '#fff';
      s.padding = '8px 20px';
      s.borderRadius = '6px';
      s.fontSize = '14px';
      s.zIndex = '99999';
      s.pointerEvents = 'none';
      s.transition = 'opacity 0.3s';
      s.opacity = '1';
      s.whiteSpace = 'nowrap';
      document.body.appendChild(el);
      this._toastEl = el;
      var self = this;
      this._toastTimer = setTimeout(function () {
        el.style.opacity = '0';
        setTimeout(function () {
          if (el.parentNode) el.remove();
          if (self._toastEl === el) self._toastEl = null;
        }, 300);
      }, CONFIG.TOAST_DURATION);
    },

    _panelEl: null,

    showHistoryPanel(historyList, input) {
      this.hideHistoryPanel();
      var panel = document.createElement('div');
      panel.className = 'bds-history-panel';
      var s = panel.style;
      s.position = 'fixed';
      s.bottom = '60px';
      s.left = '50%';
      s.transform = 'translateX(-50%)';
      s.backgroundColor = 'rgba(30,30,30,0.95)';
      s.color = '#eee';
      s.borderRadius = '8px';
      s.padding = '12px 16px';
      s.zIndex = '100000';
      s.minWidth = '340px';
      s.maxWidth = '520px';
      s.maxHeight = '400px';
      s.overflowY = 'auto';
      s.boxShadow = '0 4px 24px rgba(0,0,0,0.5)';
      s.fontSize = '14px';
      s.lineHeight = '1.6';

      var header = document.createElement('div');
      header.textContent = '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）';
      header.style.fontSize = '12px';
      header.style.color = '#999';
      header.style.marginBottom = '8px';
      header.style.borderBottom = '1px solid rgba(255,255,255,0.1)';
      header.style.paddingBottom = '6px';
      header.style.display = 'flex';
      header.style.justifyContent = 'space-between';
      header.style.alignItems = 'center';

      var closeBtn = document.createElement('span');
      closeBtn.textContent = '✕';
      closeBtn.style.cursor = 'pointer';
      closeBtn.style.fontSize = '16px';
      closeBtn.style.color = '#999';
      closeBtn.style.padding = '0 4px';
      closeBtn.addEventListener('click', function () {
        UI.hideHistoryPanel();
      });
      header.appendChild(closeBtn);
      panel.appendChild(header);

      if (historyList.length === 0) {
        var emptyEl = document.createElement('div');
        emptyEl.textContent = '暂无历史弹幕';
        emptyEl.style.color = '#888';
        emptyEl.style.textAlign = 'center';
        emptyEl.style.padding = '16px 0';
        panel.appendChild(emptyEl);
      } else {
        for (var i = 0; i < historyList.length; i++) {
          (function (text) {
            var item = document.createElement('div');
            var num = document.createElement('span');
            num.textContent = (i + 1) + '. ';
            num.style.color = '#666';
            num.style.fontSize = '12px';
            item.appendChild(num);
            var span = document.createElement('span');
            span.textContent = text;
            span.style.cursor = 'pointer';
            span.style.wordBreak = 'break-all';
            item.style.padding = '4px 0';
            item.style.cursor = 'pointer';
            item.style.borderBottom = '1px solid rgba(255,255,255,0.04)';
            item.addEventListener('mouseenter', function () {
              item.style.backgroundColor = 'rgba(255,255,255,0.08)';
            });
            item.addEventListener('mouseleave', function () {
              item.style.backgroundColor = '';
            });
            item.addEventListener('click', function () {
              InputAdapter.setValue(input, text);
              InputAdapter.moveCursorToEnd(input);
              UI.hideHistoryPanel();
              UI.showToast('已填入历史弹幕');
            });
            panel.appendChild(item);
          })(historyList[i]);
        }
      }

      var clickOutside = function (e) {
        if (!panel.contains(e.target)) {
          UI.hideHistoryPanel();
          document.removeEventListener('click', clickOutside, true);
        }
      };
      setTimeout(function () {
        document.addEventListener('click', clickOutside, true);
      }, 0);

      document.body.appendChild(panel);
      this._panelEl = panel;
    },

    hideHistoryPanel() {
      if (this._panelEl) {
        this._panelEl.remove();
        this._panelEl = null;
      }
    },
  };

  // ── Input Finder ──────────────────────────────────────────────

  function isVisible(el) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 10) return false;
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    return true;
  }

  function findDanmakuInput() {
    // 尝试多种选择器查找弹幕输入框
    var selectors = [
      // Bilibili 新版直播间常见输入框
      'textarea[placeholder*="弹幕"]',
      'textarea[placeholder*="发送"]',
      'input[placeholder*="弹幕"]',
      'input[placeholder*="发送"]',
      // 通用兜底
      '.chat-input-ctnr textarea',
      '.chat-input-area textarea',
      '.chat-input textarea',
      '[class*="chat"] textarea',
      '[class*="danmaku"] textarea',
      '[class*="danmu"] textarea',
      '[class*="input"] textarea',
      'textarea',
      'input[type="text"]',
      '[contenteditable="true"]',
    ];

    for (var i = 0; i < selectors.length; i++) {
      try {
        var els = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < els.length; j++) {
          if (isVisible(els[j])) {
            console.log(LOG_PREFIX, '找到输入框：' + selectors[i]);
            return els[j];
          }
        }
      } catch (e) {
        // 选择器语法错误时跳过
      }
    }
    return null;
  }

  // ── Event Binding ─────────────────────────────────────────────

  function bindInput(input) {
    if (!input || input.dataset.danmakuShellBound === '1') return;

    input.dataset.danmakuShellBound = '1';
    console.log(LOG_PREFIX, '绑定输入框事件');

    input.addEventListener('keydown', function (e) {
      var text = InputAdapter.getValue(input);

      // Ctrl+U: 清空输入
      if (e.ctrlKey && e.key === 'u') {
        e.preventDefault();
        InputAdapter.clear(input);
        return;
      }

      // ArrowUp
      if (e.key === 'ArrowUp') {
        if (HistoryManager.length === 0) return;
        e.preventDefault();
        var prev = HistoryManager.previous(text);
        if (prev !== null) {
          InputAdapter.setValue(input, prev);
          InputAdapter.moveCursorToEnd(input);
        }
        return;
      }

      // ArrowDown
      if (e.key === 'ArrowDown') {
        if (HistoryManager.length === 0) return;
        e.preventDefault();
        var nextVal = HistoryManager.next();
        if (nextVal !== null) {
          InputAdapter.setValue(input, nextVal);
          InputAdapter.moveCursorToEnd(input);
        }
        return;
      }

      // Enter
      if (e.key === 'Enter') {
        var trimmed = text.trim();

        // /clear
        if (trimmed === '/clear') {
          e.preventDefault();
          e.stopPropagation();
          HistoryManager.clear();
          InputAdapter.clear(input);
          UI.showToast('历史记录已清空');
          return;
        }

        // /history
        if (trimmed === '/history') {
          e.preventDefault();
          e.stopPropagation();
          UI.hideHistoryPanel();
          var recent = HistoryManager.getRecent();
          UI.showHistoryPanel(recent, input);
          if (recent.length === 0) {
            UI.showToast('暂无历史弹幕');
          }
          return;
        }

        // !关键词搜索
        if (trimmed.length > 1 && trimmed.charAt(0) === '!') {
          e.preventDefault();
          e.stopPropagation();
          var keyword = trimmed.slice(1).trim();
          if (keyword) {
            var found = HistoryManager.search(keyword);
            if (found !== null) {
              InputAdapter.setValue(input, found);
              InputAdapter.moveCursorToEnd(input);
              UI.showToast('已填入历史弹幕');
            } else {
              UI.showToast('未找到匹配历史：' + keyword);
            }
          }
          return;
        }

        // 普通弹幕：保存历史
        HistoryManager.save(trimmed);
      }
    });
  }

  // ── Observer ──────────────────────────────────────────────────

  var _observerTimer = null;

  function startObserver() {
    var observer = new MutationObserver(function () {
      if (_observerTimer) clearTimeout(_observerTimer);
      _observerTimer = setTimeout(function () {
        var input = findDanmakuInput();
        if (input) {
          bindInput(input);
        }
      }, CONFIG.OBSERVER_DEBOUNCE_MS);
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    // 初始查找
    var input = findDanmakuInput();
    if (input) bindInput(input);

    console.log(LOG_PREFIX, '已启动 DOM 监听');
  }

  // ── Main ──────────────────────────────────────────────────────

  function main() {
    try {
      HistoryManager.load();
      startObserver();
      console.log(LOG_PREFIX, 'v0.1.0 启动完成，历史 ' + HistoryManager.length + ' 条');
    } catch (e) {
      console.error(LOG_PREFIX, '启动失败：', e);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
