import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
    // Las pruebas de integración usan una base SQLite temporal compartida.
    fileParallelism: false,
    globals: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(root, "src"),
      /*
       * `server-only` existe para que Next tumbe la compilación si un módulo
       * de servidor acaba en el navegador. Fuera de Next no hay navegador al
       * que proteger, y sin este doble ningún módulo marcado así se podría
       * probar suelto.
       */
      "server-only": path.resolve(root, "tests/stubs/server-only.ts"),
    },
  },
});
