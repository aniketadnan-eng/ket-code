// Vitest collection config (V5.14.9).
// Only test/ is collected. Local snapshot/backup folders (.ket-safestate, .ket-patch*,
// any *-backup dir) are excluded on purpose: a copied *.test.mjs inside a snapshot used
// to be discovered and fail the run, which made real results impossible to read.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.{test,spec}.{mjs,js,cjs}"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/release*/**",
      "**/.ket*/**",
      "**/*-backup/**",
      "**/ketcode-backups/**",
    ],
    setupFiles: ["./test/setup-git.cjs"],
  },
});
