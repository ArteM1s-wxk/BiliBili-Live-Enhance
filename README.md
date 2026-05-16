# Bilibili Live Danmaku Shell

为 Bilibili 直播间弹幕输入框增加类 Shell 的历史记录与快捷编辑能力。

## 功能

| 操作 | 说明 |
|---|---|
| `↑` / `↓` | 在历史弹幕间切换（带草稿保护） |
| `Enter` | 发送后自动保存到历史 |
| `Ctrl + U` | 清空当前输入 |
| `!关键词` | 搜索历史弹幕，弹出匹配面板 |
| `/his` | 查看最近 10 条历史弹幕（可点击填入） |
| `/clear` | 清空全部历史记录 |
| `/debug` | 诊断模式：控制台输出输入框候选评分表 |

- 历史记录自动去重（重复内容移到末尾）
- 草稿保护：浏览历史时未发送的内容不会丢失
- 最多保存 100 条历史，数据仅存储在本地 Tampermonkey 存储中
- 自动适配 Bilibili 新版 EVA 框架和老版 React 页面

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 打开 Tampermonkey → **添加新脚本**
3. 将 `bilibili-live-danmaku-shell.user.js` 的全部内容粘贴进去
4. `Ctrl + S` 保存
5. 访问任意 Bilibili 直播间（`https://live.bilibili.com/*`），页面中央会出现 **"Danmaku Shell 已就绪"** 提示

## 使用说明

### 基本操作

在直播间弹幕输入框中：

```
输入弹幕内容 → Enter 发送（自动保存历史）
↑ 键 → 调出上一条历史弹幕
↓ 键 → 回到下一条 / 恢复草稿
Ctrl + U → 清空当前行
```

### 命令

以下命令在输入框中输入后按 Enter 执行，**不会被发送为弹幕**：

```
/his             查看最近 10 条历史弹幕（点击条目填入输入框）
/clear           清空全部历史记录
/debug           在控制台 (F12) 打印输入框诊断信息
!主播            搜索历史中包含"主播"的所有弹幕，弹出面板供选择
```

`!关键词` 和 `/his` 都会弹出一个选择面板，点击面板中的任意条目即可将其填入弹幕输入框（不会自动发送）。

## 合规声明

- 本脚本**不会自动发送弹幕**，不会调用 Bilibili 发弹幕接口
- 不会读取 Cookie 或 localStorage 中的登录信息
- 不会绕过弹幕频率限制、禁言、屏蔽词等平台限制
- 所有历史弹幕仅保存在用户本地 Tampermonkey 存储中
- 不请求任何第三方服务器
- 仅使用 `GM_getValue` / `GM_setValue` 两个最小权限

## 文件结构

```
├── bilibili-live-danmaku-shell.user.js   # 主脚本（单文件，可直接安装）
├── test.html                              # 本地测试页面
└── PROJECT_SPEC.md                        # 项目需求文档
```

## 技术栈

- 原生 JavaScript（ES5 兼容）
- Tampermonkey Userscript
- 零依赖、零构建工具
- 启发式输入框查找（自动穿透 Shadow DOM 和 iframe）

## 常见问题

**Q: 脚本安装后没有反应？**

1. 打开浏览器控制台 (F12)，查看是否有青色 `[BiliDanmakuShell] 脚本已注入` 日志
2. 如果没有 → 检查 Tampermonkey 中脚本是否已启用、`@match` 是否匹配当前 URL
3. 如果有但轮询超时 → 控制台输入 `__BDS__.dumpInputCandidates()` 查看诊断表格

**Q: 方向键没有反应？**

控制台输入 `__BDS__.inputBound`，如果为 `false` 说明未找到输入框，运行 `__BDS__.dumpInputCandidates()` 并截图反馈。

**Q: 弹窗文字看不清？**

更新到最新版本，已使用 `!important` 强制覆盖 Bilibili 全局样式。

**Q: `/history` 还能用吗？**

可以，`/history` 和 `/his` 效果相同。

## 许可

MIT License
