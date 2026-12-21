import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** App data directory shared by the desktop backend and managed runtime helpers. */
export function appDataDir(): string {
  return (
    process.env.LCSC_APP_DATA?.trim() ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "LCSC-ReviewDesk")
  );
}

/** True when the packaged SEA backend carries the LCSC CLI and runs it in-process. */
export function embeddedCliMode(): boolean {
  return process.env.LCSC_EMBEDDED_CLI === "1";
}

/** App-managed portable Node runtime installed by the dependency setup action. */
export function managedNodeDir(): string {
  return path.join(appDataDir(), "runtime", "node");
}

export function managedNodeExe(): string {
  return path.join(managedNodeDir(), process.platform === "win32" ? "node.exe" : "bin/node");
}

/** Node executable for the repository CLI: env override, then app-managed runtime, then PATH. */
export function resolveNodeBin(): string {
  const envBin = process.env.LCSC_NODE_BIN?.trim();
  if (envBin) return envBin;
  const managed = managedNodeExe();
  if (fs.existsSync(managed)) return managed;
  return "node";
}

export function findBrowserExecutable(): string | null {
  const override = process.env.LCSC_BROWSER_PATH?.trim();
  if (override && fs.existsSync(override)) return override;
  if (process.platform !== "win32") return null;
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = [
    pf86 ? path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    pf ? path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    local ? path.join(local, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    pf ? path.join(pf, "Google", "Chrome", "Application", "chrome.exe") : "",
    pf86 ? path.join(pf86, "Google", "Chrome", "Application", "chrome.exe") : "",
    local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}
