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

  // 最早期的日志，验证脚本是否被注入
  console.log('%c[BiliDanmakuShell] %c脚本已注入，等待页面就绪...',
    'color:#00a1d6;font-weight:bold', 'color:inherit');

  const LOG_PREFIX = '[BiliDanmakuShell]';
  const CONFIG = {
    STORAGE_KEY: 'bili_live_danmaku_shell_history',
    MAX_HISTORY: 100,
    HISTORY_PANEL_LIMIT: 10,
    TOAST_DURATION: 2000,
    OBSERVER_DEBOUNCE_MS: 300,
    POLLING_INTERVAL_MS: 2000,
    POLLING_MAX_ATTEMPTS: 30,
    _debug: false,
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
      s.setProperty('position', 'fixed', 'important');
      s.setProperty('bottom', '80px', 'important');
      s.setProperty('left', '50%', 'important');
      s.setProperty('transform', 'translateX(-50%)', 'important');
      s.setProperty('background-color', 'rgba(0,0,0,0.85)', 'important');
      s.setProperty('color', '#fff', 'important');
      s.setProperty('padding', '8px 20px', 'important');
      s.setProperty('border-radius', '6px', 'important');
      s.setProperty('font-size', '14px', 'important');
      s.setProperty('z-index', '2147483647', 'important');
      s.setProperty('pointer-events', 'none', 'important');
      s.setProperty('transition', 'opacity 0.3s', 'important');
      s.setProperty('opacity', '1', 'important');
      s.setProperty('white-space', 'nowrap', 'important');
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

    showHistoryPanel(historyList, input, title) {
      this.hideHistoryPanel();
      title = title || '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）';
      var panel = document.createElement('div');
      panel.className = 'bds-history-panel';
      var s = panel.style;
      s.setProperty('position', 'fixed', 'important');
      s.setProperty('bottom', '60px', 'important');
      s.setProperty('left', '50%', 'important');
      s.setProperty('transform', 'translateX(-50%)', 'important');
      s.setProperty('background-color', 'rgba(24,24,24,0.97)', 'important');
      s.setProperty('color', '#eee', 'important');
      s.setProperty('border-radius', '8px', 'important');
      s.setProperty('padding', '12px 16px', 'important');
      s.setProperty('z-index', '2147483646', 'important');
      s.setProperty('min-width', '340px', 'important');
      s.setProperty('max-width', '520px', 'important');
      s.setProperty('max-height', '400px', 'important');
      s.setProperty('overflow-y', 'auto', 'important');
      s.setProperty('box-shadow', '0 4px 24px rgba(0,0,0,0.6)', 'important');
      s.setProperty('font-size', '14px', 'important');
      s.setProperty('line-height', '1.6', 'important');
      s.setProperty('font-family', 'inherit', 'important');

      var header = document.createElement('div');
      header.textContent = title;
      header.style.setProperty('font-size', '12px', 'important');
      header.style.setProperty('color', '#aaa', 'important');
      header.style.setProperty('margin-bottom', '8px', 'important');
      header.style.setProperty('border-bottom', '1px solid rgba(255,255,255,0.15)', 'important');
      header.style.setProperty('padding-bottom', '6px', 'important');
      header.style.setProperty('display', 'flex', 'important');
      header.style.setProperty('justify-content', 'space-between', 'important');
      header.style.setProperty('align-items', 'center', 'important');

      var closeBtn = document.createElement('span');
      closeBtn.textContent = '✕';
      closeBtn.style.setProperty('cursor', 'pointer', 'important');
      closeBtn.style.setProperty('font-size', '16px', 'important');
      closeBtn.style.setProperty('color', '#aaa', 'important');
      closeBtn.style.setProperty('padding', '0 4px', 'important');
      closeBtn.addEventListener('click', function () {
        UI.hideHistoryPanel();
      });
      header.appendChild(closeBtn);
      panel.appendChild(header);

      if (historyList.length === 0) {
        var emptyEl = document.createElement('div');
        emptyEl.textContent = '暂无历史弹幕';
        emptyEl.style.setProperty('color', '#aaa', 'important');
        emptyEl.style.setProperty('text-align', 'center', 'important');
        emptyEl.style.setProperty('padding', '16px 0', 'important');
        panel.appendChild(emptyEl);
      } else {
        for (var i = 0; i < historyList.length; i++) {
          (function (text) {
            var item = document.createElement('div');
            item.style.setProperty('display', 'flex', 'important');
            item.style.setProperty('align-items', 'baseline', 'important');
            item.style.setProperty('padding', '6px 0', 'important');
            item.style.setProperty('cursor', 'pointer', 'important');
            item.style.setProperty('border-bottom', '1px solid rgba(255,255,255,0.06)', 'important');
            item.style.setProperty('color', '#e0e0e0', 'important');

            var num = document.createElement('span');
            num.textContent = (i + 1) + '. ';
            num.style.setProperty('color', '#888', 'important');
            num.style.setProperty('font-size', '12px', 'important');
            num.style.setProperty('flex-shrink', '0', 'important');
            item.appendChild(num);

            var span = document.createElement('span');
            span.textContent = text;
            span.style.setProperty('cursor', 'pointer', 'important');
            span.style.setProperty('word-break', 'break-all', 'important');
            span.style.setProperty('color', '#fff', 'important');
            span.style.setProperty('font-size', '14px', 'important');
            span.style.setProperty('line-height', '1.5', 'important');
            item.appendChild(span);

            item.addEventListener('mouseenter', function () {
              item.style.setProperty('background-color', 'rgba(255,255,255,0.1)', 'important');
            });
            item.addEventListener('mouseleave', function () {
              item.style.setProperty('background-color', 'transparent', 'important');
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

  // ── Event Binding ─────────────────────────────────────────────

  function bindInput(input) {
    if (!input || input.dataset.danmakuShellBound === '1') return;

    input.dataset.danmakuShellBound = '1';
    console.log(LOG_PREFIX, '绑定输入框事件 tag=' + (input.tagName || '?') +
      ' id=' + (input.id || '') +
      ' placeholder="' + (input.placeholder || '') + '"');

    var keyHandler = function (e) {
      // 首次按键静默验证事件是否触发
      if (!input.dataset._bdsKeySeen) {
        input.dataset._bdsKeySeen = '1';
        console.log(LOG_PREFIX, '首次截获按键 key=' + e.key + ' composing=' + e.isComposing +
          ' phase=' + (e.eventPhase === 1 ? 'capture' : e.eventPhase === 2 ? 'target' : 'bubble'));
      }

      // IME 组合输入期间不处理（中文输入法选字等场景）
      if (e.isComposing) return;

      var text = InputAdapter.getValue(input);

      // Ctrl+U: 清空输入
      if (e.ctrlKey && (e.key === 'u' || e.key === 'U')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        InputAdapter.clear(input);
        return;
      }

      // ArrowUp
      if (e.key === 'ArrowUp') {
        if (HistoryManager.length === 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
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
        e.stopImmediatePropagation();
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
        // 诊断：在控制台输出 Enter 时实际读到的内容前缀
        if (trimmed && (trimmed.charAt(0) === '/' || trimmed.charAt(0) === '!' || trimmed.charAt(0) === '！')) {
          console.log(LOG_PREFIX, 'Enter命令检查: trimmed="' + trimmed + '" len=' + trimmed.length + ' firstChar=' + trimmed.charCodeAt(0).toString(16));
        }

        // /clear
        if (trimmed === '/clear') {
          e.preventDefault();
          e.stopImmediatePropagation();
          HistoryManager.clear();
          InputAdapter.clear(input);
          UI.showToast('历史记录已清空');
          return;
        }

        // /his 或 /history
        if (trimmed === '/his' || trimmed === '/history') {
          e.preventDefault();
          e.stopImmediatePropagation();
          UI.hideHistoryPanel();
          var recent = HistoryManager.getRecent();
          UI.showHistoryPanel(recent, input, '历史弹幕（最近 ' + CONFIG.HISTORY_PANEL_LIMIT + ' 条）');
          if (recent.length === 0) {
            UI.showToast('暂无历史弹幕');
          }
          return;
        }

        // /debug
        if (trimmed === '/debug') {
          e.preventDefault();
          e.stopImmediatePropagation();
          var scored = dumpInputCandidates();
          InputAdapter.clear(input);
          var msg = '已找到 ' + scored.length + ' 个输入候选，详情请查看控制台 (F12)';
          UI.showToast(msg);
          return;
        }

        // !关键词搜索 —— 弹出面板列出所有匹配项（兼容半角 ! 和全角 ！）
        if (trimmed.length > 1 && (trimmed.charAt(0) === '!' || trimmed.charAt(0) === '！')) {
          e.preventDefault();
          e.stopImmediatePropagation();
          var keyword = trimmed.slice(1).trim();
          if (!keyword) return;
          var matches = HistoryManager.searchAll(keyword);
          UI.hideHistoryPanel();
          if (matches.length > 0) {
            UI.showHistoryPanel(matches, input, '搜索 "' + keyword + '"（' + matches.length + ' 条匹配）');
          } else {
            UI.showToast('未找到匹配历史：' + keyword);
          }
          return;
        }

        // 普通弹幕：保存历史
        HistoryManager.save(trimmed);
      }
    };

    // 使用 capturing 阶段，确保在 Bilibili 框架之前处理事件
    input.addEventListener('keydown', keyHandler, true);

    // 存储引用以便检测元素是否被销毁重建
    _boundInputRef = input;
  }

  // ── Observer + Polling ────────────────────────────────────────

  var _lastCheckTime = 0;
  var _pollTimer = null;
  var _pollAttempts = 0;
  var _inputBound = false;
  var _boundInputRef = null;

  /**
   * 检查已绑定的输入框是否仍在 DOM 中且可见
   * React/Vue SPA 可能会销毁重建 DOM 元素
   */
  function isStale() {
    if (!_inputBound || !_boundInputRef) return true;
    if (!document.contains(_boundInputRef)) {
      console.log(LOG_PREFIX, '已绑定输入框已从 DOM 移除，重新查找');
      return true;
    }
    var rect = _boundInputRef.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 5) {
      return true;
    }
    return false;
  }

  function tryBindInput() {
    if (_inputBound && !isStale()) return true;
    if (isStale()) {
      _inputBound = false;
      _boundInputRef = null;
    }
    var input = findDanmakuInput();
    if (input) {
      bindInput(input);
      _inputBound = true;
      stopPolling();
      return true;
    }
    return false;
  }

  function startObserver() {
    // 使用 throttle 而非 debounce：至少间隔 300ms，避免直播弹幕持续刷屏导致永不清醒
    var observer = new MutationObserver(function () {
      var now = Date.now();
      if (now - _lastCheckTime < CONFIG.OBSERVER_DEBOUNCE_MS) return;
      _lastCheckTime = now;
      tryBindInput();
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    console.log(LOG_PREFIX, '已启动 DOM 监听');
  }

  function startPolling() {
    if (_pollTimer) return;
    console.log(LOG_PREFIX, '输入框尚未出现，启动轮询探测（每 ' + (CONFIG.POLLING_INTERVAL_MS / 1000) + ' 秒）...');
    _pollTimer = setInterval(function () {
      _pollAttempts++;
      if (tryBindInput()) {
        console.log(LOG_PREFIX, '轮询第 ' + _pollAttempts + ' 次找到输入框');
        return;
      }
      if (_pollAttempts >= CONFIG.POLLING_MAX_ATTEMPTS) {
        console.warn(LOG_PREFIX, '轮询 ' + CONFIG.POLLING_MAX_ATTEMPTS + ' 次仍未找到输入框，停止探测。请将当前页面 DOM 反馈给开发者。');
        stopPolling();
      }
    }, CONFIG.POLLING_INTERVAL_MS);
  }

  function stopPolling() {
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
  }

  // ── Main ──────────────────────────────────────────────────────

  // 暴露到全局，方便在控制台手动调试
  window.__BDS__ = {
    findDanmakuInput: findDanmakuInput,
    dumpInputCandidates: dumpInputCandidates,
    HistoryManager: HistoryManager,
    get config() { return CONFIG; },
    get inputBound() { return _inputBound; },
    get boundInput() { return _boundInputRef; },
    isStale: isStale,
    recheck: tryBindInput,
  };

  function main() {
    try {
      console.log(LOG_PREFIX, 'main() 开始执行，readyState=' + document.readyState + ', body=' + !!document.body);
      HistoryManager.load();
      startObserver();

      // 先尝试一次，找不到则启动轮询
      if (!tryBindInput()) {
        startPolling();
      }

      console.log(LOG_PREFIX, 'v0.1.0 启动完成，历史 ' + HistoryManager.length + ' 条');
      UI.showToast('Danmaku Shell 已就绪');
    } catch (e) {
      console.error(LOG_PREFIX, '启动失败：', e);
      UI.showToast('Danmaku Shell 启动失败，请查看控制台 (F12)');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
