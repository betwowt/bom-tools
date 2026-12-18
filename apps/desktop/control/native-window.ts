/**
 * Legacy optional window bridge for browser-launched mode.
 *
 * The packaged desktop shell is Tauri + WebView2 (see src-tauri) and uses the
 * native Tauri window API from the UI for drag/minimize/maximize/close. This
 * helper only remains for browser/dev compatibility when window.__TAURI__ is
 * unavailable.
 */
import { spawn } from "node:child_process";

export const APP_WINDOW_TITLE = "BOM tools";
export type NativeWindowAction = "minimize" | "toggle-max" | "close" | "drag";

interface PsResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runPowerShell(script: string, envExtra: Record<string, string> = {}, detached = false): Promise<PsResult> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({ code: 1, stdout: "", stderr: "桌面窗口控制仅支持 Windows" });
      return;
    }
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    let child;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        {
          env: { ...process.env, ...envExtra },
          windowsHide: true,
          detached,
          stdio: detached ? "ignore" : ["ignore", "pipe", "pipe"],
        },
      );
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (detached) {
      child.unref();
      resolve({ code: 0, stdout: "", stderr: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => resolve({ code: 1, stdout, stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const CONTROL_SCRIPT = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class LcscWindowControl {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ReleaseCapture();
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  public static IntPtr FindWindowByTitle(string titlePrefix) {
    IntPtr result = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      if (!sb.ToString().StartsWith(titlePrefix, StringComparison.Ordinal)) return true;
      result = h;
      return false;
    }, IntPtr.Zero);
    return result;
  }
}
"@
$hwnd = [LcscWindowControl]::FindWindowByTitle($env:LCSC_WINDOW_TITLE)
if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'notfound'; exit 2 }
$action = $env:LCSC_WINDOW_ACTION
if ($action -eq 'minimize') {
  [LcscWindowControl]::ShowWindow($hwnd, 6) | Out-Null
} elseif ($action -eq 'toggle-max') {
  if ([LcscWindowControl]::IsZoomed($hwnd)) { [LcscWindowControl]::ShowWindow($hwnd, 9) | Out-Null }
  else { [LcscWindowControl]::ShowWindow($hwnd, 3) | Out-Null }
} elseif ($action -eq 'close') {
  [LcscWindowControl]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
} elseif ($action -eq 'drag') {
  [LcscWindowControl]::ReleaseCapture() | Out-Null
  [LcscWindowControl]::SendMessage($hwnd, 0x00A1, [IntPtr]2, [IntPtr]::Zero) | Out-Null
} else {
  Write-Output 'bad-action'
  exit 3
}
exit 0
`;

export async function controlAppWindow(action: NativeWindowAction): Promise<{ ok: boolean; message?: string }> {
  if (process.platform !== "win32") {
    return { ok: false, message: "仅 Windows 支持窗口控制" };
  }
  const env = { LCSC_WINDOW_TITLE: APP_WINDOW_TITLE, LCSC_WINDOW_ACTION: action };
  if (action === "drag") {
    await runPowerShell(CONTROL_SCRIPT, env, true);
    return { ok: true };
  }
  const result = await runPowerShell(CONTROL_SCRIPT, env);
  if (result.code === 0) return { ok: true };
  if (result.stdout.includes("notfound")) {
    return { ok: false, message: "未找到桌面应用窗口（普通浏览器标签页模式下无法控制窗口）" };
  }
  return { ok: false, message: `窗口操作失败：${(result.stderr || result.stdout).trim().slice(0, 160) || `exit ${result.code}`}` };
}
