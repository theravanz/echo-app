// Shared Node test setup: резолвит `@/`-алиасы и подменяет нативные/сетевые
// зависимости (Tauri IPC, Supabase, SQLCipher-кэш) на управляемые заглушки.
// Запуск: node --test tests/*.test.mjs (Node 22.18+/26 со stripping TS).
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");

function stub(name) {
  return pathToFileURL(path.join(root, "tests/stubs", name)).href;
}

export function installTestStubs(options = {}) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (options.stubs && Object.prototype.hasOwnProperty.call(options.stubs, specifier)) {
        return { url: stub(options.stubs[specifier]), shortCircuit: true };
      }
      if (options.fakeReact && specifier === "react") {
        return { url: stub("react.mjs"), shortCircuit: true };
      }
      if (specifier === "@tauri-apps/api/core") {
        return { url: stub("tauri-core.mjs"), shortCircuit: true };
      }
      if (specifier === "@/lib/supabase") {
        return { url: stub("supabase.mjs"), shortCircuit: true };
      }
      if (specifier === "@/hooks/echo/use-secure-media") {
        return { url: stub("use-secure-media.mjs"), shortCircuit: true };
      }
      if (
        specifier === "./chat-cache" &&
        typeof context.parentURL === "string" &&
        (options.stubChatCache ||
          context.parentURL.endsWith("/hooks/echo/use-secure-media.ts") ||
          context.parentURL.endsWith("/hooks/echo/profile-cache.ts"))
      ) {
        return { url: stub("chat-cache.mjs"), shortCircuit: true };
      }
      if (options.stubChatCache && specifier === "@/hooks/echo/chat-cache") {
        return { url: stub("chat-cache.mjs"), shortCircuit: true };
      }
      if (specifier.startsWith("@/")) {
        const rel = specifier.slice(2);
        const file = rel.endsWith(".ts") ? rel : `${rel}.ts`;
        return { url: pathToFileURL(path.join(root, file)).href, shortCircuit: true };
      }
      // Extensionless relative imports (как в Next/TS): Node ESM сам их не
      // резолвит, поэтому пробуем .ts/.tsx/.js/.mjs рядом с импортирующим файлом.
      if (
        specifier.startsWith(".") &&
        typeof context.parentURL === "string" &&
        context.parentURL.startsWith("file:")
      ) {
        const base = path.resolve(
          path.dirname(fileURLToPath(context.parentURL)),
          specifier,
        );
        for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
          if (fs.existsSync(base + ext)) {
            return { url: pathToFileURL(base + ext).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
