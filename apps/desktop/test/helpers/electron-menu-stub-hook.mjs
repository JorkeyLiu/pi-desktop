/**
 * Resolve the bare `electron` specifier to the menu stub so the production
 * application-menu module can be imported by `node --test` outside Electron.
 *
 * Register next to `ts-import-hooks.mjs`:
 *   register(pathToFileURL(join(here, "helpers/electron-menu-stub-hook.mjs")));
 */
const stub = new URL("./electron-menu-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === "electron") {
    return { url: stub, shortCircuit: true };
  }
  return next(specifier, context);
}
