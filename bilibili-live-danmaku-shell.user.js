// ==UserScript==
// @name         Bilibili Live Danmaku Shell
// @namespace    https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance
// @version      1.2.0
// @description  Bilibili 直播间弹幕历史、跨房间搜索、全局收藏、快捷补全、发送反馈与全量备份
// @author       ArteM1s-wxk
// @license      MIT
// @homepageURL  https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance
// @supportURL   https://github.com/ArteM1s-wxk/BiliBili-Live-Enhance/issues
// @downloadURL  https://raw.githubusercontent.com/ArteM1s-wxk/BiliBili-Live-Enhance/main/bilibili-live-danmaku-shell.user.js
// @updateURL    https://raw.githubusercontent.com/ArteM1s-wxk/BiliBili-Live-Enhance/main/bilibili-live-danmaku-shell.user.js
// @match        https://live.bilibili.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_setValue
// ==/UserScript==

(function () {
  'use strict';

  // 最早期的日志，验证脚本是否被注入
  console.log('%c[BiliDanmakuShell] %c脚本已注入，等待页面就绪...',
    'color:#00a1d6;font-weight:bold', 'color:inherit');

  const LOG_PREFIX = '[BiliDanmakuShell]';
  const VERSION = '1.2.0';
  const CONFIG = {
    STORAGE_PREFIX: 'bili_live_danmaku_shell',
    // 本地存储的硬上限；面板显示多少由设置里的 historyLimit 决定，互不影响
    MAX_HISTORY: 1000,
    MAX_BACKUP_BYTES: 64 * 1024 * 1024,
    MAX_PINS: 50,
    MAX_TAGS_PER_PIN: 5,
    MAX_TAG_LENGTH: 12,
    MAX_TAGS: 30,
    HISTORY_PANEL_LIMIT: 10,
    TOAST_DURATION: 2000,
    OBSERVER_DEBOUNCE_MS: 300,
    // knownInput 注册表的最低分：低于它说明既没有弹幕语义、也不在聊天区
    KNOWN_INPUT_MIN_SCORE: 45,
    // 仅兼容模式使用输入框采样
    SEND_CONFIRM_DELAYS: [0, 350, 1200],
    // 输入补全：最少几个字符触发，最多显示几条候选
    SUGGEST_MIN_CHARS: 2,
    SUGGEST_LIMIT: 5,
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

  function storageKey(base, room = _loadedRoomId || getRoomId()) {
    return CONFIG.STORAGE_PREFIX + '_' + base + '_' + room;
  }

  // 存储键跟随已加载的数据，避免 SPA 切房时旧内存写入新房间。
  var _loadedRoomId = null;
  var _loadedPath = null;

  function ensureRoomContext() {
    _loadedPath = window.location.pathname;
    var current = getRoomId();
    if (current === _loadedRoomId) return;
    SendTracker.leaveRoom();
    if (UI._toastEl && UI._toastEl === reminderToast) {
      reminderToast.remove();
      UI._toastEl = null;
      clearTimeout(UI._toastTimer);
    }
    reminderToast = null;
    _loadedRoomId = current;
    HistoryManager.load();
    PinManager.load();
    GlobalPins.load();
    UI.hideAllPanels();
    InlineSuggest.hide();
    // 换房间后弹幕框很可能是新节点，缓存作废
    resolveKnownInput(true);
    checkBackupReminder();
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
  // 仅在跨房间查询和备份时枚举键，旧版房间无需重新访问。
  const APP_ID = 'bili-live-danmaku-shell';
  const GLOBAL_PINS_KEY = CONFIG.STORAGE_PREFIX + '_globalPins';

  function storedRooms(types = ['history', 'pins', 'mutedBlocks']) {
    if (typeof GM_listValues !== 'function') throw new Error('请更新脚本并授权 GM_listValues 后刷新页面');
    const rooms = new Set();
    for (const key of GM_listValues()) {
      if (!key.startsWith(CONFIG.STORAGE_PREFIX + '_')) continue;
      const match = /^(history|pins|mutedBlocks)_(\d+|_global)$/.exec(key.slice(CONFIG.STORAGE_PREFIX.length + 1));
      if (match && types.includes(match[1])) rooms.add(match[2]);
    }
    return [...rooms].sort();
  }

  function readList(key) {
    const value = GM_getValue(key, []);
    if (!Array.isArray(value)) throw new Error('本地数据格式异常：' + key);
    return value;
  }

  function readHistory(room) {
    return readList(storageKey('history', room)).map(normalizeHistoryEntry).filter(Boolean);
  }

  function readPins(key) {
    return readList(key).map(item => PinManager.normalizeEntry(item)).filter(Boolean);
  }

  function buildFullExport() {
    const rooms = storedRooms().map(roomId => ({
      roomId,
      history: readHistory(roomId),
      pins: readPins(storageKey('pins', roomId)),
      mutedBlocks: readList(storageKey('mutedBlocks', roomId)),
    })).filter(room => room.history.length || room.pins.length || room.mutedBlocks.length);
    return {
      app: APP_ID, version: VERSION, scope: 'all', format: 1, exportedAt: new Date().toISOString(),
      rooms, globalPins: readPins(GLOBAL_PINS_KEY), settings: { ...Settings._data },
    };
  }

  function buildExportPayload() {
    return {
      app: APP_ID,
      version: VERSION,
      exportedAt: new Date().toISOString(),
      roomId: getRoomId(),
      history: readHistory(getRoomId()),
      pins: readPins(storageKey('pins', getRoomId())),
    };
  }

  function startDownload(filename, data) {
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    if (blob.size > CONFIG.MAX_BACKUP_BYTES) throw new Error('文件超过 64 MB，请分房间导出');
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
      if (file.size > CONFIG.MAX_BACKUP_BYTES) {
        cleanup();
        onError('文件过大（超过 64 MB）');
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

  // 先校验整个文件并生成变更列表。全量备份使用原房间号，旧单房间文件仍导入当前房间。
  function planImport(data, currentRoom) {
    const full = data?.scope === 'all';
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('需要 JSON 对象');
    if (full) {
      if (data.app !== APP_ID || data.format !== 1 || !Array.isArray(data.rooms) ||
          !Array.isArray(data.globalPins) || !data.settings || typeof data.settings !== 'object' ||
          Array.isArray(data.settings)) throw new Error('全量备份格式或版本不受支持');
    } else if ('rooms' in data || 'scope' in data || 'globalPins' in data) {
      throw new Error('无法识别备份范围');
    }
    const rooms = full ? data.rooms : [{ ...data, roomId: currentRoom }];
    const changes = new Map();
    const seen = new Set();
    let addedHistory = 0, addedPins = 0, skipped = 0;

    function mergePins(key, list) {
      if (!Array.isArray(list)) throw new Error('收藏数据应为数组');
      const pins = readPins(key);
      const keys = new Set(pins.map(pinIdentity));
      const tags = new Set(pins.flatMap(pin => pin.tags));
      const before = pins.length;
      for (const item of list) {
        const pin = PinManager.normalizeEntry(item);
        if (!pin || (typeof item !== 'string' && typeof item?.text !== 'string') ||
            (item.tags !== undefined && (!Array.isArray(item.tags) ||
              item.tags.some(tag => typeof tag !== 'string') || item.tags.length !== pin.tags.length))) {
          throw new Error('收藏内容或标签无效');
        }
        const id = pinIdentity(pin);
        if (keys.has(id)) continue;
        if (pins.length >= CONFIG.MAX_PINS || new Set([...tags, ...pin.tags]).size > CONFIG.MAX_TAGS) {
          skipped++;
          continue;
        }
        pin.tags.forEach(tag => tags.add(tag));
        keys.add(id);
        pins.push(pin);
      }
      if (pins.length > before) changes.set(key, pins);
      addedPins += pins.length - before;
    }

    for (const room of rooms) {
      const id = room?.roomId;
      if (typeof id !== 'string' || !/^(?:\d+|_global)$/.test(id) || seen.has(id)) {
        throw new Error('房间号无效或重复');
      }
      seen.add(id);
      if (!Array.isArray(room.history) || room.history.length > 5000) throw new Error('历史数据无效或超过 5000 条');
      if (room.history.length) {
        const old = readHistory(id);
        const byText = new Map(old.map(entry => [entry.text, entry]));
        for (const item of room.history) {
          const entry = normalizeHistoryEntry(item);
          if (!entry) throw new Error('历史内容无效');
          const prev = byText.get(entry.text);
          if (!prev || entry.ts > prev.ts) byText.set(entry.text, entry);
        }
        const entries = [...byText.values()].sort((a, b) => a.ts - b.ts);
        skipped += Math.max(0, entries.length - CONFIG.MAX_HISTORY);
        const merged = entries.slice(-CONFIG.MAX_HISTORY);
        const existing = new Set(old.map(entry => entry.text));
        addedHistory += merged.filter(entry => !existing.has(entry.text)).length;
        changes.set(storageKey('history', id), merged);
      }
      mergePins(storageKey('pins', id), !full && room.pins === undefined ? [] : room.pins);
      if (full) {
        if (!Array.isArray(room.mutedBlocks) || room.mutedBlocks.some(t => typeof t !== 'string' || !t.trim())) {
          throw new Error('屏蔽提示例外格式错误');
        }
        if (room.mutedBlocks.length) {
          const key = storageKey('mutedBlocks', id);
          changes.set(key, [...new Set([...readList(key), ...room.mutedBlocks])]);
        }
      }
    }
    if (full) {
      mergePins(GLOBAL_PINS_KEY, data.globalPins);
      const settings = { ...Settings._data };
      for (const def of SETTINGS_SCHEMA) {
        const value = data.settings[def.key];
        if (value === undefined) continue;
        const valid = def.type === 'enum' ? findEnumOption(def, value) :
          def.type === 'number' ? Number.isInteger(value) && clampSetting(def, value) === value :
          typeof value === 'boolean';
        if (!valid) throw new Error('设置无效：' + def.label);
        settings[def.key] = value;
      }
      changes.set(SETTINGS_KEY, settings);
    }
    const summary = '历史 +' + addedHistory + ' 条，收藏 +' + addedPins + ' 条' +
      (skipped ? '，容量限制未保留 ' + skipped + ' 条' : '');
    return { changes, full, summary };
  }

  // 存储 API 不提供事务。中途写入失败时，按相反顺序恢复已写入的值。
  function commitChanges(changes) {
    const undo = [];
    try {
      for (const [key, value] of changes) {
        const before = GM_getValue(key, key === SETTINGS_KEY ? {} : []);
        GM_setValue(key, value);
        undo.push([key, before]);
      }
    } catch (err) {
      let partial = false;
      for (const [key, value] of undo.reverse()) {
        try { GM_setValue(key, value); } catch (_) { partial = true; }
      }
      throw new Error(partial ? '恢复未完成，请检查本地数据' : '写入失败，请检查存储空间');
    }
  }

  function exportBackup(allRooms, onDone) {
    ensureRoomContext();
    var msg;
    try {
      var payload = allRooms ? buildFullExport() : buildExportPayload();
      const scope = allRooms ? 'all' : payload.roomId;
      startDownload('bili-danmaku-' + scope + '-' + formatStamp(new Date()) + '.json', payload);
      try {
        const now = Date.now();
        GM_setValue(storageKey('lastExport', scope), now);
        if (allRooms) {
          for (const room of payload.rooms) GM_setValue(storageKey('lastExport', room.roomId), now);
        }
      } catch (err) {
        console.warn(LOG_PREFIX, '无法记录备份时间', err);
      }
      msg = allRooms ? '已发起全量备份：' + payload.rooms.length + ' 个房间、' + payload.globalPins.length + ' 条全局收藏及设置'
        : '已发起导出：' + payload.history.length + ' 条历史、' + payload.pins.length + ' 条收藏';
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

  function importBackup(onDone) {
    var room = _loadedRoomId;
    function fail(msg) {
      UI.showToast(msg);
      if (onDone) onDone({ ok: false, message: msg });
    }
    readJSONFile(function (text) {
      if (room !== getRoomId() || room !== _loadedRoomId) {
        fail('房间已切换，请重新导入');
        return;
      }
      var data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        fail('导入失败：文件不是有效 JSON');
        return;
      }
      try {
        const plan = planImport(data, room);
        if (plan.full && !window.confirm('全量导入将按原房间号合并 ' + data.rooms.length +
          ' 个房间的历史、收藏和屏蔽提示例外，合并全局收藏，并应用备份中的设置。\n' +
          plan.summary + '\n历史保留最新 1000 条，收藏优先保留本地内容。是否继续？')) return;
        if (room !== getRoomId() || room !== _loadedRoomId) return fail('房间已切换，请重新导入');
        commitChanges(plan.changes);
        HistoryManager.load();
        PinManager.load();
        if (plan.full) {
          GlobalPins.load();
          Settings.load();
          refreshTheme();
          UI.hideAllPanels();
        } else if (!onDone) UI.hideAllPanels();
        let msg = (plan.full ? '全量导入完成：' : '导入完成：') + plan.summary;
        if (!plan.full && data.roomId && String(data.roomId) !== room) msg += '（来自房间 ' + data.roomId + '）';
        UI.showToast(msg, 4500);
        if (onDone) onDone({ ok: true, message: msg });
      } catch (err) {
        fail('导入失败：' + err.message);
      }
    }, function (msg) {
      fail('导入失败：' + msg);
    });
  }

  // ── Settings ──────────────────────────────────────────────────
  //
  // 设置是全局的（不按房间区分）：sendMode 控制历史记录时机，
  // historyLimit 只控制 /his 面板与搜索能看到最近多少条，不会删除已保存数据。

  var SETTINGS_KEY = CONFIG.STORAGE_PREFIX + '_settings';

  const SETTINGS_SCHEMA = [
    {
      key: 'theme', type: 'enum', default: 'auto',
      label: '界面主题',
      desc: '面板、补全和提示一起切换',
      options: [
        { value: 'auto', label: '跟随系统' },
        { value: 'light', label: '浅色' },
        { value: 'dark', label: '深色' },
      ],
    },
    {
      key: 'sendMode', type: 'enum', default: 'server',
      label: '发送确认方式',
      desc: '推荐服务器响应。清空检测可能误记失败弹幕，立即记录不检查结果。',
      options: [
        { value: 'server', label: '服务器响应' },
        { value: 'clear', label: '清空检测' },
        { value: 'instant', label: '立即记录' },
      ],
    },
    {
      key: 'showFailure', type: 'boolean', default: true,
      label: '失败或未确认时提示',
      desc: '服务器响应模式下显示原因，可手动恢复原文',
    },
    {
      key: 'saveFailed', type: 'boolean', default: false,
      label: '失败弹幕记入历史',
      desc: '仅记录接口明确报错或疑似屏蔽的弹幕，未确认的仍不记录',
    },
    {
      key: 'showSuccess', type: 'boolean', default: false,
      label: '接口返回正常时提示',
      desc: '仅表示服务器响应正常，无法确认其他观众是否可见',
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
    {
      key: 'inlineSuggest',
      type: 'enum',
      default: 'history',
      options: [
        { value: 'history', label: '历史' },
        { value: 'pins', label: '收藏' },
        { value: 'both', label: '历史+收藏' },
        { value: 'off', label: '关闭' },
      ],
      label: '输入时快捷补全',
      desc: '输入 2 个字后显示匹配候选；Tab 或点击填入，Esc 关闭；方向键优先级见下一项',
    },
    {
      key: 'arrowPriority',
      type: 'enum',
      default: 'history',
      options: [
        { value: 'history', label: '历史优先' },
        { value: 'suggest', label: '候选优先' },
      ],
      label: '候选浮层方向键优先级',
      desc: '历史优先：↑↓ 翻历史，Alt+↑↓ 选候选；候选优先：↑↓ 选候选，Alt+↑↓ 翻历史',
    },
    {
      key: 'backupDays',
      type: 'number',
      default: 0,
      min: 0,
      max: 365,
      step: 1,
      label: '备份提醒间隔（天）',
      desc: '0 关闭，1–365 天。进入直播间时提醒，每天最多一次。',
    },
    {
      key: 'backupScope', type: 'enum', default: 'room',
      label: '备份提醒范围',
      desc: '分房间按 /export 计时，全量按 /export all 计时（包含全局收藏和设置）',
      options: [{ value: 'room', label: '分房间' }, { value: 'all', label: '全量' }],
    },
  ];

  function findEnumOption(def, value) {
    var opts = def.options || [];
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].value === value) return opts[i];
    }
    return null;
  }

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
    _data: Object.fromEntries(SETTINGS_SCHEMA.map(def => [def.key, def.default])),

    load() {
      try {
        var raw = GM_getValue(SETTINGS_KEY, null);
        if (raw && typeof raw === 'object') {
          if (!raw.sendMode && raw.confirmSend === false) this._data.sendMode = 'instant';
          for (var i = 0; i < SETTINGS_SCHEMA.length; i++) {
            var def = SETTINGS_SCHEMA[i];
            if (!Object.prototype.hasOwnProperty.call(raw, def.key)) continue;
            if (def.type === 'number') {
              this._data[def.key] = clampSetting(def, raw[def.key]);
            } else if (def.type === 'enum') {
              var opt = findEnumOption(def, raw[def.key]);
              this._data[def.key] = opt ? opt.value : def.default;
            } else {
              this._data[def.key] = !!raw[def.key];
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
      var def = getSettingDef(key);
      if (def && def.type === 'number') {
        this._data[key] = clampSetting(def, value);
      } else if (def && def.type === 'enum') {
        var opt = findEnumOption(def, value);
        this._data[key] = opt ? opt.value : def.default;
      } else {
        this._data[key] = !!value;
      }
      try {
        if (key === 'theme') refreshTheme();
        GM_setValue(SETTINGS_KEY, this._data);
        if ((key === 'backupDays' || key === 'backupScope') && this._data.backupDays) backupBaseline();
      } catch (e) {
        console.warn(LOG_PREFIX, '保存设置失败：', e);
      }
    },

    nextEnum(key) {
      var def = getSettingDef(key);
      if (!def || def.type !== 'enum') return this._data[key];
      var opts = def.options || [];
      var at = -1;
      for (var i = 0; i < opts.length; i++) {
        if (opts[i].value === this._data[key]) { at = i; break; }
      }
      var next = opts[(at + 1) % opts.length];
      this.set(key, next.value);
      return next.value;
    },

    toggle(key) {
      var def = getSettingDef(key);
      if (def && def.type === 'enum') return this.nextEnum(key);
      this.set(key, !this._data[key]);
      return this._data[key];
    },
  };

  // 老版本没有导出时间。首次启用或首次进入房间时建立起点，调整天数不重置。
  function backupBaseline() {
    const scope = Settings.get('backupScope') === 'all' ? 'all' : _loadedRoomId;
    var last = GM_getValue(storageKey('lastExport', scope), 0);
    if (last > 0) return last;
    var key = storageKey('backupSince', scope);
    var since = GM_getValue(key, 0);
    if (since > 0) return since;
    var now = Date.now();
    GM_setValue(key, now);
    return now;
  }

  var reminderDeferred = false;
  var reminderToast = null;
  function checkBackupReminder() {
    var days = Settings.get('backupDays');
    reminderDeferred = document.hidden;
    if (!days || _loadedRoomId === '_global' || reminderDeferred) return;
    try {
      var since = backupBaseline();
      const full = Settings.get('backupScope') === 'all';
      if (!full && !HistoryManager.length && !PinManager._pins.length) return;
      var now = new Date();
      if (now.getTime() - since < days * 86400000) return;
      var key = CONFIG.STORAGE_PREFIX + '_remindedDay';
      var today = now.toDateString();
      if (GM_getValue(key, '') === today) return;
      if (full && !GlobalPins._pins.length && !storedRooms().some(id =>
        ['history', 'pins', 'mutedBlocks'].some(type => readList(storageKey(type, id)).length))) return;
      UI.showToast(full ? '已满 ' + days + ' 天未全量备份，输入 /export all 导出全部数据'
        : '本房间已满 ' + days + ' 天未备份，输入 /export 导出历史和收藏', 7000);
      reminderToast = UI._toastEl;
      GM_setValue(key, today);
    } catch (err) {
      console.warn(LOG_PREFIX, '检查备份提醒失败', err);
    }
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
      // 标记程序化写入：InputAdapter 自己派发的 input 事件不应被输入补全当成用户输入
      this._setting = (this._setting || 0) + 1;
      try {
        this._dispatchInput(input, val);
      } finally {
        this._setting--;
      }
    },

    isSetting() {
      return (this._setting || 0) > 0;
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

    save(text, room = _loadedRoomId, ts = Date.now()) {
      const t = text.trim();
      if (!t) return;
      // 切房后迟到的响应只合并到原房间，不替换当前房间的内存数据。
      const current = room === _loadedRoomId;
      let history;
      try {
        // 全量导入可能刚从另一个标签页写入了本房间。
        history = readHistory(room);
        if (history.some(item => item.text === t && item.ts > ts)) return;
        history = history.filter(item => item.text !== t);
        const later = history.findIndex(item => item.ts > ts);
        history.splice(later < 0 ? history.length : later, 0, { text: t, ts });
        history = history.slice(-CONFIG.MAX_HISTORY);
        if (!current) {
          GM_setValue(storageKey('history', room), history);
          return;
        }
      } catch (err) {
        console.warn(LOG_PREFIX, '合并历史失败', err);
        return;
      }
      this._history = history;
      this.persist();
      this._index = history.length;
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
      // 清空前发出的请求仍可提示结果，但不能重新填回已清除的历史。
      for (const p of SendTracker.pending) {
        if (p.room === _loadedRoomId) p.skipHistory = true;
      }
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

  };

  // ── SendTracker ───────────────────────────────────────────────
  // 只关联用户已在输入框提交的弹幕。服务器响应正常不代表其他观众可见。
  function unconfirmed(reason) {
    return { state: 'unknown', reason };
  }

  function classifySend(data) {
    if (!data || !/^-?\d+$/.test(String(data.code)) ||
        !['string', 'number'].includes(typeof data.code)) return unconfirmed('响应缺少有效状态码');
    const fields = [data.message, data.msg].filter(v => v != null);
    const messages = fields.filter(v => typeof v === 'string').map(v => v.trim());
    const detail = messages.find(Boolean);
    if (Number(data.code) !== 0) {
      return { state: 'failed', reason: (detail || '服务器拒绝发送').slice(0, 120) + '（' + data.code + '）' };
    }
    const flag = messages.find(v => /^[fk]$/i.test(v));
    if (flag) return { state: 'failed', blocked: true, reason: flag.toLowerCase() === 'f' ? '疑似全站屏蔽' : '疑似直播间屏蔽' };
    if (!messages.length || messages.length !== fields.length) return unconfirmed('响应格式异常');
    if (detail) return unconfirmed('服务器提示：' + detail.slice(0, 120));
    return { state: 'ok' };
  }

  // 按提交时的房间和去除首尾空白后的原文匹配，仅影响本地提示和历史。
  function mutedBlocks(room) {
    const values = GM_getValue(storageKey('mutedBlocks', room), []);
    return new Set(Array.isArray(values) ? values : []);
  }

  const SendTracker = {
    pending: new Set(),
    notices: null,
    dismissals: new Map(),

    arm(text, input) {
      const mode = Settings.get('sendMode');
      text = text.trim();
      if (!text || !input) return;
      if (mode === 'instant') return HistoryManager.save(text);
      const p = { text, room: _loadedRoomId, ts: Date.now(), mode, timers: [], bound: false };
      this.pending.add(p);
      if (mode === 'clear') {
        // 同一个输入框的清空只确认最后一次提交。
        for (const older of this.pending) {
          if (older !== p && older.mode === 'clear') this.drop(older);
        }
        for (const delay of CONFIG.SEND_CONFIRM_DELAYS) {
          p.timers.push(setTimeout(() => {
            if (p.room !== getRoomId() || !isConnected(input)) return this.drop(p);
            if (!InputAdapter.getValue(input).trim()) {
              this.drop(p);
              if (!p.skipHistory) HistoryManager.save(text);
            } else if (delay === CONFIG.SEND_CONFIRM_DELAYS.at(-1)) this.drop(p);
          }, delay));
        }
        return;
      }
      p.timers.push(setTimeout(() => {
        this.finish(p, unconfirmed(p.bound ? '等待响应超时' : '未检测到对应的发送请求'));
      }, 8000));
    },

    drop(p) {
      p.timers.forEach(id => clearTimeout(id));
      this.pending.delete(p);
    },

    leaveRoom() {
      for (const p of this.pending) if (!p.bound) this.drop(p);
      for (const close of this.dismissals.values()) close();
    },

    bind(body, opaqueRequest = false) {
      const room = getRoomId();
      const waiting = [...this.pending].filter(p => !p.bound && p.mode === 'server' && p.room === room);
      if (!waiting.length) return;
      // 仅读取 msg 做匹配，不保留请求体。无法读取时只接受唯一候选。
      let msg;
      if (body && typeof body.get === 'function') msg = body.get('msg');
      else if (typeof body === 'string') {
        msg = body.trimStart().startsWith('{') ? JSON.parse(body).msg : new URLSearchParams(body).get('msg');
      }
      const p = typeof msg === 'string' ? waiting.find(item => item.text === msg.trim())
        : (opaqueRequest && waiting.length === 1 ? waiting[0] : null);
      if (p) p.bound = true;
      return p;
    },

    finish(p, result) {
      if (!this.pending.has(p)) return;
      this.drop(p);
      let muted = false;
      if (result.blocked) {
        try { muted = mutedBlocks(p.room).has(p.text); }
        catch (err) { console.warn(LOG_PREFIX, '读取屏蔽提示设置失败', err); }
      }
      if (!p.skipHistory && (muted || result.state === 'ok' || (result.state === 'failed' && Settings.get('saveFailed')))) {
        HistoryManager.save(p.text, p.room, p.ts);
      }
      if (muted || p.room !== getRoomId() || p.room !== _loadedRoomId) return;
      if (result.state === 'ok') {
        if (Settings.get('showSuccess')) UI.showToast('弹幕发送接口返回正常');
      } else if (Settings.get('showFailure')) this.showNotice(p, result);
    },

    showNotice(p, result) {
      function add(parent, tag, text, styles) {
        const el = document.createElement(tag);
        el.textContent = text;
        for (const [key, value] of Object.entries(styles)) el.style.setProperty(key, value, 'important');
        parent.appendChild(el);
        return el;
      }
      if (!this.notices) {
        this.notices = add(document.body, 'div', '', {
          position: 'fixed', bottom: '120px', right: '20px', 'z-index': '2147483647',
          width: 'min(320px, 90vw)', 'max-height': '45vh', 'overflow-y': 'auto',
        });
        applyTheme(this.notices);
        this.notices.setAttribute('aria-live', 'polite');
      }
      const list = this.notices;
      const card = add(list, 'div', '', {
        background: colors.panelBg, color: colors.textPrimary, border: '1px solid ' + colors.border, padding: '14px', 'border-radius': '12px',
        'margin-top': '8px', 'font-size': '14px', 'line-height': '1.6', 'overflow-wrap': 'anywhere',
      });
      card.setAttribute('data-bds-send', result.state);
      const failed = result.state === 'failed';
      add(card, 'strong', (failed ? '发送失败 · ' : '发送未确认 · ') + result.reason,
        { color: failed ? colors.danger : colors.warning });
      add(card, 'div', p.text, { margin: '6px 0', 'white-space': 'pre-wrap' });
      const button = { cursor: 'pointer', padding: '5px 10px', border: '0', 'border-radius': '6px',
        background: colors.surface, color: colors.textPrimary, 'margin-right': '5px', 'font-size': '13px' };
      const fadeMs = 1200;
      let timer;
      const close = () => {
        clearTimeout(timer);
        this.dismissals.delete(card);
        card.remove();
        if (!list.children.length && this.notices === list) {
          list.remove();
          this.notices = null;
        }
      };
      this.dismissals.set(card, close);
      // 即使页面吞掉 mouseleave / focusout，也不能让卡片永久停在暂停状态。
      const interacting = () => card.matches(':hover') || !!card.querySelector(':focus-visible');
      const fade = () => {
        if (interacting()) {
          timer = setTimeout(fade, 250);
          return;
        }
        card.style.setProperty('transition', 'opacity ' + fadeMs + 'ms ease-out', 'important');
        card.style.setProperty('opacity', '0', 'important');
        timer = setTimeout(() => interacting() ? restart() : close(), fadeMs);
      };
      const restart = () => {
        clearTimeout(timer);
        if (!this.dismissals.has(card)) return;
        card.style.setProperty('transition', 'none', 'important');
        card.style.setProperty('opacity', '1', 'important');
        timer = setTimeout(fade, 3000);
      };
      for (const type of ['mouseenter', 'mouseleave', 'focusin', 'focusout']) {
        card.addEventListener(type, restart);
      }
      add(card, 'button', '恢复到输入框', button).onclick = () => {
        if (p.room !== getRoomId() || p.room !== _loadedRoomId) return close();
        const input = resolveKnownInput(false);
        if (!input) return UI.showToast('暂未找到弹幕输入框');
        if (InputAdapter.getValue(input)) return UI.showToast('请先处理输入框中的草稿');
        // 恢复时保护以命令符开头的原文，避免再次回车执行命令。
        InputAdapter.setValue(input, p.text.startsWith('/') ? '/' + p.text : p.text);
        InputAdapter.moveCursorToEnd(input);
        close();
      };
      if (result.blocked) {
        const mute = add(card, 'button', '不再提示', button);
        mute.title = '本房间相同弹幕不再提示疑似屏蔽，仍记入历史。可在 /settings 恢复提示。';
        mute.onclick = () => {
          if (p.room !== getRoomId() || p.room !== _loadedRoomId) return close();
          try {
            const texts = mutedBlocks(p.room);
            texts.add(p.text);
            GM_setValue(storageKey('mutedBlocks', p.room), [...texts]);
          } catch (err) {
            return UI.showToast('保存失败，请重试');
          }
          HistoryManager.save(p.text, p.room, p.ts);
          close();
          UI.showToast('本房间不再提示这条弹幕的屏蔽结果，可在 /settings 恢复');
        };
      }
      add(card, 'button', '关闭', button).onclick = close;
      if (list.children.length > 5) this.dismissals.get(list.firstElementChild)();
      list.scrollTop = list.scrollHeight;
      restart();
    },
  };

  // 原请求始终由站点发起，原样返回 Promise / XHR，不消费站点的响应流。
  function installSendObserver() {
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    function matches(method, raw) {
      if (String(method).toUpperCase() !== 'POST') return false;
      const url = new URL(raw, page.location.href);
      return url.origin === 'https://api.live.bilibili.com' && url.pathname === '/msg/send';
    }
    function complete(p, status, data) {
      const result = status >= 200 && status < 300 ? classifySend(data)
        : unconfirmed(status ? 'HTTP ' + status : '网络异常或请求取消');
      SendTracker.finish(p, result);
    }
    try {
      const fetch = page.fetch;
      if (fetch) page.fetch = function (resource, init) {
        let p;
        try {
          if (SendTracker.pending.size && matches(init?.method || resource?.method, resource?.url || resource)) {
            p = SendTracker.bind(init?.body, !!resource?.url && init?.body === undefined);
          }
        } catch (_) { /* 识别失败不影响原请求 */ }
        let response;
        try { response = fetch.apply(this, arguments); }
        catch (err) {
          if (p) complete(p, 0);
          throw err;
        }
        if (p && typeof response?.then === 'function') {
          response.then(async res => {
            let data;
            try { data = await res.clone().json(); } catch (_) { /* 无法确认 */ }
            complete(p, res.status, data);
          }, () => complete(p, 0)).catch(() => console.warn(LOG_PREFIX, '处理发送响应失败'));
        }
        return response;
      };
    } catch (_) { console.warn(LOG_PREFIX, '无法观察 fetch'); }

    try {
      const proto = page.XMLHttpRequest.prototype;
      const open = proto.open, send = proto.send;
      const targets = new WeakSet();
      proto.open = function (method, url) {
        const result = open.apply(this, arguments);
        targets.delete(this);
        try { if (matches(method, url)) targets.add(this); } catch (_) { /* 忽略 */ }
        return result;
      };
      proto.send = function (body) {
        let p;
        try {
          p = targets.has(this) && SendTracker.bind(body);
          if (p) this.addEventListener('loadend', () => {
            let data;
            try { data = this.responseType === 'json' ? this.response : JSON.parse(this.responseText); }
            catch (_) { /* 无法确认 */ }
            complete(p, this.status, data);
          }, { once: true });
        } catch (_) { /* 识别失败不影响原请求 */ }
        try { return send.apply(this, arguments); }
        catch (err) {
          if (p) complete(p, 0);
          throw err;
        }
      };
    } catch (_) { console.warn(LOG_PREFIX, '无法观察 XMLHttpRequest'); }
  }

  // ── PinManager ────────────────────────────────────────────────
  //
  // 收藏 = { text, tags[] }。标签是自由文本，只用于筛选，不是必填项；
  // 同一条弹幕可以存在多个副本（例如挂不同标签），因此不再按文本去重。

  const PinManager = {
    _pins: [],
    key() { return storageKey('pins'); },

    normalizeEntry(item) {
      var text = '';
      var tags = [];
      if (typeof item === 'string') {
        text = item.trim();
      } else if (item && typeof item === 'object') {
        text = String(item.text || '').trim();
        var rawTags = Array.isArray(item.tags) ? item.tags : (typeof item.tag === 'string' ? [item.tag] : []);
        tags = this.cleanTags(rawTags);
      }
      return text ? { text: text, tags: tags } : null;
    },

    cleanTags(list) {
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var t = String(list[i] || '').trim();
        if (!t || t.length > CONFIG.MAX_TAG_LENGTH || /\s/.test(t)) continue;
        if (out.indexOf(t) >= 0) continue;
        out.push(t);
        if (out.length >= CONFIG.MAX_TAGS_PER_PIN) break;
      }
      return out;
    },

    // 解析用户输入：逗号（半角/全角）分隔，忽略空项与超长/带空白的标签
    parseTagInput(input) {
      var parts = String(input || '').split(/[,，]/);
      var tags = [];
      var invalid = [];
      for (var i = 0; i < parts.length; i++) {
        var t = parts[i].trim();
        if (!t) continue;
        if (t.length > CONFIG.MAX_TAG_LENGTH || /\s/.test(t)) {
          invalid.push(t);
          continue;
        }
        if (tags.indexOf(t) < 0) tags.push(t);
      }
      return { tags: tags, invalid: invalid };
    },

    load() {
      try {
        this._pins = readPins(this.key());
        this._snapshot = JSON.stringify(this._pins);
      } catch (err) {
        console.warn(LOG_PREFIX, '加载收藏列表失败', err);
        this._pins = [];
        this._snapshot = null;
      }
    },

    persist() {
      // 其他房间的标签页也可能在修改共享列表。发现变化时保留编辑前的索引，不覆盖新版本。
      try {
        if (JSON.stringify(readPins(this.key())) !== this._snapshot) {
          throw new Error('收藏已变更，请重新打开面板');
        }
        GM_setValue(this.key(), this._pins);
        this._snapshot = JSON.stringify(this._pins);
        return true;
      } catch (err) {
        this._pins = JSON.parse(this._snapshot || '[]');
        this.lastError = err.message || '保存收藏失败';
        UI.showToast(this.lastError);
        return false;
      }
    },

    // 收藏时一律进入“未标记”；完全相同文本且未标记的条目已存在时不再重复添加
    add(text) {
      var t = String(text || '').trim();
      if (!t) return { ok: false, reason: '内容为空' };
      for (var i = 0; i < this._pins.length; i++) {
        if (this._pins[i].text === t && this._pins[i].tags.length === 0) {
          return { ok: false, reason: '已在收藏中（未标记）' };
        }
      }
      if (this._pins.length >= CONFIG.MAX_PINS) return { ok: false, reason: '收藏列表已满，请先整理收藏' };
      this._pins.push({ text: t, tags: [] });
      if (!this.persist()) return { ok: false, reason: this.lastError };
      return { ok: true };
    },

    remove(index) {
      if (index < 0 || index >= this._pins.length) return false;
      this._pins.splice(index, 1);
      return this.persist();
    },

    swap(i, j) {
      if (i < 0 || j < 0 || i >= this._pins.length || j >= this._pins.length || i === j) return false;
      var tmp = this._pins[i];
      this._pins[i] = this._pins[j];
      this._pins[j] = tmp;
      return this.persist();
    },

    moveUp(index) { return this.swap(index, index - 1); },

    moveDown(index) { return this.swap(index, index + 1); },

    isPinned(text) {
      var t = String(text || '').trim();
      for (var i = 0; i < this._pins.length; i++) {
        if (this._pins[i].text === t) return true;
      }
      return false;
    },

    // 同文本可能有多个副本：取消收藏时全部删除，避免“取消后还剩一条”
    togglePin(text) {
      var t = String(text || '').trim();
      if (!t) return { pinned: false, removed: 0 };
      var removed = 0;
      for (var i = this._pins.length - 1; i >= 0; i--) {
        if (this._pins[i].text === t) {
          this._pins.splice(i, 1);
          removed++;
        }
      }
      if (removed > 0) {
        if (!this.persist()) return { pinned: true, removed: 0, reason: this.lastError };
        return { pinned: false, removed: removed };
      }
      var res = this.add(t);
      return { pinned: res.ok, removed: 0, reason: res.reason };
    },

    getAll() {
      return this._pins.map(function (p) { return { text: p.text, tags: p.tags.slice() }; });
    },

    _distinctTags() {
      var order = [];
      for (var i = 0; i < this._pins.length; i++) {
        for (var j = 0; j < this._pins[i].tags.length; j++) {
          if (order.indexOf(this._pins[i].tags[j]) < 0) order.push(this._pins[i].tags[j]);
        }
      }
      return order;
    },

    tagStats() {
      var order = [];
      var counts = Object.create(null);
      for (var i = 0; i < this._pins.length; i++) {
        for (var j = 0; j < this._pins[i].tags.length; j++) {
          var t = this._pins[i].tags[j];
          if (!(t in counts)) { counts[t] = 0; order.push(t); }
          counts[t]++;
        }
      }
      return order.map(function (t) { return { tag: t, count: counts[t] }; });
    },

    untaggedCount() {
      var n = 0;
      for (var i = 0; i < this._pins.length; i++) {
        if (this._pins[i].tags.length === 0) n++;
      }
      return n;
    },

    setTags(index, tags) {
      if (index < 0 || index >= this._pins.length) return { ok: false, reason: '收藏不存在' };
      var cleaned = this.cleanTags(tags || []);
      const tagsAfter = this._pins.flatMap((pin, i) => i === index ? cleaned : pin.tags);
      if (new Set(tagsAfter).size > CONFIG.MAX_TAGS) {
        return { ok: false, reason: '标签总数已达上限（' + CONFIG.MAX_TAGS + ' 个）' };
      }
      this._pins[index].tags = cleaned;
      if (!this.persist()) return { ok: false, reason: this.lastError };
      return { ok: true };
    },

    addTags(index, tags) {
      if (index < 0 || index >= this._pins.length) return { ok: false, reason: '收藏不存在' };
      var current = this._pins[index].tags;
      var merged = current.slice();
      for (var i = 0; i < tags.length; i++) {
        if (merged.indexOf(tags[i]) < 0) merged.push(tags[i]);
      }
      if (merged.length > CONFIG.MAX_TAGS_PER_PIN) {
        return { ok: false, reason: '每条收藏最多 ' + CONFIG.MAX_TAGS_PER_PIN + ' 个标签' };
      }
      return this.setTags(index, merged);
    },

    removeTag(index, tag) {
      if (index < 0 || index >= this._pins.length) return false;
      var tags = this._pins[index].tags;
      var at = tags.indexOf(tag);
      if (at < 0) return false;
      tags.splice(at, 1);
      return this.persist();
    },

    updateText(index, text) {
      if (index < 0 || index >= this._pins.length) return { ok: false, reason: '收藏不存在' };
      var next = String(text == null ? '' : text).trim();
      if (!next) return { ok: false, reason: '收藏内容不能为空' };
      var entry = this._pins[index];
      if (next === entry.text) return { ok: true, changed: false };
      var tagKey = entry.tags.slice().sort().join('\u0000');
      for (var i = 0; i < this._pins.length; i++) {
        if (i === index) continue;
        var other = this._pins[i];
        if (other.text === next && other.tags.slice().sort().join('\u0000') === tagKey) {
          return { ok: false, reason: '已存在相同文本和标签的收藏' };
        }
      }
      entry.text = next;
      if (!this.persist()) return { ok: false, reason: this.lastError };
      return { ok: true, changed: true };
    },

    renameTag(oldTag, newTag) {
      var next = String(newTag || '').trim();
      if (!next) return { ok: false, reason: '标签名不能为空' };
      if (next.length > CONFIG.MAX_TAG_LENGTH || /\s/.test(next)) {
        return { ok: false, reason: '标签需为 1–' + CONFIG.MAX_TAG_LENGTH + ' 个字符且不含空格' };
      }
      if (next === oldTag) return { ok: true, changed: 0 };
      var distinct = this._distinctTags();
      if (distinct.indexOf(next) < 0 && distinct.length >= CONFIG.MAX_TAGS) {
        return { ok: false, reason: '标签总数已达上限（' + CONFIG.MAX_TAGS + ' 个）' };
      }
      var changed = 0;
      for (var i = 0; i < this._pins.length; i++) {
        var tags = this._pins[i].tags;
        var at = tags.indexOf(oldTag);
        if (at < 0) continue;
        if (tags.indexOf(next) >= 0) {
          tags.splice(at, 1);
        } else {
          tags[at] = next;
        }
        changed++;
      }
      if (changed && !this.persist()) return { ok: false, reason: this.lastError };
      return { ok: true, changed: changed };
    },

    toExport() {
      return this._pins.map(function (p) { return { text: p.text, tags: p.tags.slice() }; });
    },

  };

  // 全局收藏独立于没有房间号的旧版 _global 存储，沿用相同的标签、编辑和排序规则。
  const GlobalPins = { ...PinManager, _pins: [], key: () => GLOBAL_PINS_KEY };

  function pinIdentity(pin) {
    return JSON.stringify([pin.text, [...pin.tags].sort()]);
  }

  function movePin(source, target, index) {
    if (_loadedRoomId !== getRoomId()) throw new Error('房间已切换，请重新打开收藏');
    const from = readPins(source.key());
    const to = readPins(target.key());
    if (!from[index] || JSON.stringify(from) !== JSON.stringify(source._pins)) {
      source.load();
      throw new Error('收藏已变更，请重新选择');
    }
    const pin = from[index];
    if (to.some(p => pinIdentity(p) === pinIdentity(pin))) throw new Error('目标列表已有相同内容和标签');
    if (to.length >= CONFIG.MAX_PINS) throw new Error('目标收藏列表已满');
    to.push(pin);
    if (new Set(to.flatMap(p => p.tags)).size > CONFIG.MAX_TAGS) throw new Error('目标列表标签数量超限');
    from.splice(index, 1);
    commitChanges([[target.key(), to], [source.key(), from]]);
    source.load();
    target.load();
  }

  // ── UI ────────────────────────────────────────────────────────

  // 样式变量只挂在脚本自身的根元素上，主题变化时保留面板内容和焦点。
  const palettes = {
    dark: {
      panelBg: '#181e28', textPrimary: '#f2f6fc', textSecondary: '#c1cbd9', textMuted: '#99a9bd',
      accent: '#67d5ff', onAccent: '#072638', starGold: '#ffd166', danger: '#ff999e', warning: '#ffce83',
      surface: '#252e3d', hover: '#303e50', field: '#111721', line: '#303947', border: '#43516a',
      selected: '#183e54', shadow: '0 14px 44px rgba(0,0,0,.38), 0 2px 8px rgba(0,0,0,.16)',
    },
    light: {
      panelBg: '#ffffff', textPrimary: '#18263a', textSecondary: '#40526a', textMuted: '#586b82',
      accent: '#006b92', onAccent: '#ffffff', starGold: '#a66400', danger: '#b32338', warning: '#914900',
      surface: '#edf2f8', hover: '#e1eaf4', field: '#f6f9fc', line: '#e3eaf1', border: '#c8d5e3',
      selected: '#d8f1fc', shadow: '0 14px 44px rgba(18,45,72,.19), 0 2px 8px rgba(18,45,72,.09)',
    },
  };
  const colors = Object.fromEntries(Object.keys(palettes.dark).map(k => [k, 'var(--bds-' + k + ')']));
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)');

  function styleElement(el, styles) {
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, 'important');
    return el;
  }

  function applyTheme(el) {
    const pref = Settings.get('theme');
    const name = pref === 'auto' ? (systemDark?.matches === false ? 'light' : 'dark') : pref;
    el.dataset.bdsTheme = name;
    el.style.setProperty('color-scheme', name, 'important');
    for (const [key, value] of Object.entries(palettes[name])) {
      el.style.setProperty('--bds-' + key, value, 'important');
    }
  }

  function refreshTheme() {
    for (const root of document.querySelectorAll('[data-bds-theme]')) applyTheme(root);
  }

  // 位置按面板种类保存在本机，避免在导入备份后套用另一块屏幕的坐标。
  function attachPanelPosition(panel) {
    const header = panel.querySelector('[data-bds-handle]');
    const key = CONFIG.STORAGE_PREFIX + '_position_' + panel.dataset.bdsPanel;
    let position = null;
    let drag = null;
    try {
      const value = GM_getValue(key, null);
      if (Number.isFinite(value?.x) && Number.isFinite(value?.y)) position = value;
    } catch (err) { console.warn(LOG_PREFIX, '读取面板位置失败', err); }

    function clamp(x, y) {
      const maxX = document.documentElement.clientWidth - panel.offsetWidth - 10;
      const maxY = window.innerHeight - panel.offsetHeight - 10;
      return { x: Math.max(10, Math.min(x, maxX)), y: Math.max(10, Math.min(y, maxY)) };
    }
    function place(x = position?.x, y = position?.y) {
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const point = clamp(x, y);
        styleElement(panel, { left: point.x + 'px', top: point.y + 'px', bottom: 'auto', transform: 'none' });
        return point;
      } else {
        styleElement(panel, { left: '50%', top: 'auto', bottom: 'min(60px, 6vh)', transform: 'translateX(-50%)' });
      }
    }
    function save() {
      try { GM_setValue(key, position); }
      catch (err) { UI.showToast('位置仅本次生效，无法写入本地存储'); }
    }
    function reset() {
      position = null;
      place();
      save();
    }
    function move(event) {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      position = place(drag.left + dx, drag.top + dy);
    }
    function finish(event) {
      if (!drag || (event?.pointerId != null && event.pointerId !== drag.id)) return;
      const last = drag;
      drag = null;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      if (header.hasPointerCapture(last.id)) header.releasePointerCapture(last.id);
      header.style.setProperty('cursor', 'grab', 'important');
      if (event?.type === 'pointerup' && last.moved) save();
      else {
        position = last.previous;
        place();
      }
    }
    header.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        left: rect.left, top: rect.top, previous: position, moved: false };
      header.style.setProperty('cursor', 'grabbing', 'important');
      try { header.setPointerCapture(event.pointerId); } catch (_) { /* 由窗口监听兜底 */ }
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', finish, true);
      window.addEventListener('pointercancel', finish, true);
      window.addEventListener('blur', finish);
    });
    header.addEventListener('lostpointercapture', finish);
    header.addEventListener('dblclick', event => {
      if (!event.target.closest('button')) reset();
    });
    header.querySelector('[data-bds-action="reset"]').addEventListener('click', reset);
    // 过滤、翻页、展开标签和窗口缩放都可能改变可用空间。临时收缩不覆盖原坐标。
    const fit = () => place();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    observer?.observe(panel);
    window.addEventListener('resize', fit);
    place();
    return () => {
      finish();
      observer?.disconnect();
      window.removeEventListener('resize', fit);
    };
  }

  const UI = {
    _toastTimer: null,
    _toastEl: null,

    showToast(message, duration = CONFIG.TOAST_DURATION) {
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
      applyTheme(el);
      s.setProperty('background-color', colors.panelBg, 'important');
      s.setProperty('backdrop-filter', 'blur(12px)', 'important');
      s.setProperty('-webkit-backdrop-filter', 'blur(12px)', 'important');
      s.setProperty('color', colors.textPrimary, 'important');
      s.setProperty('padding', '10px 24px', 'important');
      s.setProperty('border-radius', '20px', 'important');
      s.setProperty('font-size', '13px', 'important');
      s.setProperty('letter-spacing', '0.3px', 'important');
      s.setProperty('z-index', '2147483647', 'important');
      s.setProperty('pointer-events', 'none', 'important');
      s.setProperty('transition', 'opacity 0.25s, transform 0.25s', 'important');
      s.setProperty('opacity', '0', 'important');
      s.setProperty('max-width', 'min(85vw, 520px)', 'important');
      s.setProperty('overflow-wrap', 'anywhere', 'important');
      s.setProperty('box-sizing', 'border-box', 'important');
      s.setProperty('border', '1px solid ' + colors.border, 'important');
      s.setProperty('box-shadow', colors.shadow, 'important');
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
      }, duration);
    },

    // 创建面板外壳（公用）
    _createPanelShell(kind, title, closeCallback, hint) {
      const panel = document.createElement('div');
      panel.dataset.bdsPanel = kind;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', title);
      applyTheme(panel);
      const widths = { settings: 520, history: 480, pins: 510, help: 480, clear: 380 };
      styleElement(panel, {
        position: 'fixed', display: 'flex', 'flex-direction': 'column', 'box-sizing': 'border-box',
        width: widths[kind] + 'px', 'max-width': 'calc(100% - 20px)',
        'max-height': 'min(600px, calc(94vh - 14px))', overflow: 'hidden',
        'z-index': '2147483646', background: colors.panelBg, color: colors.textPrimary,
        border: '1px solid ' + colors.border, 'border-radius': '15px', 'box-shadow': colors.shadow,
        'font-family': 'system-ui, "Microsoft YaHei", sans-serif', 'font-size': '13px', 'line-height': '1.6',
        'text-align': 'left',
      });

      const header = styleElement(document.createElement('div'), {
        display: 'flex', 'align-items': 'center', gap: '8px', padding: '10px 14px',
        'border-bottom': '1px solid ' + colors.line, 'user-select': 'none', 'touch-action': 'none',
        cursor: 'grab', 'flex-shrink': '0',
      });
      header.dataset.bdsHandle = kind;
      header.title = '拖动标题栏移动面板，双击恢复默认位置';
      const grip = styleElement(document.createElement('span'), {
        background: 'radial-gradient(circle, ' + colors.textMuted + ' 1.2px, transparent 1.4px) 0 0 / 5px 5px',
        width: '10px', height: '15px', 'flex-shrink': '0',
      });
      grip.setAttribute('aria-hidden', 'true');
      const heading = styleElement(document.createElement('span'), {
        flex: '1', 'font-size': '15px', 'font-weight': '600', color: colors.textPrimary,
        overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap',
      });
      heading.textContent = title;
      header.append(grip, heading);
      function control(action, icon, label) {
        const btn = styleElement(document.createElement('button'), {
          display: 'inline-grid', 'place-items': 'center', width: '28px', height: '28px',
          padding: '0', border: 'none', 'border-radius': '7px', cursor: 'pointer',
          color: colors.textSecondary, background: 'transparent', 'font-size': '18px', 'line-height': '1',
        });
        btn.type = 'button';
        btn.dataset.bdsAction = action;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.textContent = icon;
        btn.addEventListener('mousedown', event => event.preventDefault());
        btn.addEventListener('mouseenter', () => styleElement(btn, { background: colors.hover }));
        btn.addEventListener('mouseleave', () => styleElement(btn, { background: 'transparent' }));
        header.appendChild(btn);
        return btn;
      }
      control('reset', '↺', '恢复默认位置');
      control('close', '×', '关闭').addEventListener('click', closeCallback);
      const body = styleElement(document.createElement('div'), {
        'overflow-y': 'auto', 'overscroll-behavior': 'contain', 'min-height': '0',
        'scrollbar-width': 'thin', 'scrollbar-color': colors.border + ' transparent', padding: '14px 16px',
      });
      body.dataset.bdsBody = kind;
      panel.append(header, body);
      if (hint) {
        const footer = styleElement(document.createElement('div'), {
          padding: '9px 16px', 'border-top': '1px solid ' + colors.line, color: colors.textMuted,
          'font-size': '11.5px', 'text-align': 'center', 'user-select': 'none', 'flex-shrink': '0',
        });
        footer.textContent = hint;
        panel.appendChild(footer);
      }
      return { panel, header, body };
    },

    _removePanel(panel) {
      panel._bdsDetach?.();
      document.removeEventListener('click', panel._bdsClickOutside, true);
      panel.remove();
    },

    _setPanelItemBase(item) {
      item.style.setProperty('display', 'flex', 'important');
      item.style.setProperty('align-items', 'center', 'important');
      item.style.setProperty('padding', '8px 4px', 'important');
      item.style.setProperty('border-bottom', '1px solid ' + colors.line, 'important');
      item.style.setProperty('border-radius', '6px', 'important');
      item.style.setProperty('transition', 'background-color 0.15s', 'important');
      item.addEventListener('mouseenter', function () {
        item.style.setProperty('background-color', colors.hover, 'important');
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
      search.style.setProperty('background', colors.field, 'important');
      search.style.setProperty('border', '1px solid ' + colors.border, 'important');
      search.style.setProperty('border-radius', '6px', 'important');
      search.style.setProperty('padding', '6px 10px', 'important');
      search.style.setProperty('color', colors.textPrimary, 'important');
      search.style.setProperty('font-size', '12.5px', 'important');
      search.style.setProperty('outline', 'none', 'important');
      search.addEventListener('focus', () => search.style.setProperty('border-color', colors.accent, 'important'));
      search.addEventListener('blur', () => search.style.setProperty('border-color', colors.border, 'important'));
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
          // 键盘选中态不能覆盖清空确认等按钮的底色。
          item.style.setProperty('outline', '2px solid ' + colors.accent, 'important');
          item.style.setProperty('outline-offset', '1px', 'important');
          try {
            item.scrollIntoView({ block: 'nearest' });
          } catch (e) { /* ignore */ }
        } else {
          item.style.removeProperty('outline');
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
      return !!(this._panelEl || this._pinsPanelEl || this._helpPanelEl || this._settingsPanelEl || this._clearPanelEl);
    },

    panelContains(el) {
      var panels = [this._panelEl, this._pinsPanelEl, this._helpPanelEl, this._settingsPanelEl, this._clearPanelEl];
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
      this.hideClearConfirmPanel();
    },

    // clickOutside 跟着面板实例走：注册前先确认面板还在 DOM 里，
    // 关闭时统一注销，避免监听器泄漏。
    _registerClickOutside(panel, closeFn) {
      panel._bdsDetach = attachPanelPosition(panel);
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

    scopeTabs(parent, input, active, search) {
      const history = active === 'history' || active === 'allHistory';
      const tabs = history ? [['history', '本房间'], ['allHistory', '全部房间']] :
        [['room', '本房间'], ['global', '全局'], ['allPins', '全部收藏']];
      const bar = document.createElement('div');
      bar.style.setProperty('display', 'flex', 'important');
      bar.style.setProperty('gap', '6px', 'important');
      bar.style.setProperty('margin-bottom', '10px', 'important');
      for (const [id, label] of tabs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.setAttribute('aria-pressed', String(active === id));
        btn.setAttribute('data-bds-scope', id);
        const selected = active === id;
        const styles = {
          flex: '1', border: 'none', 'border-radius': '6px', 'font-size': '13px',
          padding: '6px 0', cursor: selected ? 'default' : 'pointer',
          background: selected ? colors.accent : colors.surface,
          color: selected ? colors.onAccent : colors.textSecondary,
        };
        for (const [key, val] of Object.entries(styles)) btn.style.setProperty(key, val, 'important');
        btn.onclick = () => {
          if (selected) return;
          const query = search ? search.value : '';
          if (id === 'history') this.showHistoryPanel(HistoryManager.getAll(), input, '历史弹幕', query);
          else if (id === 'allHistory' || id === 'allPins') this.showAcrossRooms(input, id, query);
          else this.showPinsPanel(input, id === 'global');
        };
        bar.appendChild(btn);
      }
      parent.appendChild(bar);
    },

    showAcrossRooms(input, view, query = '') {
      const pins = view === 'allPins';
      try {
        const entries = [];
        const append = (list, source) => {
          for (const entry of list) entries.push({ ...entry, source });
        };
        if (pins) append(readPins(GLOBAL_PINS_KEY), '全局');
        for (const id of storedRooms([pins ? 'pins' : 'history'])) {
          const list = pins ? readPins(storageKey('pins', id)) : readHistory(id).reverse();
          append(list, id === '_global' ? '未识别房间' : '房间 ' + id);
        }
        if (!pins) entries.sort((a, b) => b.ts - a.ts);
        this.showHistoryPanel(entries, input, pins ? '全部收藏 · 点击填入' : '跨房间历史', query, view);
      } catch (err) { this.showToast('读取全部房间失败：' + err.message, 5000); }
    },

    showHistoryPanel(historyList, input, title, initialQuery, view = 'history') {
      this.hideAllPanels();
      var self = this;
      var all = historyList || [];
      var pageSize = CONFIG.HISTORY_PANEL_LIMIT;
      var state = { query: initialQuery || '', page: 0, pages: 1 };

      var shell = this._createPanelShell(view === 'allPins' ? 'pins' : 'history', title || '历史弹幕',
        function () { UI.hideHistoryPanel(); },
        '输入搜索 · ↑↓ 选择 · ←→ 翻页 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;

      const pins = view === 'allPins';
      if (!pins) PinManager.load();
      var search = this._makeSearchInput(pins ? '搜索收藏、房间号或标签…' :
        view === 'allHistory' ? '搜索历史弹幕或房间号…' : '搜索历史弹幕…');
      this.scopeTabs(body, input, view, search);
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
      pager.style.setProperty('color', colors.textSecondary, 'important');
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
          const entry = all[i];
          if (!q || entry.text.toLowerCase().includes(q) || entry.source?.includes(q) ||
              entry.tags?.some(tag => tag.toLowerCase().includes(q))) items.push(entry);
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
          emptyEl.textContent = (all.length ? '没有匹配的' : '暂无') + (pins ? '收藏' : '历史弹幕');
          emptyEl.style.setProperty('color', colors.textSecondary, 'important');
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
                UI.showToast(pins ? '已填入收藏弹幕' : '已填入历史弹幕');
              };

              var num = document.createElement('span');
              num.textContent = rank + '. ';
              num.style.setProperty('color', colors.textMuted, 'important');
              num.style.setProperty('font-size', '11px', 'important');
              num.style.setProperty('flex-shrink', '0', 'important');
              num.style.setProperty('min-width', '28px', 'important');
              item.appendChild(num);

              var span = document.createElement('span');
              span.textContent = text;
              span.style.setProperty('cursor', 'pointer', 'important');
              span.style.setProperty('word-break', 'break-word', 'important');
              span.style.setProperty('color', colors.textPrimary, 'important');
              span.style.setProperty('font-size', '13.5px', 'important');
              span.style.setProperty('line-height', '1.5', 'important');
              span.style.setProperty('flex', '1', 'important');
              item.appendChild(span);

              if (entry.source) {
                const source = document.createElement('small');
                source.textContent = [entry.source, ...(entry.tags || [])].join(' · ');
                source.style.setProperty('display', 'block', 'important');
                source.style.setProperty('color', colors.accent, 'important');
                source.style.setProperty('font-size', '11px', 'important');
                span.appendChild(source);
              }
              if (entry.ts) {
                var timeEl = document.createElement('span');
                timeEl.textContent = formatTimeAgo(entry.ts);
                timeEl.title = formatFullTime(entry.ts);
                timeEl.style.setProperty('color', colors.textMuted, 'important');
                timeEl.style.setProperty('font-size', '10.5px', 'important');
                timeEl.style.setProperty('flex-shrink', '0', 'important');
                timeEl.style.setProperty('margin-left', '6px', 'important');
                timeEl.style.setProperty('user-select', 'none', 'important');
                item.appendChild(timeEl);
              }

              var star = document.createElement('span');
              var isPinned = PinManager.isPinned(text);
              star.title = '收藏到本房间或取消本房间收藏';
              star.textContent = isPinned ? '★' : '☆';
              star.style.setProperty('font-size', '16px', 'important');
              star.style.setProperty('cursor', 'pointer', 'important');
              star.style.setProperty('padding', '0 6px', 'important');
              star.style.setProperty('flex-shrink', '0', 'important');
              star.style.setProperty('color', isPinned ? colors.starGold : colors.textMuted, 'important');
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
                var res = PinManager.togglePin(text);
                star.textContent = res.pinned ? '★' : '☆';
                star.style.setProperty('color', res.pinned ? colors.starGold : colors.textMuted, 'important');
                if (view === 'allHistory') render();
                if (res.reason) UI.showToast(res.reason);
                else if (res.pinned) {
                  UI.showToast('已收藏到本房间');
                } else if (res.removed > 1) {
                  UI.showToast('已取消收藏（' + res.removed + ' 条副本）');
                } else if (res.removed === 1) {
                  UI.showToast('已取消收藏');
                }
              });
              if (!pins) item.appendChild(star);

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
      var restore = panel._restoreFocus;
      var shouldRestore = restore && (document.activeElement === document.body || panel.contains(document.activeElement));
      this._removePanel(panel);
      this._panelEl = null;
      if (shouldRestore && typeof restore.focus === 'function') {
        try {
          restore.focus();
        } catch (e) { /* ignore */ }
      }
    },

    _pinsPanelEl: null,

    showPinsPanel(input, global = false) {
      const manager = global ? GlobalPins : PinManager;
      manager.load();
      this.hideAllPanels();
      var self = this;
      var state = { query: '', tagFilter: null, editor: null, focusEditor: false, textEditor: null, focusTextEditor: false };
      var editorInputEl = null;
      var textEditorInputEl = null;

      var shell = this._createPanelShell('pins', '收藏列表',
        function () { UI.hidePinsPanel(); },
        '搜索/标签筛选 · ↑↓ 选择 · ←→ 切换标签 · Enter 填入 · Esc 关闭');
      var panel = shell.panel;
      var body = shell.body;

      this.scopeTabs(body, input, global ? 'global' : 'room');
      var search = this._makeSearchInput('搜索弹幕或标签…');
      body.appendChild(search);

      var chipsEl = document.createElement('div');
      chipsEl.style.setProperty('display', 'flex', 'important');
      chipsEl.style.setProperty('flex-wrap', 'wrap', 'important');
      chipsEl.style.setProperty('gap', '6px', 'important');
      chipsEl.style.setProperty('margin-bottom', '8px', 'important');
      body.appendChild(chipsEl);

      var listEl = document.createElement('div');
      body.appendChild(listEl);

      var countEl = document.createElement('div');
      countEl.style.setProperty('margin-top', '8px', 'important');
      countEl.style.setProperty('font-size', '11.5px', 'important');
      countEl.style.setProperty('color', colors.textMuted, 'important');
      countEl.style.setProperty('text-align', 'right', 'important');
      body.appendChild(countEl);

      function afterMutation() {
        state.editor = null;
        state.focusEditor = false;
        state.textEditor = null;
        state.focusTextEditor = false;
        render();
        try {
          search.focus({ preventScroll: true });
        } catch (e) {
          search.focus();
        }
      }

      function makeChip(label, selected, onClick) {
        var chip = document.createElement('div');
        chip.style.setProperty('display', 'inline-flex', 'important');
        chip.style.setProperty('align-items', 'center', 'important');
        chip.style.setProperty('gap', '4px', 'important');
        chip.style.setProperty('padding', '3px 8px', 'important');
        chip.style.setProperty('border-radius', '10px', 'important');
        chip.style.setProperty('font-size', '11.5px', 'important');
        chip.style.setProperty('cursor', 'pointer', 'important');
        chip.style.setProperty('user-select', 'none', 'important');
        chip.style.setProperty('white-space', 'nowrap', 'important');
        chip.style.setProperty('background', selected ? colors.accent : colors.surface, 'important');
        chip.style.setProperty('color', selected ? colors.onAccent : colors.textSecondary, 'important');
        var text = document.createElement('span');
        text.textContent = label;
        text.addEventListener('click', function (e) {
          e.stopPropagation();
          onClick();
        });
        chip.appendChild(text);
        return chip;
      }

      function inlineInput(placeholder) {
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.placeholder = placeholder || '';
        // 内联输入框自己处理 Enter/Esc/方向键，避免被面板级快捷键抢走
        inp.setAttribute('data-bds-inline-input', '1');
        inp.style.setProperty('width', '110px', 'important');
        inp.style.setProperty('box-sizing', 'border-box', 'important');
        inp.style.setProperty('padding', '2px 6px', 'important');
        inp.style.setProperty('border', '1px solid ' + colors.border, 'important');
        inp.style.setProperty('border-radius', '5px', 'important');
        inp.style.setProperty('background', colors.field, 'important');
        inp.style.setProperty('color', colors.textPrimary, 'important');
        inp.style.setProperty('font-size', '11.5px', 'important');
        inp.style.setProperty('outline', 'none', 'important');
        return inp;
      }

      function focusTextEditorInput() {
        if (!textEditorInputEl) return;
        try { textEditorInputEl.focus({ preventScroll: true }); } catch (e) { textEditorInputEl.focus(); }
      }

      function buildTextEditor(entry) {
        textEditorInputEl = null;
        var inp = inlineInput('修改弹幕内容，回车保存');
        inp.setAttribute('data-bds-text-editor', '1');
        inp.value = entry.text;
        inp.style.setProperty('flex', '1', 'important');
        inp.style.setProperty('width', 'auto', 'important');
        inp.style.setProperty('font-size', '13px', 'important');
        textEditorInputEl = inp;
        inp.addEventListener('keydown', function (ev) {
          ev.stopPropagation();
          if (ev.key === 'Enter') {
            ev.preventDefault();
            var res = manager.updateText(entry.index, inp.value);
            if (!res.ok) {
              UI.showToast(res.reason);
              return;
            }
            state.textEditor = null;
            state.focusTextEditor = false;
            render();
            try { search.focus({ preventScroll: true }); } catch (e) { search.focus(); }
            if (res.changed) UI.showToast('收藏内容已更新');
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            state.textEditor = null;
            state.focusTextEditor = false;
            render();
            try { search.focus({ preventScroll: true }); } catch (e) { search.focus(); }
          }
        });
        return inp;
      }

      function startRename(chip, oldTag) {
        chip.textContent = '';
        chip.style.setProperty('background', colors.surface, 'important');
        var inp = inlineInput('新标签名');
        inp.value = oldTag;
        inp.maxLength = CONFIG.MAX_TAG_LENGTH;
        inp.style.setProperty('width', '86px', 'important');
        inp.addEventListener('keydown', function (ev) {
          ev.stopPropagation();
          if (ev.key === 'Enter') {
            ev.preventDefault();
            var res = manager.renameTag(oldTag, inp.value.trim());
            if (!res.ok) {
              UI.showToast(res.reason);
              return;
            }
            if (state.tagFilter === oldTag) state.tagFilter = inp.value.trim() || null;
            if (res.changed > 0) UI.showToast('已重命名 ' + res.changed + ' 条收藏的标签');
            render();
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            render();
          }
        });
        chip.appendChild(inp);
        try { inp.focus({ preventScroll: true }); } catch (e) { inp.focus(); }
        inp.select();
      }

      function focusEditorInput() {
        if (!editorInputEl) return;
        try { editorInputEl.focus({ preventScroll: true }); } catch (e) { editorInputEl.focus(); }
      }

      function closeTagEditor(refocusSearch) {
        state.editor = null;
        state.focusEditor = false;
        render();
        if (refocusSearch) {
          try { search.focus({ preventScroll: true }); } catch (e) { search.focus(); }
        }
      }

      function openTagEditor(index) {
        state.editor = index;
        state.focusEditor = true;
        state.textEditor = null;
        state.focusTextEditor = false;
        render();
      }

      function addTagFromEditor(entry, tag) {
        var res = manager.addTags(entry.index, [tag]);
        if (!res.ok) {
          UI.showToast(res.reason);
          return;
        }
        state.focusEditor = true;
        render();
      }

      function commitEditorInput(entry, inp) {
        var parsed = manager.parseTagInput(inp.value);
        if (parsed.invalid.length > 0) {
          UI.showToast('标签需为 1–' + CONFIG.MAX_TAG_LENGTH + ' 个字符且不含空格');
        }
        if (parsed.tags.length === 0) {
          if (parsed.invalid.length === 0) closeTagEditor(true);
          return;
        }
        var res = manager.addTags(entry.index, parsed.tags);
        if (!res.ok) {
          UI.showToast(res.reason);
          return;
        }
        state.focusEditor = true;
        render();
      }

      function buildTagEditor(entry) {
        editorInputEl = null;
        var box = document.createElement('div');
        box.style.setProperty('display', 'flex', 'important');
        box.style.setProperty('flex-direction', 'column', 'important');
        box.style.setProperty('gap', '5px', 'important');
        box.style.setProperty('margin', '4px 0 0 38px', 'important');
        box.style.setProperty('padding', '6px 8px', 'important');
        box.style.setProperty('border-radius', '6px', 'important');
        box.style.setProperty('background', colors.field, 'important');
        box.style.setProperty('border', '1px solid ' + colors.border, 'important');

        var title = document.createElement('div');
        title.style.setProperty('font-size', '10.5px', 'important');
        title.style.setProperty('color', colors.textMuted, 'important');
        if (entry.tags.length >= CONFIG.MAX_TAGS_PER_PIN) {
          title.textContent = '已达到 ' + CONFIG.MAX_TAGS_PER_PIN + ' 个标签上限，移除一个后可继续添加。';
          box.appendChild(title);
          return box;
        }
        title.textContent = '已有标签（点击添加）：';
        box.appendChild(title);

        var avail = [];
        var stats = manager.tagStats();
        for (var i = 0; i < stats.length; i++) {
          if (entry.tags.indexOf(stats[i].tag) < 0) avail.push(stats[i].tag);
        }
        var wrap = document.createElement('div');
        wrap.style.setProperty('display', 'flex', 'important');
        wrap.style.setProperty('flex-wrap', 'wrap', 'important');
        wrap.style.setProperty('gap', '4px', 'important');
        if (avail.length === 0) {
          var none = document.createElement('span');
          none.textContent = '还没有其他标签，输入新标签即可创建。';
          none.style.setProperty('font-size', '10.5px', 'important');
          none.style.setProperty('color', colors.textSecondary, 'important');
          wrap.appendChild(none);
        } else {
          for (var j = 0; j < avail.length; j++) {
            (function (tag) {
              var chip = document.createElement('span');
              chip.textContent = tag;
              chip.style.setProperty('padding', '1px 6px', 'important');
              chip.style.setProperty('border-radius', '8px', 'important');
              chip.style.setProperty('font-size', '10.5px', 'important');
              chip.style.setProperty('cursor', 'pointer', 'important');
              chip.style.setProperty('border', '1px dashed ' + colors.accent, 'important');
              chip.style.setProperty('color', colors.accent, 'important');
              chip.addEventListener('click', function (e) {
                e.stopPropagation();
                addTagFromEditor(entry, tag);
              });
              wrap.appendChild(chip);
            })(avail[j]);
          }
        }
        box.appendChild(wrap);

        var inputRow = document.createElement('div');
        inputRow.style.setProperty('display', 'flex', 'important');
        inputRow.style.setProperty('align-items', 'center', 'important');
        inputRow.style.setProperty('gap', '6px', 'important');

        var inp = inlineInput('输入新标签，逗号分隔，回车添加');
        inp.setAttribute('data-bds-tag-editor', '1');
        inp.style.setProperty('flex', '1', 'important');
        inp.style.setProperty('width', 'auto', 'important');
        editorInputEl = inp;
        inp.addEventListener('keydown', function (ev) {
          ev.stopPropagation();
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commitEditorInput(entry, inp);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            closeTagEditor(true);
          }
        });
        inputRow.appendChild(inp);

        var done = document.createElement('span');
        done.textContent = '完成';
        done.style.setProperty('cursor', 'pointer', 'important');
        done.style.setProperty('font-size', '11px', 'important');
        done.style.setProperty('color', colors.accent, 'important');
        done.style.setProperty('padding', '2px 6px', 'important');
        done.addEventListener('click', function (e) {
          e.stopPropagation();
          closeTagEditor(true);
        });
        inputRow.appendChild(done);
        box.appendChild(inputRow);
        return box;
      }

      function render() {
        var pins = manager.getAll();
        var stats = manager.tagStats();
        var untagged = manager.untaggedCount();
        var tagNames = stats.map(function (s) { return s.tag; });

        // 当前选中的标签被重命名/删除后回退到“全部”
        if (state.tagFilter !== null && state.tagFilter !== '' && tagNames.indexOf(state.tagFilter) < 0) {
          state.tagFilter = null;
        }

        while (chipsEl.firstChild) chipsEl.removeChild(chipsEl.firstChild);
        chipsEl.appendChild(makeChip('全部 (' + pins.length + ')', state.tagFilter === null, function () {
          state.tagFilter = null;
          state.editor = null;
          state.textEditor = null;
          render();
        }));
        chipsEl.appendChild(makeChip('未标记 (' + untagged + ')', state.tagFilter === '', function () {
          state.tagFilter = '';
          state.editor = null;
          state.textEditor = null;
          render();
        }));
        for (var s = 0; s < stats.length; s++) {
          (function (item) {
            var chip = makeChip(item.tag + ' (' + item.count + ')', state.tagFilter === item.tag, function () {
              state.tagFilter = item.tag;
              state.editor = null;
              state.textEditor = null;
              render();
            });
            var edit = document.createElement('span');
            edit.textContent = '✎';
            edit.title = '重命名标签';
            edit.style.setProperty('font-size', '10px', 'important');
            edit.style.setProperty('opacity', '0.7', 'important');
            edit.addEventListener('click', function (e) {
              e.stopPropagation();
              startRename(chip, item.tag);
            });
            chip.appendChild(edit);
            chipsEl.appendChild(chip);
          })(stats[s]);
        }

        var q = state.query.trim().toLowerCase();
        var entries = [];
        for (var i = 0; i < pins.length; i++) {
          var pin = pins[i];
          if (state.tagFilter === '') {
            if (pin.tags.length !== 0) continue;
          } else if (state.tagFilter !== null) {
            if (pin.tags.indexOf(state.tagFilter) < 0) continue;
          }
          if (q) {
            var hit = pin.text.toLowerCase().indexOf(q) !== -1;
            if (!hit) {
              for (var t = 0; t < pin.tags.length; t++) {
                if (pin.tags[t].toLowerCase().indexOf(q) !== -1) { hit = true; break; }
              }
            }
            if (!hit) continue;
          }
          entries.push({ index: i, text: pin.text, tags: pin.tags });
        }

        while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
        var navItems = [];

        if (pins.length === 0) {
          var emptyEl = document.createElement('div');
          emptyEl.textContent = '暂无收藏';
          emptyEl.style.setProperty('color', colors.textSecondary, 'important');
          emptyEl.style.setProperty('text-align', 'center', 'important');
          emptyEl.style.setProperty('padding', '16px 0', 'important');
          listEl.appendChild(emptyEl);
        } else if (entries.length === 0) {
          var noMatchEl = document.createElement('div');
          noMatchEl.textContent = '没有匹配的收藏';
          noMatchEl.style.setProperty('color', colors.textSecondary, 'important');
          noMatchEl.style.setProperty('text-align', 'center', 'important');
          noMatchEl.style.setProperty('padding', '16px 0', 'important');
          listEl.appendChild(noMatchEl);
        } else {
          for (var j = 0; j < entries.length; j++) {
            (function (entry, pos) {
              var item = document.createElement('div');
              UI._setPanelItemBase(item);
              item.style.setProperty('flex-direction', 'column', 'important');
              item.style.setProperty('align-items', 'stretch', 'important');
              item.style.setProperty('gap', '4px', 'important');

              var applyPinItem = function () {
                InputAdapter.setValue(input, entry.text);
                InputAdapter.moveCursorToEnd(input);
                UI.hidePinsPanel();
                UI.showToast('已填入收藏弹幕');
              };

              var line = document.createElement('div');
              line.style.setProperty('display', 'flex', 'important');
              line.style.setProperty('align-items', 'center', 'important');
              item.appendChild(line);

              var badge = document.createElement('span');
              badge.textContent = (global ? '#g' : '#') + (entry.index + 1);
              badge.style.setProperty('flex-shrink', '0', 'important');
              badge.style.setProperty('margin-right', '8px', 'important');
              badge.style.setProperty('font-size', '11px', 'important');
              badge.style.setProperty('font-weight', '600', 'important');
              badge.style.setProperty('color', colors.accent, 'important');
              badge.style.setProperty('background', colors.selected, 'important');
              badge.style.setProperty('border-radius', '4px', 'important');
              badge.style.setProperty('padding', '2px 8px', 'important');
              badge.style.setProperty('min-width', '30px', 'important');
              badge.style.setProperty('text-align', 'center', 'important');
              line.appendChild(badge);

              if (state.textEditor === entry.index) {
                line.appendChild(buildTextEditor(entry));
              } else {
                var span = document.createElement('span');
                span.textContent = entry.text;
                span.style.setProperty('cursor', 'pointer', 'important');
                span.style.setProperty('word-break', 'break-word', 'important');
                span.style.setProperty('color', colors.textPrimary, 'important');
                span.style.setProperty('font-size', '13.5px', 'important');
                span.style.setProperty('line-height', '1.5', 'important');
                span.style.setProperty('flex', '1', 'important');
                span.addEventListener('click', applyPinItem);
                line.appendChild(span);
              }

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
                btn.style.setProperty('color', colors.textSecondary, 'important');
                btn.style.setProperty('width', '24px', 'important');
                btn.style.setProperty('height', '24px', 'important');
                btn.style.setProperty('display', 'inline-flex', 'important');
                btn.style.setProperty('align-items', 'center', 'important');
                btn.style.setProperty('justify-content', 'center', 'important');
                btn.style.setProperty('border-radius', '5px', 'important');
                btn.style.setProperty('background', colors.surface, 'important');
                btn.style.setProperty('user-select', 'none', 'important');
                btn.style.setProperty('transition', 'background 0.15s', 'important');
                btn.addEventListener('mouseenter', function () {
                  btn.style.setProperty('background', colors.hover, 'important');
                  btn.style.setProperty('color', colors.textPrimary, 'important');
                });
                btn.addEventListener('mouseleave', function () {
                  btn.style.setProperty('background', colors.surface, 'important');
                  btn.style.setProperty('color', colors.textSecondary, 'important');
                });
                return btn;
              }

              var editBtn = makeBtn('✎', '修改收藏内容');
              editBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                state.textEditor = entry.index;
                state.focusTextEditor = true;
                state.editor = null;
                render();
              });
              actions.appendChild(editBtn);

              var upBtn = makeBtn('↑', '上移');
              if (pos === 0) {
                upBtn.style.setProperty('opacity', '0.3', 'important');
                upBtn.style.setProperty('cursor', 'default', 'important');
              } else {
                upBtn.addEventListener('click', function (e) {
                  e.stopPropagation();
                  manager.swap(entries[pos].index, entries[pos - 1].index);
                  afterMutation();
                });
              }
              actions.appendChild(upBtn);

              var downBtn = makeBtn('↓', '下移');
              if (pos === entries.length - 1) {
                downBtn.style.setProperty('opacity', '0.3', 'important');
                downBtn.style.setProperty('cursor', 'default', 'important');
              } else {
                downBtn.addEventListener('click', function (e) {
                  e.stopPropagation();
                  manager.swap(entries[pos].index, entries[pos + 1].index);
                  afterMutation();
                });
              }
              actions.appendChild(downBtn);

              var delBtn = makeBtn('✕', '删除这条收藏');
              delBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                manager.remove(entry.index);
                afterMutation();
              });
              actions.appendChild(delBtn);

              line.appendChild(actions);

              var tagsWrap = document.createElement('div');
              tagsWrap.style.setProperty('display', 'flex', 'important');
              tagsWrap.style.setProperty('flex-wrap', 'wrap', 'important');
              tagsWrap.style.setProperty('align-items', 'center', 'important');
              tagsWrap.style.setProperty('gap', '4px', 'important');
              tagsWrap.style.setProperty('padding-left', '38px', 'important');

              for (var k = 0; k < entry.tags.length; k++) {
                (function (tag) {
                  var pill = document.createElement('span');
                  pill.style.setProperty('display', 'inline-flex', 'important');
                  pill.style.setProperty('align-items', 'center', 'important');
                  pill.style.setProperty('gap', '3px', 'important');
                  pill.style.setProperty('padding', '1px 6px', 'important');
                  pill.style.setProperty('border-radius', '8px', 'important');
                  pill.style.setProperty('font-size', '10.5px', 'important');
                  pill.style.setProperty('background', colors.selected, 'important');
                  pill.style.setProperty('border', '1px solid ' + colors.border, 'important');
                  pill.style.setProperty('color', colors.accent, 'important');

                  var label = document.createElement('span');
                  label.textContent = tag;
                  label.style.setProperty('cursor', 'pointer', 'important');
                  label.title = '筛选这个标签';
                  label.addEventListener('click', function (e) {
                    e.stopPropagation();
                    state.tagFilter = tag;
                    state.editor = null;
                    state.textEditor = null;
                    render();
                  });
                  pill.appendChild(label);

                  var x = document.createElement('span');
                  x.textContent = '×';
                  x.title = '从这条收藏移除标签';
                  x.style.setProperty('cursor', 'pointer', 'important');
                  x.style.setProperty('opacity', '0.7', 'important');
                  x.addEventListener('click', function (e) {
                    e.stopPropagation();
                    manager.removeTag(entry.index, tag);
                    afterMutation();
                  });
                  pill.appendChild(x);
                  tagsWrap.appendChild(pill);
                })(entry.tags[k]);
              }

              if (entry.tags.length < CONFIG.MAX_TAGS_PER_PIN && state.editor !== entry.index) {
                var addTag = document.createElement('span');
                addTag.textContent = '＋标签';
                addTag.title = '给这条收藏添加标签（可从已有标签中选择）';
                addTag.style.setProperty('cursor', 'pointer', 'important');
                addTag.style.setProperty('font-size', '10.5px', 'important');
                addTag.style.setProperty('color', colors.textMuted, 'important');
                addTag.style.setProperty('padding', '1px 6px', 'important');
                addTag.style.setProperty('border', '1px dashed ' + colors.accent, 'important');
                addTag.style.setProperty('border-radius', '8px', 'important');
                addTag.addEventListener('click', function (e) {
                  e.stopPropagation();
                  openTagEditor(entry.index);
                });
                tagsWrap.appendChild(addTag);
              }

              const transfer = makeBtn(global ? '移到本房间' : '移到全局', global
                ? '仅保留在本房间，其他直播间将不再共享' : '移入全局收藏，在所有直播间可用');
              transfer.style.setProperty('width', 'auto', 'important');
              transfer.style.setProperty('padding', '0 8px', 'important');
              transfer.style.setProperty('margin-left', 'auto', 'important');
              transfer.style.setProperty('color', colors.accent, 'important');
              transfer.addEventListener('click', function (e) {
                e.stopPropagation();
                try {
                  movePin(manager, global ? PinManager : GlobalPins, entry.index);
                  UI.showToast(global ? '已移到本房间收藏' : '已移到全局收藏');
                } catch (err) { UI.showToast(err.message); }
                afterMutation();
              });
              tagsWrap.appendChild(transfer);
              item.appendChild(tagsWrap);
              if (state.editor === entry.index) {
                item.appendChild(buildTagEditor(entry));
              }
              navItems.push({ el: item, apply: applyPinItem });
              listEl.appendChild(item);
            })(entries[j], j);
          }
        }

        self._setNav(navItems);
        var countText;
        if (state.tagFilter === '') {
          countText = '「未标记」' + entries.length + ' 条';
        } else if (state.tagFilter !== null) {
          countText = '「' + state.tagFilter + '」' + entries.length + ' 条';
        } else {
          countText = q ? '匹配 ' + entries.length + ' / ' + pins.length + ' 条' : '共 ' + pins.length + ' 条';
        }
        countEl.textContent = countText;

        if (state.focusEditor) {
          state.focusEditor = false;
          focusEditorInput();
        }
        if (state.focusTextEditor) {
          state.focusTextEditor = false;
          focusTextEditorInput();
        }
      }

      search.addEventListener('input', function () {
        state.query = search.value;
        state.editor = null;
        state.textEditor = null;
        render();
      });

      // 搜索框为空时 ←/→ 在“全部/未标记/各标签”之间切换
      panel._bdsFlipTag = function (delta) {
        var filters = [null, ''];
        var stats = manager.tagStats();
        for (var i = 0; i < stats.length; i++) filters.push(stats[i].tag);
        var at = filters.indexOf(state.tagFilter);
        if (at < 0) at = 0;
        var next = (at + delta + filters.length) % filters.length;
        state.tagFilter = filters[next];
        state.editor = null;
        state.textEditor = null;
        render();
      };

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
      var restore = panel._restoreFocus;
      var shouldRestore = restore && (document.activeElement === document.body || panel.contains(document.activeElement));
      this._removePanel(panel);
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
      var shell = this._createPanelShell('help', '命令帮助', function () { UI.hideHelpPanel(); }, 'Esc 关闭');
      var body = shell.body;
      var rows = [
        ['/his', '查看历史（支持搜索、翻页）'],
        ['/his all', '跨房间搜索全部历史，可追加关键词或房间号'],
        ['/pins', '收藏列表（搜索、标签筛选、管理标签、修改内容）'],
        ['/pins all', '搜索全局与所有房间的收藏，点击填入'],
        ['/pin 内容', '收藏一条弹幕（之后再打标签）'],
        ['/gpin 内容', '添加全局收藏，输入 /gpins 管理'],
        ['#N / #gN', '发送本房间 / 全局第 N 条收藏（如 #1、#g1）'],
        ['!关键词', '打开历史并搜索关键词'],
        ['//文本', '发送以 / 开头的原文（去掉一个 /）'],
        ['/export', '导出当前房间历史与收藏（JSON）'],
        ['/export all', '备份全部房间、全局收藏和设置'],
        ['/import', '自动识别单房间或全量 JSON 备份'],
        ['/clear', '清空本房间历史（需确认）'],
        ['/debug', '输出输入框诊断信息到控制台'],
        ['/settings', '打开设置（/set 同效）'],
        ['/help', '显示本帮助'],
        ['↑ / ↓', '翻历史；候选优先模式下选候选'],
        ['Alt+↑/↓', '历史优先模式下选候选；候选优先模式下翻历史'],
        ['Tab', '填入当前候选'],
        ['← / →', '面板翻页（历史）或切换标签筛选（收藏）'],
        ['Ctrl+U', '清空输入框'],
      ];

      for (var i = 0; i < rows.length; i++) {
        var row = document.createElement('div');
        row.style.setProperty('display', 'flex', 'important');
        row.style.setProperty('gap', '14px', 'important');
        row.style.setProperty('padding', '6px 2px', 'important');
        row.style.setProperty('border-bottom', '1px solid ' + colors.line, 'important');

        var cmd = document.createElement('span');
        cmd.textContent = rows[i][0];
        cmd.style.setProperty('flex-shrink', '0', 'important');
        cmd.style.setProperty('min-width', '96px', 'important');
        cmd.style.setProperty('color', colors.accent, 'important');
        cmd.style.setProperty('font-size', '12.5px', 'important');

        var desc = document.createElement('span');
        desc.textContent = rows[i][1];
        desc.style.setProperty('color', colors.textSecondary, 'important');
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
      this._removePanel(panel);
      this._helpPanelEl = null;
    },

    _settingsPanelEl: null,

    showSettingsPanel(input) {
      const previousScroll = this._settingsPanelEl?.querySelector('[data-bds-body]').scrollTop || 0;
      this.hideAllPanels();
      var shell = this._createPanelShell('settings', '设置', function () { UI.hideSettingsPanel(); },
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
          label.style.setProperty('color', colors.textPrimary, 'important');

          var desc = document.createElement('div');
          desc.textContent = def.desc;
          desc.style.setProperty('font-size', '11.5px', 'important');
          desc.style.setProperty('color', colors.textMuted, 'important');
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
              btn.style.setProperty('background', colors.surface, 'important');
              btn.style.setProperty('font-size', '13px', 'important');
              btn.style.setProperty('color', colors.textPrimary, 'important');
              btn.style.setProperty('user-select', 'none', 'important');
              return btn;
            }

            var minusBtn = makeStepBtn('−');
            var valueEl = document.createElement('input');
            valueEl.type = 'number';
            valueEl.min = def.min;
            valueEl.max = def.max;
            valueEl.value = Settings.get(def.key);
            valueEl.setAttribute('data-bds-inline-input', '1');
            valueEl.setAttribute('aria-label', def.label);
            valueEl.style.setProperty('width', '62px', 'important');
            valueEl.style.setProperty('background', 'transparent', 'important');
            valueEl.style.setProperty('border', '1px solid ' + colors.border, 'important');
            valueEl.style.setProperty('min-width', '34px', 'important');
            valueEl.style.setProperty('text-align', 'center', 'important');
            valueEl.style.setProperty('font-size', '13px', 'important');
            valueEl.style.setProperty('font-weight', '600', 'important');
            valueEl.style.setProperty('color', colors.accent, 'important');
            var plusBtn = makeStepBtn('+');

            var adjust = function (delta) {
              Settings.set(def.key, Settings.get(def.key) + delta);
              var n = Settings.get(def.key);
              valueEl.value = n;
              UI.showToast(def.key === 'backupDays'
                ? (n ? '备份提醒间隔：' + n + ' 天' : '已关闭备份提醒')
                : '历史面板显示：' + n + ' 条');
            };

            valueEl.addEventListener('click', function (e) { e.stopPropagation(); });
            valueEl.addEventListener('change', function () {
              if (valueEl.value !== '') Settings.set(def.key, valueEl.value);
              valueEl.value = Settings.get(def.key);
            });
            valueEl.addEventListener('keydown', function (e) {
              e.stopPropagation();
              if (e.key === 'Escape') valueEl.value = Settings.get(def.key);
              if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                valueEl.blur();
              }
            });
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
          } else if (def.type === 'enum') {
            var optsWrap = document.createElement('div');
            optsWrap.style.setProperty('display', 'flex', 'important');
            optsWrap.style.setProperty('flex-wrap', 'wrap', 'important');
            optsWrap.style.setProperty('justify-content', 'flex-end', 'important');
            optsWrap.style.setProperty('gap', '4px', 'important');
            optsWrap.style.setProperty('flex-shrink', '0', 'important');
            optsWrap.style.setProperty('margin-left', '10px', 'important');
            optsWrap.style.setProperty('max-width', 'min(52%, 225px)', 'important');

            for (var oi = 0; oi < def.options.length; oi++) {
              (function (opt) {
                var on = Settings.get(def.key) === opt.value;
                var btn = document.createElement('span');
                btn.textContent = opt.label;
                btn.dataset.bdsOption = def.key + '-' + opt.value;
                btn.style.setProperty('cursor', 'pointer', 'important');
                btn.style.setProperty('padding', '3px 8px', 'important');
                btn.style.setProperty('border-radius', '10px', 'important');
                btn.style.setProperty('font-size', '11.5px', 'important');
                btn.style.setProperty('user-select', 'none', 'important');
                btn.style.setProperty('white-space', 'nowrap', 'important');
                btn.style.setProperty('color', on ? colors.onAccent : colors.textSecondary, 'important');
                btn.style.setProperty('background', on ? colors.accent : colors.surface, 'important');
                btn.addEventListener('click', function (e) {
                  e.stopPropagation();
                  Settings.set(def.key, opt.value);
                  UI.showSettingsPanel(input);
                });
                optsWrap.appendChild(btn);
              })(def.options[oi]);
            }
            row.appendChild(optsWrap);
            apply = function () {
              Settings.nextEnum(def.key);
              UI.showSettingsPanel(input);
            };
          } else {
            var on = Settings.get(def.key);
            var stateEl = document.createElement('span');
            stateEl.textContent = on ? '开' : '关';
            stateEl.style.setProperty('flex-shrink', '0', 'important');
            stateEl.style.setProperty('margin-left', '12px', 'important');
            stateEl.style.setProperty('padding', '2px 10px', 'important');
            stateEl.style.setProperty('border-radius', '10px', 'important');
            stateEl.style.setProperty('font-size', '12px', 'important');
            stateEl.style.setProperty('color', on ? colors.onAccent : colors.textSecondary, 'important');
            stateEl.style.setProperty('background', on ? colors.accent : colors.surface, 'important');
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

      // 数据操作
      var dataTitle = document.createElement('div');
      dataTitle.textContent = '数据';
      dataTitle.style.setProperty('margin-top', '12px', 'important');
      dataTitle.style.setProperty('padding-top', '10px', 'important');
      dataTitle.style.setProperty('border-top', '1px solid ' + colors.line, 'important');
      dataTitle.style.setProperty('font-size', '11px', 'important');
      dataTitle.style.setProperty('letter-spacing', '0.5px', 'important');
      dataTitle.style.setProperty('color', colors.textMuted, 'important');
      body.appendChild(dataTitle);

      var dataRow = document.createElement('div');
      dataRow.style.setProperty('display', 'grid', 'important');
      dataRow.style.setProperty('grid-template-columns', '1fr 1fr', 'important');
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
        dataStatus.style.setProperty('color', res.ok ? colors.accent : colors.danger, 'important');
        dataStatus.style.setProperty('display', 'block', 'important');
      }

      function makeDataButton(label, apply) {
        var btn = document.createElement('div');
        btn.textContent = label;
        btn.style.setProperty('flex', '1', 'important');
        btn.style.setProperty('padding', '8px 10px', 'important');
        btn.style.setProperty('border-radius', '6px', 'important');
        btn.style.setProperty('border', '1px solid ' + colors.border, 'important');
        btn.style.setProperty('background', colors.selected, 'important');
        btn.style.setProperty('color', colors.accent, 'important');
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
        exportBackup(false, showDataStatus);
      }).title = '仅导出本房间的历史与收藏';
      makeDataButton('导出全量备份', function () {
        exportBackup(true, showDataStatus);
      }).title = '导出全部房间、全局收藏、屏蔽提示例外及设置';
      makeDataButton('导入 JSON', function () {
        importBackup(showDataStatus);
      });
      const room = _loadedRoomId;
      makeDataButton('恢复屏蔽提示', function () {
        if (room !== getRoomId() || room !== _loadedRoomId) return;
        try {
          GM_setValue(storageKey('mutedBlocks', room), []);
          showDataStatus({ ok: true, message: '已恢复本房间所有“不再提示”的弹幕。' });
        } catch (err) {
          showDataStatus({ ok: false, message: '恢复失败，请重试' });
        }
      }).title = '清除本房间所有弹幕的“不再提示”设置';

      this._setNav(navItems);
      document.body.appendChild(shell.panel);
      this._settingsPanelEl = shell.panel;
      this._registerClickOutside(shell.panel, function () { UI.hideSettingsPanel(); });
      body.scrollTop = previousScroll;
    },

    hideSettingsPanel() {
      var panel = this._settingsPanelEl;
      this._nav = null;
      if (!panel) return;
      this._removePanel(panel);
      this._settingsPanelEl = null;
    },

    // 清空历史前的二次确认：历史一旦删除无法恢复，默认选中“取消”。
    _clearPanelEl: null,

    showClearConfirmPanel(input) {
      this.hideAllPanels();
      var self = this;
      var total = HistoryManager.length;
      var shell = this._createPanelShell('clear', '清空历史', function () {
        UI.hideClearConfirmPanel();
      }, 'Esc 取消');

      var body = shell.body;
      var msg = document.createElement('div');
      msg.textContent = '将删除本房间全部 ' + total + ' 条历史弹幕，此操作不可撤销。';
      msg.style.setProperty('font-size', '13px', 'important');
      msg.style.setProperty('color', colors.textSecondary, 'important');
      msg.style.setProperty('line-height', '1.5', 'important');

      var row = document.createElement('div');
      row.style.setProperty('display', 'flex', 'important');
      row.style.setProperty('justify-content', 'flex-end', 'important');
      row.style.setProperty('gap', '8px', 'important');
      row.style.setProperty('margin-top', '14px', 'important');

      function makeBtn(label, danger) {
        var btn = document.createElement('span');
        btn.textContent = label;
        btn.style.setProperty('padding', '5px 14px', 'important');
        btn.style.setProperty('border-radius', '6px', 'important');
        btn.style.setProperty('font-size', '12.5px', 'important');
        btn.style.setProperty('cursor', 'pointer', 'important');
        btn.style.setProperty('user-select', 'none', 'important');
        if (danger) {
          btn.style.setProperty('background', '#b83a3a', 'important');
          btn.style.setProperty('color', '#fff', 'important');
        } else {
          btn.style.setProperty('background', colors.surface, 'important');
          btn.style.setProperty('color', colors.textSecondary, 'important');
        }
        return btn;
      }

      var cancelBtn = makeBtn.call(this, '取消', false);
      var confirmBtn = makeBtn.call(this, '清空', true);
      var navItems = [];

      function doCancel() { self.hideClearConfirmPanel(); }
      function doConfirm() {
        HistoryManager.clear();
        self.hideClearConfirmPanel();
        UI.showToast('历史记录已清空');
      }
      cancelBtn.addEventListener('click', function (e) { e.stopPropagation(); doCancel(); });
      confirmBtn.addEventListener('click', function (e) { e.stopPropagation(); doConfirm(); });
      navItems.push({ el: cancelBtn, apply: doCancel });
      navItems.push({ el: confirmBtn, apply: doConfirm });

      row.appendChild(cancelBtn);
      row.appendChild(confirmBtn);
      body.appendChild(msg);
      body.appendChild(row);

      this._setNav(navItems);
      // 破坏性操作默认选中“取消”，避免顺手 Enter 直接清空
      if (this._nav && this._nav.items.length) {
        this._nav.index = 0;
        this._paintNav(this._nav);
      }
      document.body.appendChild(shell.panel);
      this._clearPanelEl = shell.panel;
      shell.panel._restoreFocus = input;
      this._registerClickOutside(shell.panel, function () { UI.hideClearConfirmPanel(); });
    },

    hideClearConfirmPanel() {
      var panel = this._clearPanelEl;
      this._nav = null;
      if (!panel) return;
      this._removePanel(panel);
      this._clearPanelEl = null;
      var restore = panel._restoreFocus;
      try {
        var focused = document.activeElement;
        // 点击面板外别处关闭时不要抢焦点，只有焦点本来就在面板/页面上才还给输入框
        if (restore && restore.focus && (!focused || focused === document.body || panel.contains(focused))) {
          restore.focus();
        }
      } catch (e) { /* ignore */ }
    },
  };

  // ── Inline Suggest ────────────────────────────────────────────
  //
  // 输入时从当前房间的历史或收藏里匹配，在输入框上方显示候选。
  // 只负责“填入”，发送仍由站点处理；也不会写历史、不会自动发送。

  const InlineSuggest = {
    _el: null,
    _items: [],
    _index: 0,
    _visible: false,
    _input: null,
    _accepting: false,
    _composing: false,
    // Esc 明确关闭后，直到下一次真实输入前不再弹出；
    // 历史回填触发的刷新也要尊重这个状态。
    _dismissed: false,

    init() {
      var self = this;
      document.addEventListener('input', function (e) {
        var target = e.target;
        ensureRoomContext();
        if (!target || !isDanmakuInput(target)) return;
        if (self._composing) return;
        if (InputAdapter.isSetting()) { self.hide(); return; }
        self._dismissed = false;
        self._input = target;
        self._refresh();
      }, true);

      document.addEventListener('compositionstart', function (e) {
        if (self._input && e.target === self._input) {
          self._composing = true;
          self.hide();
        }
      }, true);

      document.addEventListener('compositionend', function (e) {
        if (!self._input || e.target !== self._input) return;
        self._composing = false;
        setTimeout(function () { self._refresh(); }, 0);
      }, true);

      document.addEventListener('focusout', function (e) {
        if (self._input && e.target === self._input) {
          self._composing = false;
          self.hide();
        }
      }, true);

      window.addEventListener('scroll', function () {
        if (self._visible) self._position();
      }, true);
      window.addEventListener('resize', function () {
        if (self._visible) self._position();
      });
    },

    _mode() {
      return Settings.get('inlineSuggest') || 'off';
    },

    _priority() {
      return Settings.get('arrowPriority') || 'history';
    },

    isVisible() {
      return this._visible;
    },

    // 候选优先时，翻历史改用 Alt+↑/↓
    historyViaAlt() {
      return this._visible && this._priority() === 'suggest';
    },

    // 候选优先时，↑/↓ 属于候选而不是历史
    candidatesUseArrows() {
      return this._priority() === 'suggest';
    },

    // 历史回填后按当前内容重算候选；用户已按 Esc 关闭时保持关闭
    refresh(input) {
      if (!input || this._dismissed) return;
      this._input = input;
      this._refresh();
    },

    _ensureEl() {
      if (this._el) return this._el;
      var el = document.createElement('div');
      applyTheme(el);
      el.setAttribute('data-bds-suggest', '1');
      el.style.setProperty('position', 'fixed', 'important');
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('z-index', '2147483645', 'important');
      el.style.setProperty('box-sizing', 'border-box', 'important');
      el.style.setProperty('max-width', '460px', 'important');
      el.style.setProperty('padding', '4px', 'important');
      el.style.setProperty('border-radius', '8px', 'important');
      el.style.setProperty('border', '1px solid ' + colors.border, 'important');
      el.style.setProperty('background', colors.panelBg, 'important');
      el.style.setProperty('box-shadow', colors.shadow, 'important');
      el.style.setProperty('font-family', 'inherit', 'important');
      el.style.setProperty('overflow', 'hidden', 'important');
      // 点击候选时不要把焦点从输入框抢走
      el.addEventListener('mousedown', function (e) { e.preventDefault(); });
      document.body.appendChild(el);
      this._el = el;
      return el;
    },

    _refresh() {
      var input = this._input;
      if (!input || !isConnected(input)) { this.hide(); return; }
      var mode = this._mode();
      var query = InputAdapter.getValue(input).trim();
      if (mode === 'off' || query.length < CONFIG.SUGGEST_MIN_CHARS) { this.hide(); return; }
      var first = query.charAt(0);
      // 命令与字面转义不该弹候选
      if (first === '/' || first === '!' || first === '！') { this.hide(); return; }
      var items = this._matches(query, mode);
      if (!items.length) { this.hide(); return; }
      this._items = items;
      this._index = 0;
      this._render();
      this._position();
      this._visible = true;
      this._el.style.setProperty('display', 'block', 'important');
    },

    _matches(query, mode) {
      var low = query.toLowerCase();
      var pool = [];
      var i;
      // 混合模式先放历史再放收藏：同文本时优先保留“历史”来源
      if (mode === 'history' || mode === 'both') {
        var history = HistoryManager.getAll();
        for (i = 0; i < history.length; i++) {
          pool.push({ text: history[i].text, badge: '历史' });
        }
      }
      if (mode === 'pins' || mode === 'both') {
        for (const manager of [PinManager, GlobalPins]) {
          const label = manager === GlobalPins ? '全局' : '收藏';
          for (const pin of manager._pins) {
            pool.push({ text: pin.text, badge: label + (pin.tags.length ? ' · ' + pin.tags.join('/') : '') });
          }
        }
      }
      var seen = Object.create(null);
      var out = [];
      for (i = 0; i < pool.length; i++) {
        var text = pool[i].text;
        if (!text || text === query || seen[text]) continue;
        var at = text.toLowerCase().indexOf(low);
        if (at < 0) continue;
        seen[text] = true;
        out.push({ text: text, badge: pool[i].badge, score: at === 0 ? 2 : 1, at: at });
      }
      out.sort(function (a, b) {
        return b.score - a.score || a.at - b.at;
      });
      return out.slice(0, CONFIG.SUGGEST_LIMIT);
    },

    _render() {
      var el = this._ensureEl();
      while (el.firstChild) el.removeChild(el.firstChild);
      var self = this;
      for (var i = 0; i < this._items.length; i++) {
        (function (item, idx) {
          var row = document.createElement('div');
          row.style.setProperty('display', 'flex', 'important');
          row.style.setProperty('align-items', 'center', 'important');
          row.style.setProperty('gap', '8px', 'important');
          row.style.setProperty('padding', '5px 8px', 'important');
          row.style.setProperty('border-radius', '5px', 'important');
          row.style.setProperty('cursor', 'pointer', 'important');
          row.style.setProperty('font-size', '13px', 'important');
          row.style.setProperty('color', colors.textPrimary, 'important');
          // 候选行会被 ellipsis 截断，悬停时用原生 title 显示完整弹幕
          row.title = item.text;

          var text = document.createElement('span');
          text.textContent = item.text;
          text.style.setProperty('flex', '1', 'important');
          text.style.setProperty('min-width', '0', 'important');
          text.style.setProperty('overflow', 'hidden', 'important');
          text.style.setProperty('text-overflow', 'ellipsis', 'important');
          text.style.setProperty('white-space', 'nowrap', 'important');

          var badge = document.createElement('span');
          badge.textContent = item.badge;
          badge.title = item.badge;
          badge.style.setProperty('flex-shrink', '0', 'important');
          badge.style.setProperty('max-width', '120px', 'important');
          badge.style.setProperty('overflow', 'hidden', 'important');
          badge.style.setProperty('text-overflow', 'ellipsis', 'important');
          badge.style.setProperty('white-space', 'nowrap', 'important');
          badge.style.setProperty('font-size', '10.5px', 'important');
          badge.style.setProperty('color', colors.textMuted, 'important');

          row.appendChild(text);
          row.appendChild(badge);
          row.addEventListener('mouseenter', function () {
            self._index = idx;
            self._paint();
          });
          row.addEventListener('click', function (e) {
            e.stopPropagation();
            self.accept(idx);
          });
          el.appendChild(row);
        })(this._items[i], i);
      }
      this._paint();
    },

    _paint() {
      if (!this._el) return;
      var rows = this._el.childNodes;
      for (var i = 0; i < rows.length; i++) {
        rows[i].style.setProperty(
          'background',
          i === this._index ? colors.selected : 'transparent',
          'important'
        );
      }
    },

    _position() {
      var el = this._el;
      var input = this._input;
      if (!el || !input) return;
      var rect = input.getBoundingClientRect ? input.getBoundingClientRect() : null;
      if (!rect) return;
      var width = Math.min(window.innerWidth - 16, Math.max(220, Math.min(rect.width || 320, 460)));
      el.style.setProperty('width', width + 'px', 'important');
      var vw = window.innerWidth || 1024;
      var left = Math.max(8, Math.min(rect.left, vw - width - 8));
      el.style.setProperty('left', left + 'px', 'important');
      el.style.setProperty('display', 'block', 'important');
      const above = rect.top - 14;
      const below = window.innerHeight - rect.bottom - 14;
      el.style.setProperty('max-height', Math.max(36, above, below) + 'px', 'important');
      el.style.setProperty('overflow-y', 'auto', 'important');
      const height = el.offsetHeight;
      const top = Math.max(8, above >= height || above > below ? rect.top - height - 6 : rect.bottom + 6);
      el.style.setProperty('top', top + 'px', 'important');
    },

    handleKey(e) {
      if (!this._visible || !this._items.length) return false;
      if (e.isComposing) return false;
      var plain = !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;

      if (e.key === 'Tab' && plain) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.accept(this._index);
        return true;
      }
      // 方向键优先级由设置决定：
      //   历史优先（默认）：↑/↓ 翻历史，Alt+↑/↓ 选候选
      //   候选优先：↑/↓ 选候选，Alt+↑/↓ 翻历史
      var altOnly = e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey;
      var suggestNav = this._priority() === 'suggest' ? plain : altOnly;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && suggestNav) {
        e.preventDefault();
        e.stopImmediatePropagation();
        var delta = e.key === 'ArrowDown' ? 1 : -1;
        var n = this._items.length;
        this._index = (this._index + delta + n) % n;
        this._paint();
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        this._dismissed = true;
        this.hide();
        return true;
      }
      return false;
    },

    accept(index) {
      var item = this._items[index];
      if (!item || !this._input) return;
      this._accepting = true;
      try {
        InputAdapter.setValue(this._input, item.text);
        InputAdapter.moveCursorToEnd(this._input);
      } finally {
        this._accepting = false;
      }
      this.hide();
    },

    hide() {
      this._visible = false;
      this._items = [];
      this._index = 0;
      if (this._el) this._el.style.setProperty('display', 'none', 'important');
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
      if (window.location.pathname !== _loadedPath) ensureRoomContext();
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
      // 面板内联编辑（加标签/重命名标签）自己处理按键，不被面板级快捷键抢走
      if (activeEl && activeEl.getAttribute &&
          activeEl.getAttribute('data-bds-inline-input') === '1') return;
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
      // 收藏面板 ←/→ 在“全部/未标记/标签”之间切换
      var pinsPanel = UI._pinsPanelEl;
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
          pinsPanel && pinsPanel._bdsFlipTag &&
          !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey &&
          !(activeEl && activeEl.tagName === 'INPUT' && activeEl.value !== '')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pinsPanel._bdsFlipTag(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter' && activeEl?.matches('[data-bds-scope], [data-bds-action]')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        activeEl.click();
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

    // 候选浮层打开时，Tab/↑↓/Esc 归它，Enter 仍走发送
    if (InlineSuggest.handleKey(e)) return;

    var text = InputAdapter.getValue(activeEl);

    // Ctrl+U / Cmd+U: 清空输入
    if ((e.ctrlKey || e.metaKey) && (e.key === 'u' || e.key === 'U')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      return;
    }

    // 方向键历史浏览
    // Shift / Ctrl / Cmd 组合键交给浏览器，避免破坏文本选择与段落跳转
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (e.shiftKey || e.ctrlKey || e.metaKey) return;
      if (e.altKey) {
        // 候选优先模式下 Alt+↑/↓ 才是翻历史，其它情况留给浏览器
        if (!InlineSuggest.historyViaAlt()) return;
      } else if (InlineSuggest.isVisible() && InlineSuggest.candidatesUseArrows()) {
        return; // 候选优先模式下 ↑/↓ 已归候选浮层
      }
      if (HistoryManager.length === 0) return;
      var browsed = e.key === 'ArrowUp'
        ? HistoryManager.previous(text)
        : HistoryManager.next(text);
      if (browsed === null) return; // 已在底部/没有下一条：保持原生行为，不清空输入
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.setValue(activeEl, browsed);
      InputAdapter.moveCursorToEnd(activeEl);
      // 历史回填后同步刷新候选：回填本身不该再触发弹窗，但浏览过程中要保持候选与内容一致
      InlineSuggest.refresh(activeEl);
      return;
    }

    if (e.key === 'Enter') handleSubmit(e, activeEl, text);
  }

  function handleSubmit(e, activeEl, text) {
    var trimmed = text.trim();

    // 回车和点击发送共用命令解析，普通弹幕交给站点发送。
    InlineSuggest.hide();
    UI.hideAllPanels();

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

    if (trimmed === '/export' || /^\/export\s+all$/.test(trimmed)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      exportBackup(trimmed !== '/export');
      return;
    }

    // /import 自动识别单房间和全量格式
    if (trimmed === '/import') {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      importBackup();
      return;
    }

    // /clear
    if (trimmed === '/clear') {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      if (HistoryManager.length === 0) {
        UI.showToast('暂无历史弹幕');
      } else {
        UI.showClearConfirmPanel(activeEl);
      }
      return;
    }

    var pinMatch = trimmed.match(/^\/(g?)pin\s+([\s\S]+)$/);
    if (pinMatch) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const manager = pinMatch[1] ? GlobalPins : PinManager;
      manager.load();
      const content = pinMatch[2].trim();
      const pinRes = manager.add(content);
      if (pinRes.ok) InputAdapter.clear(activeEl);
      UI.showToast(pinRes.ok ? (pinMatch[1] ? '已全局收藏：' : '已收藏：') + content : pinRes.reason);
      return;
    }

    const across = trimmed.match(/^\/(his|history|pins)\s+all(?:\s+([\s\S]+))?$/);
    if (across) {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      UI.showAcrossRooms(activeEl, across[1] === 'pins' ? 'allPins' : 'allHistory', across[2]);
      return;
    }

    if (trimmed === '/pins' || trimmed === '/gpins') {
      e.preventDefault();
      e.stopImmediatePropagation();
      InputAdapter.clear(activeEl);
      UI.hidePinsPanel();
      UI.showPinsPanel(activeEl, trimmed === '/gpins');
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

    // 本房间与全局编号独立，新增全局收藏不改变原 #N 的含义。
    var hashMatch = trimmed.match(/^#(g?)(\d+)$/i);
    if (hashMatch) {
      const manager = hashMatch[1] ? GlobalPins : PinManager;
      manager.load();
      var n = parseInt(hashMatch[2], 10);
      if (n >= 1 && n <= manager._pins.length) {
        var pinContent = manager._pins[n - 1].text;
        InputAdapter.setValue(activeEl, pinContent);
        InputAdapter.moveCursorToEnd(activeEl);
        SendTracker.arm(pinContent, activeEl);
        // 不 preventDefault — 让 Bilibili 正常发送
        return;
      } else {
        e.preventDefault();
        e.stopImmediatePropagation();
        UI.showToast('收藏编号无效：' + trimmed + '（共 ' + manager._pins.length + ' 条）');
        return;
      }
    }

    if (trimmed.startsWith('/')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      UI.showToast(/^\/g?pin$/.test(trimmed) ? '请输入 ' + trimmed + ' 收藏内容' : '未知命令，输入 /help 查看帮助。发送原文请以 // 开头', 4000);
      return;
    }

    SendTracker.arm(trimmed, activeEl);
  }

  /**
   * 判断点击目标是否是"发送"按钮。
   * 只认按钮语义和发送文案，不再用输入框周围 50px 的空间启发式。
   */
  function isSendButtonClick(e, input) {
    var target = e.target;
    if (!target || target === document.body || target === document.documentElement) return false;
    if (target === input || (input && input.contains && input.contains(target))) return false;
    if (UI.panelContains(target) || SendTracker.notices?.contains(target)) return false;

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

    // 按下时保护命令，等真正点击才执行，避免拖离按钮时误操作。
    function onSendButton(e) {
      if (e.button !== 0 || !isSendButtonClick(e, _knownInput)) return;
      ensureRoomContext();
      var active = getDeepActiveElement();
      var focused = active && active !== e.target && !active.contains(e.target) && isDanmakuInput(active);
      var input = focused ? active : resolveKnownInput(false);
      if (!input || !isSendButtonClick(e, input)) return;
      // 按钮获得焦点后，仅处理弹幕编辑区内的发送按钮，避免误接管其他表单。
      if (!focused || e.target.closest('form')) {
        if (input.closest('form') !== e.target.closest('form')) return;
        var area = input.parentElement;
        for (var i = 0; area && area !== document.body && i < 6; i++, area = area.parentElement) {
          if (area.contains(e.target)) break;
        }
        if (!area || area === document.body || i === 6) return;
      }
      var text = InputAdapter.getValue(input).trim();
      if (!text) return;
      if (e.type === 'click') {
        handleSubmit(e, input, text);
      } else if (/^(\/|[!！].|#g?\d+$)/i.test(text)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }
    document.addEventListener('pointerdown', onSendButton, true);
    document.addEventListener('mousedown', onSendButton, true);
    document.addEventListener('click', onSendButton, true);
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
    GlobalPins,
    Settings: Settings,
    getRoomId: getRoomId,
    buildExportPayload: buildExportPayload,
    buildFullExport,
    InlineSuggest: InlineSuggest,
    get config() { return CONFIG; },
  };

  function main() {
    try {
      console.log(LOG_PREFIX, 'main() 开始，readyState=' + document.readyState);
      Settings.load();
      systemDark?.addEventListener?.('change', () => {
        if (Settings.get('theme') === 'auto') refreshTheme();
      });
      HistoryManager.load();
      PinManager.load();
      GlobalPins.load();
      _loadedRoomId = getRoomId();
      _loadedPath = window.location.pathname;
      installKeyHandler();
      InlineSuggest.init();
      resolveKnownInput(true);
      watchKnownInput();
      console.log(LOG_PREFIX, 'v' + VERSION + ' 启动完成，房间 ' + getRoomId() +
        '，历史 ' + HistoryManager.length + ' 条（面板显示最近 ' + Settings.get('historyLimit') + ' 条），收藏 ' +
        PinManager._pins.length + ' 条（' + PinManager.tagStats().length + ' 个标签），发送确认=' +
        Settings.get('sendMode') + '，输入补全=' + Settings.get('inlineSuggest'));
      UI.showToast('Danmaku Shell 已就绪');
      checkBackupReminder();
      window.addEventListener('popstate', ensureRoomContext);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) {
          ensureRoomContext();
          if (!UI._pinsPanelEl) GlobalPins.load();
          if (reminderDeferred) checkBackupReminder();
        }
      });
    } catch (e) {
      console.error(LOG_PREFIX, '启动失败：', e);
      UI.showToast('Danmaku Shell 启动失败，查看控制台 (F12)');
    }
  }

  installSendObserver();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
