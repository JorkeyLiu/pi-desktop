import { build } from "esbuild";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDir = join(packageRoot, "dist-bundle");

export const SIDECAR_ENTRY_MAX_BYTES = 500 * 1024;

// Distinct physical undici package roots in an esbuild metafile. pnpm
// lays packages out as node_modules/.pnpm/<name>@<version>/node_modules/
// <name>/, so the versioned segment identifies the physical copy; a flat
// node_modules layout contributes the unversioned root instead.
export function undiciPackageRoots(metafile) {
  const roots = new Set();
  for (const output of Object.values(metafile?.outputs ?? {})) {
    for (const input of Object.keys(output?.inputs ?? {})) {
      const path = input.replaceAll("\\", "/");
      const versioned = /(?:^|\/)node_modules\/\.pnpm\/(undici@[^/]+)\/node_modules\/undici(?:\/|$)/.exec(path);
      if (versioned) {
        roots.add(versioned[1]);
      } else if (/(?:^|\/)node_modules\/undici(?:\/|$)/.test(path)) {
        roots.add("undici");
      }
    }
  }
  return [...roots].sort();
}

// Exactly one physical undici copy must serve both the sidecar's proxy
// dispatcher and the Pi packages; a second copy (a direct pin drifted
// from the copy the Pi packages resolve) would own a second dispatcher
// pool, and zero copies means undici was externalized out of the bundle.
export function assertSingleUndiciCopy(metafile) {
  const roots = undiciPackageRoots(metafile);
  if (roots.length !== 1) {
    throw new Error(
      `bundle must contain exactly one undici copy; found ${roots.length} (${roots.join(", ") || "none"}); ` +
        "align the direct undici pin with the copy the Pi packages resolve so esbuild shares one",
    );
  }
}

export async function assertBundleContracts(directory, metafile) {
  const entry = await readFile(join(directory, "sidecar.js"));
  if (entry.byteLength >= SIDECAR_ENTRY_MAX_BYTES) {
    throw new Error(
      `sidecar entry is ${entry.byteLength} bytes, at or over the ${SIDECAR_ENTRY_MAX_BYTES}-byte budget; ` +
        "keep heavy optional code behind dynamic imports so it lands in chunks",
    );
  }
  assertSingleUndiciCopy(metafile);
}

const resizeWorkerBanner = [
  "import { createRequire as __piCreateRequire } from 'node:module';",
  "import { fileURLToPath as __piFileURLToPath } from 'node:url';",
  "import { dirname as __piDirname } from 'node:path';",
  "const require = __piCreateRequire(import.meta.url);",
  "const __dirname = __piDirname(__piFileURLToPath(import.meta.url));",
].join(" ");
const banner = "import { createRequire as __piCreateRequire } from 'node:module'; const require = __piCreateRequire(import.meta.url);";

async function bundleImageResizeAssets(directory) {
  const codingAgentEntry = fileURLToPath(
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  );
  const codingAgentRequire = createRequire(codingAgentEntry);
  const photonEntry = codingAgentRequire.resolve("@silvia-odwyer/photon-node");
  const chunksDirectory = join(directory, "chunks");
  await mkdir(chunksDirectory, { recursive: true });
  await build({
    entryPoints: [join(dirname(codingAgentEntry), "utils/image-resize-worker.js")],
    bundle: true,
    platform: "node",
    format: "esm",
    minify: true,
    outfile: join(chunksDirectory, "image-resize-worker.js"),
    banner: { js: resizeWorkerBanner },
  });
  await copyFile(
    join(dirname(photonEntry), "photon_rs_bg.wasm"),
    join(chunksDirectory, "photon_rs_bg.wasm"),
  );
}

export async function writeBundlePackageManifest(directory) {
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify({ type: "module" }, null, 2)}\n`,
  );
}

export async function bundleAgentRuntime(outputDir = join(packageRoot, "dist-bundle")) {
  await mkdir(dirname(outputDir), { recursive: true });
  const stagingDir = await mkdtemp(join(dirname(outputDir), ".dist-bundle-stage-"));
  const backupDir = join(dirname(outputDir), `.dist-bundle-backup-${randomUUID()}`);
  let previousOutputMoved = false;

  try {
    const result = await build({
      entryPoints: [join(packageRoot, "src/sidecar.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      minify: true,
      splitting: true,
      outdir: stagingDir,
      entryNames: "sidecar",
      chunkNames: "chunks/[name]-[hash]",
      define: { PI_BUNDLED_NODE: "true" },
      banner: { js: banner },
      metafile: true,
    });

    await bundleImageResizeAssets(stagingDir);
    await assertBundleContracts(stagingDir, result.metafile);
    await writeBundlePackageManifest(stagingDir);

    try {
      await rename(outputDir, backupDir);
      previousOutputMoved = true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        // A first build has no previous output to preserve.
      } else {
        throw error;
      }
    }

    try {
      await rename(stagingDir, outputDir);
    } catch (error) {
      if (previousOutputMoved) {
        try {
          await rename(backupDir, outputDir);
          previousOutputMoved = false;
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            "Could not install the new sidecar bundle or restore the previous bundle",
          );
        }
      }
      throw error;
    }

    if (previousOutputMoved) {
      await rm(backupDir, { recursive: true });
      previousOutputMoved = false;
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
    if (!previousOutputMoved) await rm(backupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await bundleAgentRuntime();
}
