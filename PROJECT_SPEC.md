# PROJECT_SPEC.md

## 项目名称

Bilibili Live Danmaku Shell

## 项目目标

开发一个用于 Bilibili 直播间页面的 Tampermonkey 用户脚本，为直播间弹幕输入框增加类似 Shell 的历史记录与快捷编辑能力。

第一版目标是：让用户可以通过方向键调用自己发送过的历史弹幕，并支持简单的本地命令，例如关键词搜索历史、清空历史、查看历史等。

本项目只增强用户本地的弹幕输入体验，不自动发送弹幕，不调用 Bilibili 接口，不读取 Cookie，不绕过平台限制。

---

## 技术栈要求

第一版使用：

- 原生 JavaScript
- Tampermonkey Userscript
- 单文件 `.user.js`
- 不使用 TypeScript
- 不使用构建工具
- 不使用第三方依赖
- 不请求外部接口

核心文件建议命名为：

```text
bilibili-live-danmaku-shell.user.js
```

---

## 运行范围

脚本仅在 Bilibili 直播间页面生效：

```javascript
// @match https://live.bilibili.com/*
```

不要使用过宽的匹配范围，例如：

```javascript
// @match *://*/*
```

---

## Userscript 元信息要求

脚本头部应包含以下元信息：

```javascript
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
```

第一版只允许使用以下权限：

```javascript
// @grant GM_getValue
// @grant GM_setValue
```

不要添加：

```javascript
// @grant GM_xmlhttpRequest
```

---

## 功能范围

第一版需要实现以下功能：

1. `↑ / ↓` 历史弹幕切换
2. `Enter` 后保存历史
3. 历史弹幕去重
4. 当前草稿保护
5. `Ctrl + U` 清空输入
6. `!关键词` 搜索历史
7. `/clear` 清空历史
8. `/history` 查看历史

---

## 明确禁止实现的功能

第一版严禁实现以下功能：

- 自动发送弹幕
- 定时发送弹幕
- 循环发送弹幕
- 关键词自动回复
- 进房自动发送
- 多直播间群发
- 直接调用 Bilibili 发弹幕接口
- 读取 Cookie
- 读取 localStorage 中与登录态相关的信息
- 绕过弹幕频率限制
- 绕过禁言、屏蔽词、等级限制等平台限制
- 收集、上传、同步用户数据
- 请求任何第三方服务器

本项目的边界是：

> 只帮助用户编辑、复用和管理自己输入过的弹幕内容，不替用户发送弹幕。

---

## 数据存储要求

使用 Tampermonkey 的本地存储 API 保存历史弹幕：

```javascript
GM_getValue
GM_setValue
```

建议存储 key：

```javascript
const STORAGE_KEY = 'bili_live_danmaku_shell_history';
```

历史记录数据结构建议为字符串数组：

```javascript
[
  "第一条历史弹幕",
  "第二条历史弹幕",
  "第三条历史弹幕"
]
```

第一版最多保存最近 100 条历史：

```javascript
const MAX_HISTORY = 100;
```

当超过 100 条时，删除最早的历史，只保留最近 100 条。

---

## 输入框适配要求

Bilibili 直播间页面是动态加载页面，脚本不能假设弹幕输入框在脚本执行时已经存在。

需要实现一个等待输入框出现的逻辑，可以使用：

- `MutationObserver`
- 或定时轮询
- 或两者结合

优先建议使用 `MutationObserver`。

需要兼容以下可能的输入框类型：

```html
<textarea></textarea>
<input type="text" />
<div contenteditable="true"></div>
```

应实现输入框读写适配层，例如：

```javascript
const InputAdapter = {
  getValue(input) {},
  setValue(input, value) {},
  clear(input) {},
  moveCursorToEnd(input) {}
};
```

要求：

- 读取输入框内容时，应兼容 `value` 和 `innerText`
- 写入输入框后，应主动派发 `input` 事件
- 写入历史弹幕后，应将光标移动到末尾
- 如果找不到输入框，不应报错中断整个页面

---

## 功能详细说明

### 1. `↑ / ↓` 历史弹幕

当弹幕输入框获得焦点时：

- 用户按 `ArrowUp`，填入上一条历史弹幕
- 用户按 `ArrowDown`，填入下一条历史弹幕
- 只在输入框获得焦点时拦截方向键
- 不应影响页面其他区域的方向键行为

行为示例：

假设历史记录为：

```text
A
B
C
```

用户当前输入框为空。

按一次 `↑`：

```text
C
```

再按一次 `↑`：

```text
B
```

再按一次 `↑`：

```text
A
```

继续按 `↑`，仍保持：

```text
A
```

然后按 `↓`：

```text
B
```

再按 `↓`：

```text
C
```

再按 `↓`，回到草稿或空内容。

---

### 2. `Enter` 后保存历史

当用户在弹幕输入框中按下 `Enter` 时：

- 读取当前输入框内容
- 去除首尾空白
- 如果内容非空，则保存到历史记录
- 保存后将历史索引重置到最新位置

注意：

- 只记录用户主动按 `Enter` 时的内容
- 不要主动触发发送
- 不要调用任何发送接口
- 不要阻止 Bilibili 原本的 Enter 发送逻辑，除非是处理本插件命令

普通弹幕示例：

用户输入：

```text
主播这个配置能发一下吗
```

按 `Enter` 后，脚本应将其保存进历史记录。

---

### 3. 历史弹幕去重

历史记录需要去重。

最低要求：

- 如果新保存的内容与上一条历史完全相同，则不重复保存

例如：

```text
哈哈哈
哈哈哈
哈哈哈
```

历史中只保存一条：

```text
哈哈哈
```

建议增强：

- 如果历史中已经存在相同内容，可以先删除旧记录，再把新记录放到末尾

例如已有历史：

```text
A
B
C
```

再次发送：

```text
B
```

历史可变为：

```text
A
C
B
```

第一版可以采用此增强方案，使最近使用的弹幕排在最后。

---

### 4. 当前草稿保护

当用户正在输入一段尚未发送的内容时，如果按 `↑` 调用历史，脚本需要先保存当前草稿。

示例：

用户正在输入：

```text
这个主播刚才说的那个配置是
```

此时按 `↑`，输入框变成上一条历史弹幕：

```text
主播配置能发一下吗
```

如果用户继续按 `↓` 回到底部，应恢复原草稿：

```text
这个主播刚才说的那个配置是
```

要求：

- 只有在第一次从最新位置进入历史浏览时保存草稿
- 浏览历史过程中不要反复覆盖草稿
- 当用户回到历史末尾时，恢复草稿
- 当用户发送新弹幕后，应清空草稿状态

---

### 5. `Ctrl + U` 清空输入

当弹幕输入框获得焦点时：

- 用户按 `Ctrl + U`
- 清空当前输入框内容
- 阻止浏览器或页面默认行为
- 派发 `input` 事件，确保页面状态同步

行为类似 Shell 中的清空当前行。

---

### 6. `!关键词` 搜索历史

实现一个简单的历史搜索命令。

当用户在输入框中输入：

```text
!关键词
```

并按下 `Enter` 时：

- 插件不应让该内容作为弹幕发送出去
- 阻止默认 Enter 行为
- 在历史记录中从新到旧搜索最近一条包含该关键词的历史弹幕
- 如果找到，则将输入框内容替换为该历史弹幕
- 替换后不自动发送，用户需要再次手动按 Enter 发送
- 如果未找到，应给出本地提示，并保留原输入或清空输入，建议保留原输入

示例：

历史记录：

```text
这个显卡温度有点高
主播用的是什么显卡
今天直播画质不错
```

用户输入：

```text
!显卡
```

按 `Enter` 后，输入框应替换为最近一条包含“显卡”的历史弹幕：

```text
主播用的是什么显卡
```

注意：

- `!关键词` 是本地命令，不是弹幕
- 必须阻止它被发送出去
- `!` 后面为空时不处理，例如只输入 `!` 不应搜索

---

### 7. `/clear` 清空历史

当用户输入：

```text
/clear
```

并按下 `Enter` 时：

- 插件不应让 `/clear` 作为弹幕发送出去
- 阻止默认 Enter 行为
- 清空本地历史记录
- 重置历史索引
- 清空当前输入框
- 给出本地提示，例如“历史记录已清空”

要求：

- 不弹出过于打扰的 `alert`
- 优先使用页面内轻量提示
- 如果暂时不做 UI，可以使用 `console.log`，但建议实现简单 toast

---

### 8. `/history` 查看历史

当用户输入：

```text
/history
```

并按下 `Enter` 时：

- 插件不应让 `/history` 作为弹幕发送出去
- 阻止默认 Enter 行为
- 展示最近的历史弹幕
- 第一版可以展示最近 10 条
- 建议使用页面内小浮层展示
- 每条历史弹幕应支持点击，点击后填入弹幕输入框
- 不自动发送

展示顺序建议：

- 最新的历史显示在最上方
- 最多显示最近 10 条

如果没有历史记录，应提示：

```text
暂无历史弹幕
```

---

## 命令处理规则

当用户按下 `Enter` 时，处理顺序应为：

1. 读取并 trim 当前输入内容
2. 如果是 `/clear`，执行清空历史命令，阻止默认发送
3. 如果是 `/history`，展示历史面板，阻止默认发送
4. 如果符合 `!关键词`，执行历史搜索，阻止默认发送
5. 如果是普通内容，则保存历史，不阻止默认发送

伪代码：

```javascript
function handleEnter(event, input) {
  const text = InputAdapter.getValue(input).trim();

  if (text === '/clear') {
    event.preventDefault();
    clearHistory();
    InputAdapter.clear(input);
    showToast('历史记录已清空');
    return;
  }

  if (text === '/history') {
    event.preventDefault();
    showHistoryPanel();
    return;
  }

  if (text.startsWith('!') && text.length > 1) {
    event.preventDefault();
    const keyword = text.slice(1).trim();
    searchHistory(keyword);
    return;
  }

  saveHistory(text);
}
```

---

## UI 要求

第一版 UI 保持轻量，不要影响 Bilibili 原页面布局。

至少需要实现一个简单 toast 提示，用于显示：

- 历史记录已清空
- 未找到匹配历史
- 已填入历史弹幕
- 暂无历史弹幕

toast 要求：

- 固定在页面右下角或输入框附近
- 自动消失
- 不阻挡用户主要操作
- 样式简单
- z-index 足够高
- 不依赖第三方库

建议实现：

```javascript
function showToast(message) {}
```

`/history` 面板要求：

- 页面内小浮层
- 显示最近 10 条历史
- 点击某条历史后，将该内容填入输入框
- 点击后关闭面板或保持面板均可，建议关闭
- 面板应有关闭按钮
- 重复执行 `/history` 时，不要创建多个面板，应复用或先删除旧面板

建议实现：

```javascript
function showHistoryPanel(historyList, input) {}
function hideHistoryPanel() {}
```

---

## 事件绑定要求

需要避免重复绑定事件。

由于 Bilibili 页面可能动态更新 DOM，脚本可能多次找到同一个输入框。

要求：

- 对已经绑定过的输入框做标记
- 例如使用 `dataset`

示例：

```javascript
if (input.dataset.danmakuShellBound === '1') {
  return;
}

input.dataset.danmakuShellBound = '1';
```

只在输入框上绑定一次 `keydown` 事件。

---

## 快捷键处理要求

只在弹幕输入框获得焦点时处理：

- `ArrowUp`
- `ArrowDown`
- `Ctrl + U`
- `Enter`

不应在全局强行拦截这些按键。

方向键要求：

- 只有存在历史记录时才拦截 `ArrowUp` / `ArrowDown`
- 如果没有历史记录，不处理
- 调用历史时应 `preventDefault`
- 调用历史后光标移动到末尾

---

## 代码结构建议

虽然第一版是单文件，但建议使用清晰的模块化对象或函数组织。

建议结构：

```javascript
(function () {
  'use strict';

  const CONFIG = {
    STORAGE_KEY: 'bili_live_danmaku_shell_history',
    MAX_HISTORY: 100,
    HISTORY_PANEL_LIMIT: 10
  };

  const InputAdapter = {
    getValue(input) {},
    setValue(input, value) {},
    clear(input) {},
    moveCursorToEnd(input) {}
  };

  const HistoryManager = {
    history: [],
    index: 0,
    draft: '',

    load() {},
    persist() {},
    save(text) {},
    previous(currentValue) {},
    next() {},
    search(keyword) {},
    clear() {}
  };

  const UI = {
    showToast(message) {},
    showHistoryPanel(historyList, input) {},
    hideHistoryPanel() {}
  };

  function findDanmakuInput() {}

  function bindInput(input) {}

  function startObserver() {}

  function main() {}

  main();
})();
```

---

## 错误处理要求

脚本应尽量稳健，不应因为某个 DOM 选择失败影响整个网页。

要求：

- 关键逻辑使用 `try/catch`
- 找不到输入框时不报错刷屏
- 控制台日志应有统一前缀
- 不要频繁打印大量日志

建议日志前缀：

```javascript
const LOG_PREFIX = '[BiliDanmakuShell]';
```

示例：

```javascript
console.warn(LOG_PREFIX, '未找到弹幕输入框');
console.error(LOG_PREFIX, '运行出错：', error);
```

---

## 输入框查找策略

第一版可以使用相对通用的选择器，但要把逻辑写得容易修改。

建议查找顺序：

1. 优先查找直播间弹幕输入区域中的 `textarea`
2. 查找可见的 `textarea`
3. 查找可见的 `input[type="text"]`
4. 查找可见的 `[contenteditable="true"]`
5. 通过 class、placeholder、aria-label 等信息判断是否可能是弹幕输入框

需要过滤不可见元素：

```javascript
const rect = element.getBoundingClientRect();
const visible = rect.width > 100 && rect.height > 10;
```

查找逻辑不必完美，但必须集中在一个函数中，方便后续根据 Bilibili 实际 DOM 调整。

---

## 验收标准

第一版完成后，应满足以下测试场景。

### 场景 1：普通历史保存

1. 打开任意 Bilibili 直播间
2. 在弹幕输入框输入：

```text
测试弹幕A
```

3. 按 Enter 发送
4. 再输入：

```text
测试弹幕B
```

5. 按 Enter 发送
6. 按 `↑`

预期结果：

```text
测试弹幕B
```

再按 `↑`

预期结果：

```text
测试弹幕A
```

---

### 场景 2：方向键向下恢复

已有历史：

```text
测试弹幕A
测试弹幕B
```

按两次 `↑` 后显示：

```text
测试弹幕A
```

再按一次 `↓`

预期结果：

```text
测试弹幕B
```

再按一次 `↓`

预期结果：

输入框恢复为空或恢复之前的草稿。

---

### 场景 3：草稿保护

1. 输入框中输入：

```text
这是一段尚未发送的草稿
```

2. 不发送，直接按 `↑`
3. 输入框显示上一条历史
4. 再按 `↓` 回到底部

预期结果：

```text
这是一段尚未发送的草稿
```

---

### 场景 4：历史去重

1. 连续发送三次：

```text
哈哈哈
```

2. 查看历史

预期结果：

历史中只保留一条：

```text
哈哈哈
```

---

### 场景 5：Ctrl + U 清空输入

1. 输入：

```text
这句话还没想好
```

2. 按 `Ctrl + U`

预期结果：

输入框被清空。

---

### 场景 6：!关键词搜索

已有历史：

```text
这个显卡温度有点高
主播用的是什么显卡
今天直播画质不错
```

1. 输入：

```text
!显卡
```

2. 按 Enter

预期结果：

输入框替换为最近一条包含“显卡”的历史：

```text
主播用的是什么显卡
```

并且该内容不会自动发送。

---

### 场景 7：/clear 清空历史

1. 输入：

```text
/clear
```

2. 按 Enter

预期结果：

- `/clear` 不会作为弹幕发送
- 本地历史被清空
- 输入框被清空
- 页面出现轻量提示：历史记录已清空

---

### 场景 8：/history 查看历史

1. 输入：

```text
/history
```

2. 按 Enter

预期结果：

- `/history` 不会作为弹幕发送
- 页面展示最近 10 条历史
- 点击其中一条后，该历史填入输入框
- 不自动发送

---

## 发布前注意事项

第一版暂不要求发布到 Greasy Fork，但代码应符合未来发布要求：

- 不混淆
- 不压缩
- 不使用远程代码
- 不使用第三方依赖
- 权限最小化
- 代码可读
- 功能说明清晰
- 不包含自动发送、刷屏、绕过限制等高风险功能

---

## README 后续可写说明

后续 README 可以说明：

```text
本脚本仅用于增强 Bilibili 直播间弹幕输入框的本地编辑体验。
脚本不会自动发送弹幕，不会调用 Bilibili 接口，不会读取 Cookie，不会上传用户数据。
所有历史弹幕仅保存在用户本地 Tampermonkey 存储中。
```

---

## 开发优先级

请按以下顺序实现：

1. 项目基本 Userscript 结构
2. 输入框查找与绑定
3. 输入框读写适配
4. Enter 保存历史
5. 历史去重
6. `↑ / ↓` 历史切换
7. 草稿保护
8. `Ctrl + U` 清空输入
9. `!关键词` 搜索
10. `/clear`
11. `/history` 面板
12. toast 提示与错误处理

---

## 最终交付物

请输出一个完整可运行的 Tampermonkey 用户脚本文件：

```text
bilibili-live-danmaku-shell.user.js
```

并保证代码可以直接复制到 Tampermonkey 中运行。
```
使用'git'进行版本管理
````