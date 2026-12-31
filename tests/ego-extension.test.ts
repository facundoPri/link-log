import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildHashes,
  ownsProcess,
  parseSession,
  serverName,
} from "../scripts/ego-extension";

function receipt(root: string, pid = 12345) {
  return {
    root,
    binary: process.execPath,
    profile: join(root, ".cache/ego-extension/profile"),
    server: serverName(root),
    pid,
    extension: join(root, "apps/extension/dist"),
    builtAt: new Date().toISOString(),
    sourceHash: "0".repeat(64),
    hashes: {},
  };
}

test("cleanup refuses another worktree, profile, or browser process", () => {
  const session = receipt("/tmp/linklog test");
  expect(() => parseSession(session, "/tmp/another-worktree")).toThrow();
  expect(() =>
    parseSession({ ...session, profile: "/Users/me/Personal" }, session.root),
  ).toThrow();
  expect(() => parseSession({ ...session, pid: -1 }, session.root)).toThrow();
  expect(
    ownsProcess(
      session,
      `${session.binary} --ego-server-name=${session.server} --user-data-dir=${session.profile} --restart`,
    ),
  ).toBe(true);
  expect(
    ownsProcess(
      session,
      `${session.binary} --ego-server-name=${session.server} --user-data-dir=${session.profile}-personal --restart`,
    ),
  ).toBe(false);
  expect(
    ownsProcess(
      session,
      `/bin/sh -c ${session.binary} --ego-server-name=${session.server} --user-data-dir=${session.profile}`,
    ),
  ).toBe(false);
});

test("build identity changes when generated contents change", async () => {
  const dir = await mkdtemp("/tmp/linklog-ego-hashes-");
  try {
    await writeFile(join(dir, "manifest.json"), "{}");
    await writeFile(join(dir, "background.js"), "version one");
    const before = await buildHashes(dir);
    await writeFile(join(dir, "background.js"), "version two");
    const after = await buildHashes(dir);
    expect(after["manifest.json"]).toBe(before["manifest.json"]);
    expect(after["background.js"]).not.toBe(before["background.js"]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("down is repeatable and clean removes only the owned QA profile", async () => {
  const root = await realpath(await mkdtemp("/tmp/linklog-ego-cleanup-"));
  const script = resolve(import.meta.dir, "../scripts/ego-extension.ts");
  const init = Bun.spawn(["git", "init", "--quiet", root]);
  expect(await init.exited).toBe(0);
  const sessionDir = join(root, ".cache/ego-extension");
  const session = receipt(root);
  await mkdir(join(root, "apps/extension/scripts"), { recursive: true });
  await writeFile(join(root, "apps/extension/scripts/build.ts"), "");
  await mkdir(session.profile, { recursive: true });
  await writeFile(join(session.profile, "qa-data"), "disposable");
  await writeFile(join(root, "keep-me"), "unrelated work");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      "setInterval(() => {}, 1000)",
      `--user-data-dir=${session.profile}`,
      `--ego-server-name=${session.server}`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  await writeFile(
    join(sessionDir, "session.json"),
    JSON.stringify({ ...session, pid: child.pid }),
  );
  try {
    for (const action of ["down", "down", "clean", "clean"]) {
      const proc = Bun.spawn([process.execPath, script, action], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
    }
    expect(await child.exited).not.toBe(0);
    expect(await Bun.file(join(root, "keep-me")).text()).toBe("unrelated work");
    expect(await Bun.file(join(session.profile, "qa-data")).exists()).toBe(
      false,
    );
    expect(
      JSON.parse(await readFile(join(sessionDir, "session.json"), "utf8")).root,
    ).toBe(root);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(root, { recursive: true });
  }
}, 20_000);
