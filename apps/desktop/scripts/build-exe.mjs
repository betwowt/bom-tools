/**
 * Build the standalone Windows executable:
 *   1. dist/ + server/main.ts + control engine -> Node SEA backend executable (embedded as bytes)
 *   2. Tauri 2 + WebView2 native desktop shell (decorations:false, custom in-app titlebar) -> single exe
 *
 * Usage (from apps/desktop): npm run build:exe
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(appDir, "dist");
const buildDir = path.join(appDir, ".build");
const releaseArg = process.argv.indexOf("--release-id");
const releaseId = releaseArg >= 0 ? process.argv[releaseArg + 1] : undefined;
if (releaseArg >= 0 && (!releaseId || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(releaseId))) {
  throw Error("--release-id 需要小写英文或数字开头，只可包含小写英文、数字、短横线和下划线");
}
const releaseDir = path.join(appDir, "release", releaseId ? "import-matching-" + releaseId :
  process.argv.includes("--side-by-side") ? "import-matching-v2" : "");
if (releaseId && fs.existsSync(releaseDir)) throw Error("保留已有版本，请指定新的 --release-id");
const backendDir = path.join(appDir, "backend");
const backendExe = path.join(backendDir, "lcsc-review-server.exe");
const tauriDir = path.join(appDir, "src-tauri");
const tauriExe = path.join(tauriDir, "target", "release", "lcsc-review-desk.exe");
const exePath = path.join(releaseDir, "BOM tools.exe");
const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function collectDistAssets() {
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error("dist/index.html 不存在，请先运行 npm run build");
  }
  const assets = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = "/" + path.relative(distDir, full).split(path.sep).join("/");
      const ext = path.extname(entry.name).toLowerCase();
      const contentType = CONTENT_TYPES[ext];
      if (!contentType) throw new Error(`未配置 Content-Type 的静态资源：${rel}`);
      assets[rel] = { contentType, body: fs.readFileSync(full, "utf8") };
    }
  };
  walk(distDir);
  return assets;
}

function patchPeSubsystem(file, subsystem) {
  const fd = fs.openSync(file, "r+");
  try {
    const dos = Buffer.alloc(0x40);
    fs.readSync(fd, dos, 0, dos.length, 0);
    if (dos.readUInt16LE(0) !== 0x5a4d) throw new Error("不是有效的 PE 文件（缺少 MZ 头）");
    const peOffset = dos.readUInt32LE(0x3c);
    const signature = Buffer.alloc(4);
    fs.readSync(fd, signature, 0, 4, peOffset);
    if (signature.toString("ascii") !== "PE\0\0") throw new Error("不是有效的 PE 文件（缺少 PE 签名）");
    const subsystemOffset = peOffset + 24 + 68;
    const current = Buffer.alloc(2);
    fs.readSync(fd, current, 0, 2, subsystemOffset);
    const next = Buffer.alloc(2);
    next.writeUInt16LE(subsystem, 0);
    fs.writeSync(fd, next, 0, 2, subsystemOffset);
    return current.readUInt16LE(0);
  } finally {
    fs.closeSync(fd);
  }
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
  } catch (err) {
    const detail = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`命令失败：${command} ${args.join(" ")}\n${detail || err.message}`);
  }
}

async function main() {
  const assets = collectDistAssets();
  // The three generated build files are overwritten below. Preserve other
  // files in .build, including any previous executable still in use.
  fs.mkdirSync(buildDir, { recursive: true });

  const playwrightDir = path.resolve(appDir, "../../node_modules/playwright-core");
  const playwrightPackage = fs.readFileSync(path.join(playwrightDir, "package.json"), "utf8");
  const playwrightBrowsers = fs.readFileSync(path.join(playwrightDir, "browsers.json"), "utf8");
  const playwrightSeaPlugin = {
    name: "playwright-sea-runtime",
    setup(pluginBuild) {
      // Node SEA's injected script can only require built-in modules, so Playwright's
      // dynamic requires of package.json / browsers.json must be replaced with bundled JSON.
      pluginBuild.onLoad({ filter: /playwright-core[\\/]lib[\\/]coreBundle\.js$/ }, (args) => {
        let source = fs.readFileSync(args.path, "utf8");
        source = source
          .replace(
            'require(import_path8.default.join(packageRoot, "package.json"))',
            "__LCSC_PW_PACKAGE_JSON",
          )
          .replace(
            'require(import_path19.default.join(linkTarget, "browsers.json"))',
            "__LCSC_PW_BROWSERS_JSON",
          )
          .replace(
            'require(import_path19.default.join(packageRoot, "browsers.json"))',
            "__LCSC_PW_BROWSERS_JSON",
          )
          .replace(
            'require(import_path56.default.join(browser.referenceDir, "package.json"))',
            "__LCSC_PW_PACKAGE_JSON",
          );
        source = `const __LCSC_PW_PACKAGE_JSON = (${playwrightPackage});\nconst __LCSC_PW_BROWSERS_JSON = (${playwrightBrowsers});\n${source}`;
        return { contents: source, loader: "js" };
      });
    },
  };

  const embeddedAssetsPlugin = {
    name: "embedded-assets",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:embedded-assets$/ }, () => ({
        path: "embedded-assets",
        namespace: "embedded",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "embedded" }, () => ({
        contents: `export default ${JSON.stringify(assets)};`,
        loader: "js",
      }));
    },
  };

  const serverOut = path.join(buildDir, "server.cjs");
  await build({
    entryPoints: [path.join(appDir, "server", "main.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: serverOut,
    logLevel: "warning",
    plugins: [embeddedAssetsPlugin, playwrightSeaPlugin],
  });

  const seaConfigPath = path.join(buildDir, "sea-config.json");
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: ".build/server.cjs",
        output: ".build/sea-prep.blob",
        disableExperimentalSEAWarning: true,
      },
      null,
      2,
    ),
  );
  run(process.execPath, ["--experimental-sea-config", ".build/sea-config.json"], { cwd: appDir });

  fs.mkdirSync(backendDir, { recursive: true });
  fs.rmSync(backendExe, { force: true });
  fs.copyFileSync(process.execPath, backendExe);

  const postjectCli = path.join(appDir, "node_modules", "postject", "dist", "cli.js");
  if (!fs.existsSync(postjectCli)) throw new Error("缺少 postject，请先运行 npm install");
  run(
    process.execPath,
    [
      postjectCli,
      backendExe,
      "NODE_SEA_BLOB",
      path.join(buildDir, "sea-prep.blob"),
      "--sentinel-fuse",
      SENTINEL_FUSE,
    ],
    { cwd: appDir },
  );
  patchPeSubsystem(backendExe, 2);
  console.log(`built backend ${backendExe} (${(fs.statSync(backendExe).size / 1024 / 1024).toFixed(1)} MB)`);

  // Build the Tauri 2 native WebView2 shell; backend exe is embedded via include_bytes!.
  run("cargo", ["build", "--release"], { cwd: tauriDir });
  if (!fs.existsSync(tauriExe)) throw new Error(`Tauri 输出缺失：${tauriExe}`);
  if (releaseId) {
    fs.mkdirSync(path.dirname(releaseDir), { recursive: true });
    fs.mkdirSync(releaseDir);
    fs.copyFileSync(tauriExe, exePath, fs.constants.COPYFILE_EXCL);
  } else {
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.rmSync(exePath, { force: true });
    fs.copyFileSync(tauriExe, exePath);
  }
  const size = fs.statSync(exePath).size;
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(exePath)).digest("hex");
  console.log(`built ${exePath}`);
  console.log(`size ${(size / 1024 / 1024).toFixed(1)} MB · Tauri 2 + WebView2 · sha256 ${sha256}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
