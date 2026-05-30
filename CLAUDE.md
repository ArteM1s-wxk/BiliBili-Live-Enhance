# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Bilibili Live Danmaku Shell — a Tampermonkey userscript that adds shell-like history navigation and quick editing to Bilibili live room danmaku input boxes.

Single vanilla JS file (`bilibili-live-danmaku-shell.user.js`), no build tools, no dependencies.

## Architecture

- **Document-level event delegation**: `document.addEventListener('keydown', handler, true)` in capturing phase. Checks `document.activeElement` to decide whether to intercept. Does NOT bind to specific input elements — this is critical for compatibility across Bilibili's different live room frameworks (classic React, EVA, future versions).
- **Tampermonkey sandbox**: Uses `@grant GM_getValue` and `@grant GM_setValue` (synchronous API). No `unsafeWindow`, no `GM_xmlhttpRequest`.
- **Heuristic input scoring**: `findDanmakuInput()` and `dumpInputCandidates()` search all textarea/input/contenteditable elements (including Shadow DOM and iframes), score by placeholder text, position, ancestor classes, etc. Used only for diagnostics (`/debug` command, `__BDS__` API), NOT for event handling.

## Constraints

- **Never** auto-send danmaku, call Bilibili APIs, read cookies, or bypass platform restrictions (rate limits, mute, banned words).
- Only use `GM_getValue`/`GM_setValue` permissions. Do NOT add `GM_xmlhttpRequest` or other grants.
- Match only `https://live.bilibili.com/*`. Do not widen the `@match` directive.
- CSS must use `setProperty(name, value, 'important')` to override Bilibili's global stylesheets.

## Testing

- **Test page**: Open `test.html` in a browser. Click "运行全部测试" to run all 8 scenarios, or test individually. The page polyfills `GM_getValue`/`GM_setValue` with `localStorage`.
- **Live test**: Install the `.user.js` in Tampermonkey, visit any `live.bilibili.com` room, verify the "Danmaku Shell 已就绪" toast appears, then test arrow keys and commands. For troubleshooting, call `__BDS__.dumpInputCandidates()` in the browser console.

## Git

- `.gitignore` excludes `PROJECT_SPEC.md`, `test.html`, and `CLAUDE.local.md`.
- Commit messages are in Chinese, descriptive.
- `git push` to `origin main`. No CI/CD, no PR conventions.

## Files

| File | Purpose |
|---|---|
| `bilibili-live-danmaku-shell.user.js` | The userscript (tracked) |
| `test.html` | Local test harness (gitignored) |
| `PROJECT_SPEC.md` | Full feature spec and acceptance criteria (gitignored) |
| `README.md` | User-facing documentation (tracked) |
| `.claude/skills/test-danmaku-shell/` | Project skill: 8-scenario acceptance test guide |
| `CLAUDE.local.md` | Personal Claude preferences (gitignored) |
