import { defineConfig } from "vite-plus";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { controllersPlugin } from "./src/plugins/controllers-plugin.ts";

export default defineConfig({
  plugins: [controllersPlugin()],
  build: {
    ssr: true,
    rolldownOptions: {
      input: "src/index.ts",
      external: ["snappy", "@napi-rs/snappy"],
    },
  },
  optimizeDeps: {
    exclude: ["snappy", "@napi-rs/snappy"],
  },
  fmt: {
    printWidth: 120,
    ignorePatterns: [
      "farm/client/**",
      ".build/**",
      "**/*.yml",
      "**/*.yaml",
      "**/*.md",
      "**/*.json",
      ".all-contributorsrc",
    ],
  },
  staged: {
    "*": "vp check --fix",
  },
  resolve: {
    alias: {
      "@": resolve(fileURLToPath(new URL(".", import.meta.url)), "./src"),
    },
  },
  pack: {
    entry: ["src/**/*.ts", "src/**/*.js", "!src/**/*.test.ts", "!src/**/*.spec.ts"],
    platform: "node",
    unbundle: true,
    fixedExtension: false,
    outDir: "dist",
    sourcemap: true,
    plugins: [controllersPlugin()],
    copy: [
      {
        from: ["src/services/bed-check/vision-analyzer.py", "src/services/bed-check/BAMBUDDY-*"],
        to: "dist/services/bed-check",
      },
      { from: "src/services/change-log/change-log.seed.json", to: "dist/services/change-log" },
    ],
    onSuccess: process.env.START_SERVER === "true" ? "node --enable-source-maps dist/index.js" : undefined,
  },
  ssr: {
    external: ["snappy", "@napi-rs/snappy"],
  },
  test: {
    globals: true,
    environment: "node",
    testTimeout: 5000,
    silent: false,
    reporters: ["verbose"],
    setupFiles: ["./test/setup-after-env.ts"],
    globalSetup: "./test/setup-global.ts",
    coverage: {
      provider: "v8",
      reporter: ["clover", "json", "lcov", "text"],
      include: ["src/**/*.ts"],
      exclude: ["**/node_modules/**", "test/**", "coverage/**", "docker/**", "media/**", "setups/**"],
    },
    // Dashboard overlay specs run against the pinned Vue client via farm/build-client.mjs --test.
    exclude: ["farm/client/test/**", "**/.build/**", "**/node_modules/**", "**/dist/**", "**/coverage/**", "setups/**"],
  },
});
