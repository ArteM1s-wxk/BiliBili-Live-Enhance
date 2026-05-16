# Bilibili Live Danmaku Shell

为 Bilibili 直播间弹幕输入框增加类 Shell 的历史记录与快捷编辑能力。

## 功能

| 操作 | 说明 |
|---|---|
| `↑` / `↓` | 在历史弹幕间切换（带草稿保护） |
| `Enter` | 发送弹幕时自动保存到历史 |
| `Ctrl + U` | 清空当前输入 |
| `!关键词` | 搜索历史弹幕，弹出匹配面板（点击填入） |
| `/his` | 查看最近 10 条历史弹幕（点击填入） |
| `/clear` | 清空全部历史记录 |
| `/debug` | 诊断模式：控制台输出页面中所有输入元素评分表 |

- 历史记录自动去重，重复内容移到末尾
- 草稿保护：浏览历史时未发送的内容不会丢失
- 最多保存 100 条历史，数据仅存储在 Tampermonkey 本地存储中
- 已适配 Bilibili 新版 EVA 框架和旧版 React 直播间

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 打开 Tampermonkey → **添加新脚本**
3. 将 `bilibili-live-danmaku-shell.user.js` 全部内容粘贴进去
4. `Ctrl + S` 保存
5. 访问任意 Bilibili 直播间，页面中央会出现 **"Danmaku Shell 已就绪"** 提示

## 使用说明

### 基本操作

在直播间弹幕输入框中：

```
输入内容 → Enter 发送（自动保存历史）
↑ 键 → 调出上一条历史弹幕
↓ 键 → 回到下一条 / 恢复草稿
Ctrl + U → 清空当前行
```

### 命令

以下命令在弹幕输入框中输入后按 Enter 执行，**不会被发送为弹幕**：

```
/his             弹出最近 10 条历史弹幕面板（/history 也可用）
/clear           清空全部历史记录
/debug           在控制台 (F12) 打印输入框诊断信息
!主播            弹出包含"主播"的所有历史弹幕，供选择填入
```

`!关键词` 和 `/his` 都会弹出一个选择面板，点击条目可将其填入输入框（不自动发送）。

## 技术架构

- 原生 JavaScript（ES5+），单文件零依赖
- 文档级事件代理（capturing 阶段 `keydown`），不依赖特定 DOM 结构
- 通过 `document.activeElement` 判断当前焦点，兼容所有 Bilibili 直播间版本
- UI 组件（Toast / 历史面板）使用 `setProperty('...', '...', 'important')` 防止被页面 CSS 覆盖
- Tampermonkey 沙箱模式，仅使用 `GM_getValue` / `GM_setValue` 权限

## 文件结构

```
├── bilibili-live-danmaku-shell.user.js   # 主脚本（单文件，直接安装）
├── test.html                              # 本地测试页面
├── PROJECT_SPEC.md                        # 项目需求文档
└── README.md
```

## 常见问题

**Q: 安装后没有反应？**

1. 打开控制台 (F12)，查看是否有青色 `[BiliDanmakuShell] 脚本已注入` 日志
2. 没有 → 检查 Tampermonkey 中脚本是否已启用、`@match` 是否正确
3. 有 → 看是否有 `首次截获按键` 日志，有则说明事件监听正常

**Q: 方向键/命令不生效？**

控制台输入 `__BDS__.dumpInputCandidates()` 查看页面中所有输入元素。如果在弹幕框内按键后控制台没有 `首次截获按键` 日志，说明焦点不在被脚本识别的输入元素上，截图反馈。

**Q: 面板文字看不清？**

已使用 `!important` 强制样式覆盖，如果仍有问题请截图反馈。

**Q: `/history` 还能用吗？**

可以，`/history` 和 `/his` 效果相同。

## 许可

MIT License
