import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKSPACE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

let registered = false;

/**
 * Registers synchronous Node 25 ESM resolve hooks so `/tools/geo` scripts can
 * dynamically import `/src/geodata` and `/src/engine` (which use extensionless
 * TypeScript imports and `@contracts/*`/`@src/*` aliases in Vite/Vitest).
 */
export function registerTsModuleHooks(): void {
  if (registered) return;
  registered = true;

  registerHooks({
    resolve(specifier, ctx, next) {
      let candidateBase: string | null = null;
      if (specifier.startsWith('@contracts/')) {
        candidateBase = path.join(WORKSPACE_ROOT, 'contracts', specifier.slice('@contracts/'.length));
      } else if (specifier.startsWith('@src/')) {
        candidateBase = path.join(WORKSPACE_ROOT, 'src', specifier.slice('@src/'.length));
      } else if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        ctx.parentURL?.startsWith('file:')
      ) {
        candidateBase = path.resolve(
          path.dirname(fileURLToPath(ctx.parentURL)),
          specifier,
        );
      }

      if (candidateBase) {
        for (const suffix of ['.ts', '/index.ts', '.js']) {
          const full = candidateBase + suffix;
          if (fs.existsSync(full)) {
            return { url: pathToFileURL(full).href, shortCircuit: true };
          }
        }
      }
      return next(specifier, ctx);
    },
  });
}

registerTsModuleHooks();
