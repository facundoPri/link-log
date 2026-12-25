// Defensive controls on what gets released (FAC-178): each one fails here before it can reach main.
import { describe, expect, test } from "bun:test";
import wrangler from "../wrangler.jsonc";

type Step = { name?: string; uses?: string; run?: string; if?: string; "continue-on-error"?: unknown };
type Job = { needs?: string | string[]; if?: string; uses?: string; steps?: Step[]; "continue-on-error"?: unknown };
type Workflow = { jobs: Record<string, Job> };

const files = [...new Bun.Glob("*.{yml,yaml}").scanSync(".github/workflows")].sort();
const workflows = Object.fromEntries(
  await Promise.all(files.map(async (file) => [file, Bun.YAML.parse(await Bun.file(`.github/workflows/${file}`).text()) as Workflow] as const)),
);

/** The `uses:` that don't name exact code: a tag or branch can be moved to other code later. */
function unpinned({ jobs }: Workflow): string[] {
  const uses = Object.values(jobs).flatMap((job) => [job.uses, ...(job.steps ?? []).map((step) => step.uses)]);
  return uses.filter((use): use is string => !!use && !/^\.\//.test(use) && !/^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(use) && !/^[^@]+@[0-9a-f]{40}$/.test(use));
}

const GUARD = "bun scripts/check-private-paths.ts --tracked";
const PUBLISH = /\bwrangler\b.*\b(deploy|d1 migrations apply)\b/;
/** Always runs, and stops what follows when it fails. */
const mustPass = (x: Step | Job) => x.if === undefined && x["continue-on-error"] === undefined;

/** Jobs that publish without the private paths check having passed first, in the same job or in one it needs. */
function unguarded({ jobs }: Workflow): string[] {
  const guardAt = (job: Job) => (job.steps ?? []).findIndex((step) => step.run?.trim() === GUARD && mustPass(step));
  const passed = (name: string): boolean => {
    const job = jobs[name]!;
    return mustPass(job) && (guardAt(job) >= 0 || needs(job).some(passed));
  };
  const needs = (job: Job) => [job.needs ?? []].flat();
  return Object.entries(jobs).filter(([, job]) => {
    const publishAt = (job.steps ?? []).findIndex((step) => PUBLISH.test(step.run ?? ""));
    if (publishAt < 0) return false;
    const guard = guardAt(job);
    // An `if` (always(), failure()) on the publishing step or job could run it although the check failed.
    const inJob = guard >= 0 && guard < publishAt && job.steps!.every((step) => !PUBLISH.test(step.run ?? "") || step.if === undefined);
    return !inJob && !(job.if === undefined && needs(job).some(passed));
  }).map(([name]) => name);
}

describe("actions are pinned to a commit SHA", () => {
  test("a tag, a branch, a short SHA or no ref is caught, in a step or a reusable workflow", () => {
    const sha = "a".repeat(40);
    const bad = ["a/b@v4", "a/b@main", `a/b@${sha.slice(0, 7)}`, "a/b", "docker://alpine:3"];
    const good = [`a/b@${sha}`, `a/b/sub@${sha}`, "./.github/actions/x", `docker://alpine@sha256:${"b".repeat(64)}`];
    expect(unpinned({ jobs: { x: { steps: [...bad, ...good].map((uses) => ({ uses })) } } })).toEqual(bad);
    expect(unpinned({ jobs: { x: { uses: "a/b/.github/workflows/c.yml@v1" }, y: { uses: `a/b/.github/workflows/c.yml@${sha}` } } })).toEqual(["a/b/.github/workflows/c.yml@v1"]);
  });

  test("the workflow files are found", () => expect(files).toContain("deploy-production.yml"));
  test.each(files)("%s", (file) => expect(unpinned(workflows[file]!)).toEqual([]));
});

describe("a deploy checks for private paths before it publishes", () => {
  const guard: Step = { run: GUARD };
  const deploy: Step = { run: "bunx wrangler deploy --env production" };

  test("a check that is missing, late, conditional, ignored or in a job nobody needs is caught", () => {
    const one = (...steps: Step[]) => unguarded({ jobs: { deploy: { steps } } });
    expect(one(guard, deploy)).toEqual([]);
    expect(one(deploy)).toEqual(["deploy"]);
    expect(one(deploy, guard)).toEqual(["deploy"]);
    expect(one({ ...guard, if: "github.event_name == 'push'" }, deploy)).toEqual(["deploy"]);
    expect(one({ ...guard, "continue-on-error": true }, deploy)).toEqual(["deploy"]);
    expect(one({ run: `${GUARD} || true` }, deploy)).toEqual(["deploy"]);
    expect(one(guard, { ...deploy, if: "always()" })).toEqual(["deploy"]);
    for (const run of ["wrangler versions deploy", "wrangler --env production deploy", '"$BIN/wrangler" deploy']) expect(one({ run })).toEqual(["deploy"]);

    const check: Job = { steps: [guard] };
    expect(unguarded({ jobs: { check, deploy: { needs: "check", steps: [deploy] } } })).toEqual([]);
    expect(unguarded({ jobs: { check, deploy: { steps: [deploy] } } })).toEqual(["deploy"]);
    expect(unguarded({ jobs: { check, deploy: { needs: "check", if: "always()", steps: [deploy] } } })).toEqual(["deploy"]);
    expect(unguarded({ jobs: { check: { ...check, "continue-on-error": true }, deploy: { needs: ["check"], steps: [deploy] } } })).toEqual(["deploy"]);
  });

  test("both deploy workflows are recognised as publishing", () => {
    const publishing = files.filter((file) => Object.values(workflows[file]!.jobs).some((job) => job.steps?.some((step) => PUBLISH.test(step.run ?? ""))));
    expect(publishing).toEqual(["deploy-landing.yml", "deploy-production.yml"]);
  });
  test.each(files)("%s", (file) => expect(unguarded(workflows[file]!)).toEqual([]));

  test("a PR is checked too, before the merge puts the file in a public main", () => {
    const { check } = workflows["check.yml"]!.jobs;
    expect(mustPass(check!)).toBe(true);
    expect(check!.steps!.filter((step) => step.run === "bun scripts/check-private-paths.ts HEAD^1" && mustPass(step))).toHaveLength(1);
  });
});

describe("production configuration (wrangler.jsonc → env.production)", () => {
  const { production } = wrangler.env;

  test("production has no workers.dev address and no preview URLs", () => {
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
  });

  // Auth links carry tokens in the URL: verify and magic link in the query, reset in the path.
  test("logs leave out request URLs and query strings", () => {
    expect(production.observability.logs.invocation_logs).toBe(false);
    expect(production.observability.redact_query_string).toBe(true);
  });

  test("the deploy uses that configuration, and names its commit", () => {
    const run = workflows["deploy-production.yml"]!.jobs.deploy!.steps!.find((step) => step.run?.includes("wrangler deploy"))!.run!;
    expect(run).toContain("wrangler deploy --env production");
    expect(run).toContain('--tag "$(git rev-parse --short HEAD)"');
    expect(run).toContain("--message");
  });
});

test("SECURITY.md gives the contact the privacy policy publishes, and asks for private reports", async () => {
  const policy = await Bun.file("src/privacy.html").text();
  const contact = policy.match(/Contact: ([^\s@]+@[a-z0-9.-]+\.[a-z]+)/)?.[1];
  expect(contact).toBe("linklog@facundopri.com");
  const security = await Bun.file("SECURITY.md").text();
  expect(security.match(/[^\s@<(:]+@[a-z0-9.-]+\.[a-z]+/g)).toEqual([contact!]);
  expect(security).toMatch(/do not open a public issue/i);
});
