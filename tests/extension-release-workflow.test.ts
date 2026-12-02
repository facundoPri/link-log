import { describe, expect, test } from "bun:test";

type Step = { id?: string; name?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; env?: Record<string, string>; permissions?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };

const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/extension-release.yml").text()) as { jobs: Record<string, Job> };
const { package: pkg, store } = workflow.jobs as { package: Job; store: Job };
const mentionsSecret = (value: unknown) => (JSON.stringify(value) ?? "").includes("secrets.");

describe("extension-release.yml: Chrome Web Store job (FAC-319)", () => {
  test("runs only after the package job (which creates the GitHub release), and only on main", () => {
    expect([store.needs].flat()).toEqual(["package"]);
    expect(store.if).toContain("github.ref == 'refs/heads/main'");
  });

  test("the package job, which creates the GitHub release, knows nothing about the store secrets", () => {
    expect(mentionsSecret(pkg)).toBe(false);
    expect(pkg.steps.some((s) => s.run?.includes("gh release create"))).toBe(true);
  });

  test("uploads the ZIP attached to the GitHub release, not the run's artifact or a rebuild", () => {
    expect(pkg.outputs?.version).toBeDefined();
    expect(store.steps.some((s) => s.uses?.startsWith("actions/download-artifact@"))).toBe(false);
    expect(store.steps.some((s) => s.run?.includes("extension:package") || s.run?.includes("build.ts"))).toBe(false);
    const download = store.steps.find((s) => s.run?.includes("gh release download"));
    expect(download?.run).toContain('"extension-v$VERSION"');
    expect(download?.run).toContain('--pattern "linklog-extension-$VERSION.zip"');
    expect(download?.env?.VERSION).toContain("needs.package.outputs.version");
    expect(download?.env?.GH_TOKEN).toContain("github.token");
    // A missing release or asset must fail the job, not fall through to uploading nothing.
    expect(download?.run).not.toContain("|| true");
  });

  test("secrets reach only the step that runs the script, never the job or a third-party action", () => {
    expect(mentionsSecret(store.env)).toBe(false);
    expect(store.permissions).toEqual({ contents: "read" });
    const withSecrets = store.steps.filter(mentionsSecret);
    expect(withSecrets.length).toBeGreaterThan(0);
    for (const step of withSecrets) {
      expect(step.uses).toBeUndefined();
      expect(step.run).toContain("scripts/webstore-publish.ts");
    }
  });

  test("without the secrets every later step is skipped, so the job ends green", () => {
    const check = store.steps.find((s) => s.run?.includes("webstore-publish.ts --check"));
    expect(check?.id).toBeDefined();
    const gate = `steps.${check!.id}.outputs.configured == 'true'`;
    const after = store.steps.slice(store.steps.indexOf(check!) + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after) expect(step.if).toBe(gate);
  });

  test("every action is pinned to a commit SHA", () => {
    for (const step of store.steps.filter((s) => s.uses)) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});
