// FAC-576 criteria 3 and 5: `qa-publish <evidence-dir> <PR>` converts the journey video, uploads with `gh pr-image` and posts
// one comment that maps each acceptance criterion to its evidence. It takes only files that resolve inside the evidence dir.
// Dry run prints the plan and the comment and touches nothing; the real path runs against `gh` and `ffmpeg` stand-ins on PATH.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(30_000);

const QA_PUBLISH = resolve(import.meta.dir, "../scripts/qa-publish.ts");

let dir: string, evidence: string, bin: string, log: string;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const criteria = (rows: unknown) => writeFileSync(join(evidence, "criteria.json"), JSON.stringify(rows, null, 2));
const sample = [
  { criterion: "The Add link dialog saves a link", result: "pass", evidence: ["01-saved.png", "video.webm"], note: "Saved from the dialog, then confirmed after a reload." },
  { criterion: "At 320px nothing overflows", result: "fail", evidence: ["02-320.png"] },
  { criterion: "Extension flow", result: "not covered", evidence: [], note: "Needs test:browser." },
];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "qa-publish-")));
  evidence = join(dir, "evidence", "add-link-20261201-1430");
  bin = join(dir, "bin");
  log = join(dir, "calls.jsonl");
  mkdirSync(evidence, { recursive: true });
  mkdirSync(bin);
  for (const name of ["01-saved.png", "02-320.png"]) writeFileSync(join(evidence, name), PNG);
  writeFileSync(join(evidence, "video.webm"), "webm");
  writeFileSync(join(evidence, "report.json"), JSON.stringify({ journey: "/x/journeys/add-link.ts", commit: "abc1234", status: "passed", checks: [{ ok: true }, { ok: true }] }));
  criteria(sample);
  // Stand-ins: they record each call and print what the real tool prints.
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bun\nimport { appendFileSync, writeFileSync, readFileSync } from "node:fs";\nconst a = process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(name)}, args: a, body: a.includes("--body-file") ? readFileSync(a[a.indexOf("--body-file") + 1], "utf8") : null }) + "\\n");\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // ffmpeg: the last argument is the output file.
  stub("ffmpeg", `writeFileSync(a[a.length - 1], "converted");`);
  // gh pr-image upload <file> --pr N [...]  -> Markdown for the file; gh pr comment -> a URL.
  stub(
    "gh",
    `if (a[0] === "pr-image" && a[1] === "upload") { const f = a[2]; console.log("![" + f.split("/").pop() + "](https://example.test/" + f.split("/").pop() + ")"); }
else if (a[0] === "pr" && a[1] === "comment") console.log("https://github.com/o/r/pull/7#issuecomment-1");
else { console.error("unexpected gh " + a.join(" ")); process.exit(1); }`,
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function publish(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawnSync([process.execPath, QA_PUBLISH, ...args], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; args: string[]; body: string | null }) : []);

describe("qa-publish --dry-run", () => {
  test("prints the plan and the comment, and runs nothing", () => {
    const r = publish([evidence, "7", "--dry-run"]);
    expect(r.code, r.err).toBe(0);
    expect(calls()).toEqual([]);
    expect(existsSync(join(evidence, ".publish"))).toBe(false);
    // The plan: what is converted and what is uploaded.
    expect(r.out).toMatch(/convert.*video\.webm/i);
    expect(r.out).toMatch(/upload.*01-saved\.png/i);
    expect(r.out).toMatch(/upload.*video\.gif/i);
    // The comment maps each criterion to its evidence, in order.
    const body = r.out.slice(r.out.indexOf("## QA evidence"));
    const order = ["The Add link dialog saves a link", "At 320px nothing overflows", "Extension flow"].map((c) => body.indexOf(c));
    expect(order.every((i) => i > 0) && order[0]! < order[1]! && order[1]! < order[2]!).toBe(true);
    expect(body).toContain("01-saved.png");
    expect(body).toContain("video.gif");
    expect(body).toContain("Saved from the dialog, then confirmed after a reload.");
    expect(body).toMatch(/pass/i);
    expect(body).toMatch(/fail/i);
    expect(body).toMatch(/not covered/i);
    // The journey's own report heads the comment.
    expect(body).toContain("add-link");
    expect(body).toContain("abc1234");
  });

  test("needs no gh or ffmpeg", () => {
    const r = publish([evidence, "7", "--dry-run"], { PATH: "/usr/bin:/bin" });
    expect(r.code, r.err).toBe(0);
  });

  test("a criterion with no evidence and no result is refused: every criterion needs evidence or an explicit gap", () => {
    criteria([{ criterion: "Nothing to show", evidence: [] }]);
    const r = publish([evidence, "7", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Nothing to show/);
  });

  test("a missing criteria.json says how to write one", () => {
    rmSync(join(evidence, "criteria.json"));
    const r = publish([evidence, "7", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("criteria.json");
  });

  test("rejects a PR that is not a number", () => {
    expect(publish([evidence, "seven", "--dry-run"]).code).toBe(2);
    expect(publish([evidence, "--dry-run"]).code).toBe(2);
  });
});

describe("qa-publish only takes files from the evidence dir", () => {
  const refuses = (name: string, file: string, setup?: () => void) =>
    test(name, () => {
      setup?.();
      criteria([{ criterion: "Escapes", result: "pass", evidence: [file] }]);
      const r = publish([evidence, "7", "--dry-run"]);
      expect(r.code, r.out).toBe(1);
      expect(r.err).toMatch(/evidence dir/i);
      expect(calls()).toEqual([]);
    });

  refuses("an absolute path (a whole-screen capture on the Desktop)", "/Users/someone/Desktop/Screenshot 2026-12-01 at 14.30.00.png");
  refuses("a parent-relative path", "../../../outside.png", () => writeFileSync(join(dir, "outside.png"), PNG));
  refuses("a symlink that points outside", "link.png", () => {
    writeFileSync(join(dir, "outside.png"), PNG);
    symlinkSync(join(dir, "outside.png"), join(evidence, "link.png"));
  });
  refuses("a path through a symlinked directory", "sub/inside.png", () => {
    mkdirSync(join(dir, "elsewhere"));
    writeFileSync(join(dir, "elsewhere", "inside.png"), PNG);
    symlinkSync(join(dir, "elsewhere"), join(evidence, "sub"));
  });
  refuses("a directory", "nested", () => mkdirSync(join(evidence, "nested")));

  test("a missing file is an error that names it", () => {
    criteria([{ criterion: "Gone", result: "pass", evidence: ["nope.png"] }]);
    const r = publish([evidence, "7", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("nope.png");
  });

  test("only images and videos upload: text evidence goes in the note", () => {
    writeFileSync(join(evidence, "page.aria.yml"), "- heading");
    criteria([{ criterion: "Aria", result: "pass", evidence: ["page.aria.yml"] }]);
    const r = publish([evidence, "7", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/note/i);
  });

  test("files in subfolders of the evidence dir are fine", () => {
    mkdirSync(join(evidence, "shots"));
    writeFileSync(join(evidence, "shots", "a.png"), PNG);
    criteria([{ criterion: "Nested", result: "pass", evidence: ["shots/a.png"] }]);
    expect(publish([evidence, "7", "--dry-run"]).code).toBe(0);
  });
});

describe("qa-publish (real run, with gh and ffmpeg stand-ins)", () => {
  test("converts the video, uploads each file once and posts the comment", () => {
    const r = publish([evidence, "7", "--repo", "o/r"]);
    expect(r.code, r.err).toBe(0);
    const all = calls();
    const ffmpeg = all.filter((c) => c.tool === "ffmpeg");
    expect(ffmpeg.length).toBe(2); // mp4 and gif
    expect(ffmpeg.every((c) => c.args.includes(join(evidence, "video.webm")))).toBe(true);
    expect(existsSync(join(evidence, ".publish", "video.mp4"))).toBe(true);
    expect(existsSync(join(evidence, ".publish", "video.gif"))).toBe(true);
    const uploads = all.filter((c) => c.tool === "gh" && c.args[0] === "pr-image").map((c) => c.args[2]!.split("/").pop());
    expect(uploads.sort()).toEqual(["01-saved.png", "02-320.png", "video.gif"]); // the mp4 is kept, not uploaded: gh pr-image takes images
    for (const c of all.filter((c) => c.tool === "gh" && c.args[0] === "pr-image")) expect(c.args).toEqual(expect.arrayContaining(["--pr", "7", "--repo", "o/r"]));
    const comment = all.filter((c) => c.tool === "gh" && c.args[0] === "pr" && c.args[1] === "comment");
    expect(comment.length).toBe(1);
    expect(comment[0]!.args).toEqual(expect.arrayContaining(["7", "--repo", "o/r"]));
    expect(comment[0]!.body).toContain("![01-saved.png](https://example.test/01-saved.png)");
    expect(comment[0]!.body).toContain("![video.gif](https://example.test/video.gif)");
    expect(r.out).toContain("issuecomment-1");
    // The files it handed over all live in the evidence dir.
    for (const c of all.filter((c) => c.tool === "gh" && c.args[0] === "pr-image")) expect(c.args[2]!.startsWith(evidence)).toBe(true);
  });

  test("a failed upload stops before the comment is posted", () => {
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "boom" >&2\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const r = publish([evidence, "7"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("boom");
  });

  test("says what to install when ffmpeg is missing, before uploading anything", () => {
    const empty = join(dir, "no-ffmpeg");
    mkdirSync(empty);
    for (const n of ["gh"]) symlinkSync(join(bin, n), join(empty, n));
    const r = publish([evidence, "7"], { PATH: `${empty}:${dirOf(process.execPath)}:/usr/bin:/bin` });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/ffmpeg/);
    expect(calls().filter((c) => c.tool === "gh")).toEqual([]);
  });
});

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
