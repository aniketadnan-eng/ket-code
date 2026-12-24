// ESLint flat config for KetCode.
// - src/ is browser code: ES modules + JSX.
// - electron/, scripts/, bin/ are Node code (.cjs CommonJS, .mjs ES modules).
// - test/ is Node ES modules run by vitest.
// Style rules (quotes/indent/semi) are not enforced: the codebase mixes single and
// double quotes and has its own formatting, so only correctness rules are on.

const nodeGlobals = {
  require: "readonly",
  module: "readonly",
  exports: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  global: "readonly",
  process: "readonly",
  Buffer: "readonly",
  console: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setImmediate: "readonly",
  queueMicrotask: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  AbortController: "readonly",
  AbortSignal: "readonly",
  fetch: "readonly",
  Response: "readonly",
  Request: "readonly",
  Headers: "readonly",
  FormData: "readonly",
  Blob: "readonly",
  File: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  ReadableStream: "readonly",
  WritableStream: "readonly",
  TransformStream: "readonly",
  performance: "readonly",
  WebSocket: "readonly",
  crypto: "readonly",
  structuredClone: "readonly",
  atob: "readonly",
  btoa: "readonly",
  Event: "readonly",
  EventTarget: "readonly",
  CustomEvent: "readonly",
  MessageChannel: "readonly",
  MessagePort: "readonly",
  DOMException: "readonly"
};

const browserGlobals = {
  window: "readonly",
  document: "readonly",
  navigator: "readonly",
  console: "readonly",
  process: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  requestAnimationFrame: "readonly",
  cancelAnimationFrame: "readonly",
  requestIdleCallback: "readonly",
  cancelIdleCallback: "readonly",
  AudioContext: "readonly",
  Audio: "readonly",
  AudioBuffer: "readonly",
  btoa: "readonly",
  atob: "readonly",
  SpeechSynthesisUtterance: "readonly",
  speechSynthesis: "readonly",
  localStorage: "readonly",
  sessionStorage: "readonly",
  location: "readonly",
  history: "readonly",
  fetch: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  AbortController: "readonly",
  AbortSignal: "readonly",
  Response: "readonly",
  Request: "readonly",
  Headers: "readonly",
  FormData: "readonly",
  Blob: "readonly",
  File: "readonly",
  FileReader: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  ReadableStream: "readonly",
  WritableStream: "readonly",
  TransformStream: "readonly",
  performance: "readonly",
  crypto: "readonly",
  structuredClone: "readonly",
  Image: "readonly",
  Worker: "readonly",
  WebSocket: "readonly",
  ResizeObserver: "readonly",
  IntersectionObserver: "readonly",
  MutationObserver: "readonly",
  DOMParser: "readonly",
  XMLSerializer: "readonly",
  CustomEvent: "readonly",
  Event: "readonly",
  EventTarget: "readonly",
  MouseEvent: "readonly",
  KeyboardEvent: "readonly",
  DragEvent: "readonly",
  DOMException: "readonly",
  Node: "readonly",
  HTMLElement: "readonly",
  matchMedia: "readonly",
  getComputedStyle: "readonly",
  alert: "readonly",
  confirm: "readonly",
  prompt: "readonly",
  clipboard: "readonly",
  MediaRecorder: "readonly",
  MediaStream: "readonly",
  OffscreenCanvas: "readonly",
  createImageBitmap: "readonly"
};

const rules = {
  // Warn on genuinely dead bindings, but not on the two idioms this codebase uses
  // deliberately: `{ apiKeyEnc, ...rest } = e` to drop a secret key, and named-but-unused
  // callback params that document a signature ( (_e, payload) => … ).
  "no-unused-vars": ["warn", {
    "args": "after-used",
    "argsIgnorePattern": "^_",
    "caughtErrors": "none",
    "ignoreRestSiblings": true,
    "varsIgnorePattern": "^_",
  }],
  "no-undef": "error"
};

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "release*/**",
      "backups/**",
      "audit/**",
      ".ket/**",
      ".ketcode/**",
      ".tmp/**",
      "eval/tasks/**",
      "eval/results/**"
    ]
  },
  {
    // Browser renderer: ES modules + JSX.
    files: ["src/**/*.{js,mjs,jsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: browserGlobals
    },
    rules
  },
  {
    // Node CommonJS.
    files: ["electron/**/*.cjs", "scripts/**/*.cjs", "bin/**/*.cjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: { ...nodeGlobals, ...browserGlobals }
    },
    rules
  },
  {
    // Node ES modules (tests, scripts, bundled skill templates).
    files: [
      "electron/**/*.mjs",
      "electron/**/*.js",
      "scripts/**/*.mjs",
      "scripts/**/*.js",
      "test/**/*.mjs",
      "test/**/*.js"
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals
    },
    rules
  },
  {
    // Browser code shipped by the UI preview server (scripts/ui-preview.cjs injects it into
    // dist/ui.html): a plain script tag with window globals, not a Node module.
    files: ["scripts/preview-bridge.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...browserGlobals, EventSource: "readonly" }
    },
    rules
  },
  {
    // Browser test bridge loaded by dist/check.html.
    files: ["test/test-bridge.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: browserGlobals
    },
    rules
  }
];
