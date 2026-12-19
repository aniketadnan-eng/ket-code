export default [
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        window: "readonly",
        document: "readonly",
        navigator: "readonly",
        console: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        requestAnimationFrame: "readonly",
        cancelAnimationFrame: "readonly",
        AudioContext: "readonly",
        btoa: "readonly",
        SpeechSynthesisUtterance: "readonly"
      }
    },
    rules: {
      "no-unused-vars": "warn",
      "no-undef": "error",
      indent: ["error", 2],
      quotes: ["error", "double"],
      semi: ["error", "always"]
    }
  },
  { ignores: ["node_modules/**", "dist/**"] }
];