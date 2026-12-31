import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

type Session = {
  root: string;
  binary: string;
  profile: string;
  server: string;
  pid: number;
  extension: string;
  builtAt: string;
  sourceHash: string;
  hashes: Record<string, string>;
};

export function serverName(root: string) {
  return `linklog-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
}

export function ownsProcess(session: Session, command: string) {
  const flag = (value: string) =>
    command.includes(value + " ") || command.endsWith(value);
  return (
    command.startsWith(session.binary + " ") &&
    flag(`--user-data-dir=${session.profile}`) &&
    flag(`--ego-server-name=${session.server}`)
  );
}

export function parseSession(value: unknown, root: string): Session {
  if (
    !value ||
    typeof value !== "object" ||
    !("root" in value) ||
    value.root !== root ||
    !("binary" in value) ||
    typeof value.binary !== "string" ||
    !("profile" in value) ||
    value.profile !== join(root, ".cache/ego-extension/profile") ||
    !("server" in value) ||
    value.server !== serverName(root) ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 1 ||
    !("extension" in value) ||
    value.extension !== join(root, "apps/extension/dist") ||
    !("builtAt" in value) ||
    typeof value.builtAt !== "string" ||
    !("sourceHash" in value) ||
    typeof value.sourceHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.sourceHash) ||
    !("hashes" in value) ||
    !value.hashes ||
    typeof value.hashes !== "object"
  ) {
    throw new Error(
      "Invalid Ego session receipt. Refusing to stop or remove resources.",
    );
  }
  const hashes: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value.hashes)) {
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
      throw new Error("Invalid build hash.");
    hashes[key] = hash;
  }
  return {
    root,
    binary: value.binary,
    profile: value.profile,
    server: value.server,
    pid: value.pid,
    extension: value.extension,
    builtAt: value.builtAt,
    sourceHash: value.sourceHash,
    hashes,
  };
}

async function command(
  argv: string[],
  cwd: string,
  options: { combineOutput?: boolean } = {},
) {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(`${argv[0]} failed (${code}): ${stderr || stdout}`);
  return (options.combineOutput ? `${stdout}\n${stderr}` : stdout).trim();
}

async function sourceHash(root: string) {
  const hash = createHash("sha256");
  for (const directory of [
    "apps/extension/src",
    "packages/browser-protocol/src",
  ]) {
    hash.update(JSON.stringify(await buildHashes(join(root, directory))));
  }
  for (const file of [
    "apps/extension/scripts/build.ts",
    "scripts/ports.ts",
    "apps/extension/package.json",
    "package.json",
    "bun.lock",
  ]) {
    hash.update(file).update(await readFile(join(root, file)));
  }
  for (const key of [
    "LINKLOG_ORIGINS",
    "LINKLOG_UI_PORT",
    "LINKLOG_EXTRA_HOSTS",
  ])
    hash.update(key).update(process.env[key] ?? "");
  return hash.digest("hex");
}

export async function buildHashes(
  directory: string,
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  async function visit(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path, key + "/");
      else if (entry.isFile())
        hashes[key] = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
      else throw new Error(`Unexpected non-file in extension build: ${path}`);
    }
  }
  await visit(directory, "");
  return Object.fromEntries(
    Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function browserScript(
  session: Session,
  action: "verify" | "close",
  url: string,
) {
  return `
const input = ${JSON.stringify({ action, extension: session.extension, url })};
const name = "Linklog worktree extension";
const spaces = await listTaskSpaces();
const existing = spaces.find(s => s.name === name);
if (existing && existing.ownership !== "agent") throw new Error("QA space is under user control. Resume it explicitly before automating.");
if (input.action === "close") {
  if (spaces.some(s => s.name !== name)) throw new Error("Another task space uses this QA browser. Close it before cleanup.");
  if (existing) await (await taskSpace(existing.id)).finish({keep: []});
  console.log("LINKLOG_EGO_RESULT " + JSON.stringify({closed: true}));
} else {
  const task = await taskSpace(existing ? existing.id : name);
  const page = task.page("p1");
  await page.goto("chrome://extensions");
  const info = await page.evaluate((path) => {
    const list = document.querySelector("extensions-manager")?.shadowRoot?.querySelector("extensions-item-list");
    const entries = [...(list?.shadowRoot?.querySelectorAll("extensions-item") ?? [])].map(node => node.data);
    if (entries.some(data => data?.name === "Linklog" && data.state === "ENABLED" && data.path !== path)) throw new Error("Another Linklog build is enabled in this QA profile.");
    const item = entries.find(data => data?.path === path);
    return item ? {id:item.id, path:item.path, name:item.name, version:item.version, state:item.state} : null;
  }, input.extension);
  if (!info || info.state !== "ENABLED") throw new Error("The worktree extension is not enabled. Check chrome://extensions and the browser log; --load-extension may be unsupported in this Ego build.");
  const screenshot = await page.screenshot();
  if (input.url) {
    const pages = await task.pages();
    const app = pages.find(p => p.label !== "p1") ?? await task.newPage();
    await app.goto(input.url);
  }
  console.log("LINKLOG_EGO_RESULT " + JSON.stringify({spaceId:task.spaceId, extension:info, screenshot, handshakeVerified:false}));
}
`;
}

async function browser(session: Session, action: "verify" | "close", url = "") {
  const output = await command(
    [
      "ego-browser",
      `--ego-server-name=${session.server}`,
      "nodejs",
      "-e",
      browserScript(session, action, url),
    ],
    session.root,
    { combineOutput: true },
  );
  const result = output
    .split("\n")
    .find((line) => line.startsWith("LINKLOG_EGO_RESULT "));
  if (!result)
    throw new Error(
      `${output}\nComplete onboarding once in the isolated Ego window, then run extension:ego status. The session is retained; extension:ego down stops it.`,
    );
  const parsed: unknown = JSON.parse(
    result.slice("LINKLOG_EGO_RESULT ".length),
  );
  return parsed;
}

async function verify(session: Session, url = "") {
  async function checkBuild() {
    if ((await sourceHash(session.root)) !== session.sourceHash)
      throw new Error(
        "Extension source or build configuration changed. Run extension:ego up.",
      );
    if (
      JSON.stringify(await buildHashes(session.extension)) !==
      JSON.stringify(session.hashes)
    )
      throw new Error(
        "Build changed since launch. Run extension:ego up to rebuild and reload.",
      );
  }
  await checkBuild();
  const result = await browser(session, "verify", url);
  await checkBuild();
  return result;
}

async function findProcess(session: Session) {
  const proc = Bun.spawn(["ps", "-axo", "pid=,command="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0)
    throw new Error("Cannot verify the browser PID. No process was stopped.");
  const matches = output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match?.[1] || !match[2] || !ownsProcess(session, match[2])) return [];
    return [Number(match[1])];
  });
  if (matches.length > 1)
    throw new Error(
      "Several browsers claim this QA profile. Refusing to choose one.",
    );
  return matches[0] ?? null;
}

async function stop(session: Session) {
  const pid = await findProcess(session);
  if (!pid) return;
  // A first-run browser cannot run the SDK until the user completes onboarding.
  const prefs = join(session.profile, "Default/Preferences");
  if (existsSync(prefs)) {
    try {
      await browser(session, "close");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("onboarding"))
        throw error;
    }
  }
  if ((await findProcess(session)) !== pid)
    throw new Error("Browser identity changed before shutdown.");
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 8_000;
  while (await findProcess(session)) {
    if (Date.now() > deadline)
      throw new Error(
        "Browser did not exit. Session retained; cleanup was not run.",
      );
    await Bun.sleep(100);
  }
}

export async function main(args: string[]) {
  const [action = "help", ...extra] = args;
  if (!["up", "status", "down", "clean"].includes(action) || extra.length) {
    console.log(
      "Usage: bun run extension:ego up|status|down|clean\nSet LINKLOG_URL to open the owning app. Set EGO_LITE_BINARY to override the macOS executable.\nup rebuilds and restarts its isolated browser; down keeps the profile; clean deletes that QA profile.",
    );
    if (action !== "help") throw new Error("Invalid arguments.");
    return;
  }
  const root = await realpath(
    await command(["git", "rev-parse", "--show-toplevel"], process.cwd()),
  );
  if (!existsSync(join(root, "apps/extension/scripts/build.ts")))
    throw new Error("Run this command inside a Linklog worktree.");
  const directory = join(root, ".cache/ego-extension");
  await mkdir(directory, { recursive: true });
  if ((await realpath(directory)) !== directory)
    throw new Error("QA directory must not be a symlink.");
  const lock = join(directory, "lock");
  await mkdir(lock).catch(() => {
    throw new Error(
      `Another command owns ${lock}. If interrupted, inspect it before removing the lock.`,
    );
  });
  await writeFile(join(lock, "pid"), String(process.pid));
  const receipt = join(directory, "session.json");
  try {
    const saved = existsSync(receipt)
      ? parseSession(JSON.parse(await readFile(receipt, "utf8")), root)
      : null;
    if (action === "status") {
      if (!saved || !(await findProcess(saved))) {
        throw new Error(
          "No running worktree Ego session. Run extension:ego up.",
        );
      }
      const result = await verify(saved);
      await writeFile(
        join(directory, "verification.json"),
        JSON.stringify(
          { ...saved, verifiedAt: new Date().toISOString(), result },
          null,
          2,
        ),
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (saved) await stop(saved);
    if (action === "down" || action === "clean") {
      if (action === "clean") {
        if (!saved && existsSync(join(directory, "profile")))
          throw new Error(
            "Profile has no session receipt. Refusing to delete unowned data.",
          );
        await rm(join(directory, "profile"), { recursive: true, force: true });
      }
      // Keep the receipt so a later clean still has proof of profile ownership.
      console.log(
        action === "clean"
          ? "Removed the worktree QA profile. Build and evidence retained."
          : "Stopped the worktree Ego browser. Profile retained.",
      );
      return;
    }
    if (process.platform !== "darwin")
      throw new Error("The Ego launcher currently supports macOS only.");
    const binary = await realpath(
      process.env.EGO_LITE_BINARY ??
        "/Applications/ego lite.app/Contents/MacOS/ego lite",
    );
    const url = process.env.LINKLOG_URL ?? "";
    if (url && !["http:", "https:"].includes(new URL(url).protocol))
      throw new Error("LINKLOG_URL must use HTTP or HTTPS.");
    if (process.env.LINKLOG_EXTENSION_OUT)
      throw new Error(
        "Unset LINKLOG_EXTENSION_OUT; this command must build apps/extension/dist in this worktree.",
      );
    if (!saved && existsSync(join(directory, "profile")))
      throw new Error(
        "Existing QA profile has no ownership receipt. Refusing to reuse it.",
      );
    const sources = await sourceHash(root);
    await command(["bun", "run", "extension:build"], root);
    if ((await sourceHash(root)) !== sources)
      throw new Error(
        "Source changed during build. Run extension:ego up again.",
      );
    const extension = join(root, "apps/extension/dist");
    const profile = join(directory, "profile");
    const server = serverName(root);
    const hashes = await buildHashes(extension);
    const log = openSync(join(directory, "browser.log"), "a", 0o600);
    const proc = (() => {
      try {
        return Bun.spawn(
          [
            binary,
            `--user-data-dir=${profile}`,
            `--ego-server-name=${server}`,
            `--load-extension=${extension}`,
            "--no-first-run",
            "--no-default-browser-check",
          ],
          {
            cwd: root,
            detached: true,
            stdout: log,
            stderr: log,
            stdin: "ignore",
          },
        );
      } finally {
        closeSync(log);
      }
    })();
    proc.unref();
    const session: Session = {
      root,
      binary,
      profile,
      server,
      pid: proc.pid,
      extension,
      builtAt: new Date().toISOString(),
      sourceHash: sources,
      hashes,
    };
    await writeFile(receipt, JSON.stringify(session, null, 2));
    console.log(
      `Ego service: ${server}\nProfile: ${profile}\nExtension: ${extension}`,
    );
    await Bun.sleep(500);
    if (!(await findProcess(session)))
      throw new Error(
        `Ego is not running; see ${join(directory, "browser.log")}.`,
      );
    const result = await verify(session, url);
    await writeFile(
      join(directory, "verification.json"),
      JSON.stringify(
        { ...session, verifiedAt: new Date().toISOString(), result },
        null,
        2,
      ),
    );
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await rm(lock, { recursive: true });
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
