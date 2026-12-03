#!/usr/bin/env node
// Real renderer components and Chromium interaction; only host APIs are fixtures.
// The page is served over loopback so the probe runs in a real http origin.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps/desktop");
const dependencyRoot = process.env.E2E_DEPENDENCY_ROOT || root;
const require = createRequire(join(dependencyRoot, "packages/agent-runtime/package.json"));
const cache = join(root, ".cache/browser-live-pages-manager");
await mkdir(cache, { recursive: true });
const temp = await mkdtemp(join(cache, "run-"));
await require("esbuild").build({
  entryPoints: [join(root, "scripts/e2e/browser-live-pages-manager.tsx")],
  outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "iife",
  loader: { ".css": "empty" }, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  alias: { react: join(desktop, "node_modules/react"), "react-dom": join(desktop, "node_modules/react-dom") },
  nodePaths: [join(desktop, "node_modules")],
});
await writeFile(join(temp, "index.html"), '<!doctype html><html><body><script src="renderer.js"></script></body></html>');
await writeFile(join(temp, "main.cjs"), `
const {app,BrowserWindow}=require('electron');
const {createServer}=require('node:http');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
app.setPath('userData',join(__dirname,'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
  const files={'/':'index.html','/renderer.js':'renderer.js'};
  const server=createServer((request,response)=>{
    const name=files[request.url];
    if(!name){response.statusCode=404;response.end();return;}
    response.setHeader('Content-Type', name.endsWith('.js')?'text/javascript':'text/html');
    response.end(readFileSync(join(__dirname,name)));
  });
  await new Promise((resolve)=>server.listen(0,'127.0.0.1',resolve));
  const {port}=server.address();
  let win;
  try {
    win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,sandbox:true,contextIsolation:true}});
    await win.loadURL('http://127.0.0.1:'+port+'/');
    console.log(await win.webContents.executeJavaScript('globalThis.browserLivePagesProbe()'));
    app.exit(0);
  } catch(error) { console.error(error); app.exit(1); }
  finally { server.close(); if (win && !win.isDestroyed()) win.destroy(); }
});`);
const result = spawnSync(resolveElectronBinary(dependencyRoot).electronBinary, [join(temp, "main.cjs")], {
  stdio: "inherit",
  timeout: 45_000,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
