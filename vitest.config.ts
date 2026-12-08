import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // 테스트는 빌드 없이 소스를 본다.
    alias: {
      "@codeagent/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@codeagent/eval": fileURLToPath(new URL("./packages/eval/src/index.ts", import.meta.url)),
      "@codeagent/gateway": fileURLToPath(new URL("./packages/gateway/src/index.ts", import.meta.url)),
      "@codeagent/protocol": fileURLToPath(new URL("./packages/protocol/src/index.ts", import.meta.url)),
      "@codeagent/server": fileURLToPath(new URL("./packages/server/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
  },
});
