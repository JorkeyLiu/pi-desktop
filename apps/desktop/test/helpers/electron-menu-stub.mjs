/**
 * Minimal Electron surface for importing the production menu module under
 * `node --test`. `buildApplicationMenuTemplate` is pure: it only needs `Menu`
 * to exist at import time, never to be called.
 */
export const Menu = {
  setApplicationMenu() {},
  buildFromTemplate: (template) => template,
};
