import js from "@eslint/js";

export default [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2015,
      sourceType: "script",
      globals: {
        GM_getValue: "readonly",
        GM_setValue: "readonly",
        console: "readonly",
        window: "readonly",
        document: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        InputEvent: "readonly",
        Event: "readonly",
        requestAnimationFrame: "readonly",
        MutationObserver: "readonly",
        location: "readonly",
        navigator: "readonly",
        Node: "readonly",
        HTMLElement: "readonly",
        HTMLInputElement: "readonly",
        HTMLTextAreaElement: "readonly",
        Element: "readonly",
        NodeList: "readonly",
        ShadowRoot: "readonly",
      },
    },
  },
  {
    files: ["bilibili-live-danmaku-shell.user.js"],
    rules: {
      "no-unused-vars": "warn",
      "no-redeclare": "warn",
    },
  },
];
