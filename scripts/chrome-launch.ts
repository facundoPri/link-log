/**
 * The command that opens a browser for scripts/chrome.ts. On macOS a browser inside an .app bundle is opened with
 * `open -g -n -a`, so its window appears in the background and does not take focus from whoever is working.
 */
export function launchCommand(exe: string, args: string[], platform: string = process.platform): string[] {
  const bundle = platform === "darwin" ? /^(.*?\.app)\/Contents\/MacOS\//.exec(exe)?.[1] : undefined;
  return bundle ? ["open", "-g", "-n", "-a", bundle, "--args", ...args] : [exe, ...args];
}
