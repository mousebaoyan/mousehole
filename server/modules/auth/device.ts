// "QQ 浏览器 · Android" from a User-Agent: enough for the person confirming a login code to
// notice a device that isn't theirs. Order matters: in-app browsers also claim Safari or Chrome.
const BROWSERS: [RegExp, string][] = [
  [/MicroMessenger/, "微信"],
  [/\bQQ\//, "手机 QQ"],
  [/QQBrowser/, "QQ 浏览器"],
  [/Edg(A|iOS)?\//, "Edge"],
  [/Firefox|FxiOS/, "Firefox"],
  [/Chrome|CriOS/, "Chrome"],
  [/Safari/, "Safari"],
];

const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad|iPod/, "iOS"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Mac OS X|Macintosh/, "macOS"],
  [/Linux/, "Linux"],
];

// The phone app says which phone it is on, "Mousepocket/1.2 (Android 16; Xiaomi 17)"; pages it opens
// say so after the browser's own.
const APP = /\bMousepocket\/\S+ \(Android [^;]+; ([^)]+)\)/;

export function isApp(userAgent: string | undefined) {
  return userAgent !== undefined && APP.test(userAgent);
}

// Whether a request says itself that no person makes it: an AI assistant's browser signs what it
// asks for (Web Bot Auth), and a script goes by a name no browser has.
export function saysAgent(userAgent: string | undefined, signedBy: string | undefined) {
  if (signedBy !== undefined) return true;
  return !isApp(userAgent) && !/^Mozilla\/5\.0 (?!.*Headless)/.test(userAgent ?? "");
}

export function deviceSummary(userAgent: string) {
  const app = APP.exec(userAgent);
  if (app) return `鼠兜 · ${app[1]}`;
  const browser = BROWSERS.find(([re]) => re.test(userAgent))?.[1] ?? "未知浏览器";
  const system = SYSTEMS.find(([re]) => re.test(userAgent))?.[1] ?? "未知系统";
  return `${browser} · ${system}`;
}
