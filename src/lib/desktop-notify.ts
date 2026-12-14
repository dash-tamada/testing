import { execFile } from "node:child_process";

/**
 * A notification on the desktop of the PC running TestPilot. Windows: a toast
 * (clicking it opens `url`); macOS: Notification Center; Linux: notify-send.
 * Off with TESTPILOT_DESKTOP_NOTIFY=off. Never throws.
 */
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function desktopNotify(title: string, body: string, url?: string): Promise<boolean> {
  if (process.env.TESTPILOT_DESKTOP_NOTIFY === "off") return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (err: unknown) => resolve(!err);
    try {
      if (process.platform === "win32") {
        const link = url && /^https?:\/\//.test(url) ? url : "";
        const toast =
          `<toast${link ? ` activationType="protocol" launch="${xml(link)}"` : ""}>` +
          `<visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual>` +
          (link ? `<actions><action content="Review" activationType="protocol" arguments="${xml(link)}"/></actions>` : "") +
          `</toast>`;
        // XML goes in through an env var: nothing user-controlled is ever parsed as PowerShell.
        const ps = [
          "$ErrorActionPreference='Stop'",
          "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
          "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
          "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
          "$x.LoadXml($env:TP_TOAST)",
          "$t = [Windows.UI.Notifications.ToastNotification]::new($x)",
          "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)",
        ].join("; ");
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], { env: { ...process.env, TP_TOAST: toast }, timeout: 20_000, windowsHide: true }, done);
      } else if (process.platform === "darwin") {
        execFile("osascript", ["-e", "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run", title, body], { timeout: 10_000 }, done);
      } else {
        execFile("notify-send", [title, body], { timeout: 10_000 }, done);
      }
    } catch (e) {
      done(e);
    }
  });
}
