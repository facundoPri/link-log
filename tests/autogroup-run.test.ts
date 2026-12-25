// FAC-176: an Autogroup run uses one lens evaluation per tab, so it is refused before it starts when it doesn't fit, a
// lost answer never makes a tab count twice, and what was asked about is always handed back.
import { describe, expect, test } from "bun:test";
import type { EvaluationRequest, TargetStatus } from "@linklog/browser-protocol";
import { OfflineError } from "../src/browser/api";
import { askForGroups, whyStopped } from "../src/browser/autogroupRun";
import { createRun } from "../src/sessionRuns";
import type { PlanUsage } from "../src/types";

const resetsAt = "2027-01-01T00:00:00.000Z";
const plan = (used: number): PlanUsage => ({ id: "free", name: "Free", resetsAt, limits: [{ meter: "lenses", used, max: 200 }] });
const part = (requestId: string, keys: string[]) => ({ requestId, kind: "autogroup", targets: keys.map((targetKey) => ({ targetKey })) }) as unknown as EvaluationRequest;
const parts = () => [part("r1", ["a", "b"]), part("r2", ["c", "d"]), part("r3", ["e"])];

/** A server with `room` lens evaluations left. `lose`: accepted requests whose answer gets lost, by how many times. */
function server(room: number, { lose = {}, down = false, settle = (key: string): Partial<TargetStatus> => ({ state: "done", answer: { type: "choice", choice: key === "b" ? "none" : "g1", confidence: 0.9, probabilities: {} } as never }) } = {}) {
  const accepted = new Map<string, string[]>(), abandoned: string[] = [], sent: string[] = [], acked: string[] = [], waits: number[] = [], cancelled: string[][] = [];
  const lost: Record<string, number> = { ...lose };
  let used = 0, plansRead = 0;
  const { run, session } = createRun({ cancelBatches: (ids) => cancelled.push(ids), changed: () => {} });
  const reply = (id: string) => ({ status: 200, data: { requestId: id, batchId: `batch-${id}`, kind: "autogroup" as const, targets: accepted.get(id)!.map((k) => ({ targetKey: k, jobId: k, state: "queued" as const, ...settle(k) })) } });
  return {
    accepted, abandoned, sent, acked, waits, cancelled, run, session,
    get used() { return used; },
    get plansRead() { return plansRead; },
    deps: {
      run: session,
      plan: async () => (plansRead++, plan(200 - room)),
      wait: async (ms: number) => void waits.push(ms),
      abandon: async (id: string) => void abandoned.push(id),
      ack: async (id: string) => void acked.push(id),
      status: async (id: string) => reply(id),
      post: async (body: EvaluationRequest) => {
        sent.push(body.requestId);
        if (down) throw new OfflineError("The local Linklog API is unreachable.");
        if (!accepted.has(body.requestId)) {
          const needed = body.targets.length;
          if (used + needed > room) return { status: 403, data: { error: "The server's words.", code: "plan-limit", limit: { meter: "lenses", max: 200, left: room - used, needed, resetsAt } } as never };
          used += needed;
          accepted.set(body.requestId, body.targets.map((t) => t.targetKey));
        }
        if (lost[body.requestId]) { lost[body.requestId]!--; throw new OfflineError("The local Linklog API is unreachable."); }
        return reply(body.requestId);
      },
    },
  };
}
const failure = async (p: Promise<unknown>) => p.then(() => { throw new Error("It did not fail"); }, (e: unknown) => e);

describe("room on the plan", () => {
  test("a run that fits asks about every tab once and hands back each answer", async () => {
    const s = server(5);
    const { suggestions, stopped } = await askForGroups(parts(), s.deps);
    expect([...suggestions]).toEqual([
      ["a", { key: "g1", confidence: 0.9 }], ["b", { key: null, confidence: 0.9 }], ["c", { key: "g1", confidence: 0.9 }],
      ["d", { key: "g1", confidence: 0.9 }], ["e", { key: "g1", confidence: 0.9 }],
    ]);
    expect([stopped, s.used, s.sent, s.acked]).toEqual([undefined, 5, ["r1", "r2", "r3"], ["r1", "r2", "r3"]]);
    expect(s.run).toMatchObject({ open: false, batchIds: ["batch-r1", "batch-r2", "batch-r3"] });
  });

  test("a run of several requests that doesn't fit whole sends none, and says what it needs", async () => {
    const s = server(4);
    const why = whyStopped(await failure(askForGroups(parts(), s.deps)));
    expect(why.usage).toBe(true);
    expect(why.text).toMatch(/^Autogroup uses one lens evaluation per tab\. This needs 5 lens evaluations and your plan has 4 left until .*\. Nothing was started\.$/);
    expect([s.sent, s.used, s.run.open]).toEqual([[], 0, false]);
  });

  test("one request is checked by the server alone", async () => {
    const s = server(1);
    const why = whyStopped(await failure(askForGroups([part("r1", ["a", "b"])], s.deps)));
    expect(why.text).toMatch(/This needs 2 lens evaluations and your plan has 1 left until .*Nothing was started\.$/);
    expect([s.plansRead, s.used]).toEqual([0, 0]);
  });

  test("with the month used up it says when there is room again", async () => {
    const s = server(0);
    expect(whyStopped(await failure(askForGroups(parts(), s.deps))).text).toMatch(/^Autogroup uses .*You have used this month's 200 lens evaluations\. Your plan has room again after .*Nothing was started\.$/);
  });

  test("when something else takes the room meanwhile, the answers already paid for are kept and the rest is named", async () => {
    const s = server(3);
    // Plan limits off, or Usage unread: nothing is checked first and the server decides.
    const { suggestions, stopped } = await askForGroups(parts(), { ...s.deps, plan: async () => undefined });
    expect([...suggestions].map(([k, v]) => [k, v.key, v.error])).toEqual([
      ["c", null, "Not asked"], ["d", null, "Not asked"], ["e", null, "Not asked"], ["a", "g1", undefined], ["b", null, undefined],
    ]);
    expect(stopped).toMatch(/^3 tabs were not asked about\. Autogroup uses one lens evaluation per tab\. This needs 3 lens evaluations and your plan has 1 left until .*Nothing else was started\.$/);
    expect([s.sent, s.used, s.acked]).toEqual([["r1", "r2"], 2, ["r1"]]);
  });
});

describe("the network", () => {
  test("a request whose answer was lost is sent again under the same id, and counts once", async () => {
    const s = server(5, { lose: { r1: 1, r2: 2 } });
    const { suggestions, stopped } = await askForGroups(parts(), s.deps);
    expect([s.sent, s.used, suggestions.size, stopped]).toEqual([["r1", "r1", "r2", "r2", "r2", "r3"], 5, 5, undefined]);
    expect(s.waits).toEqual([1000, 1000, 2000]);
  });

  test("it gives up after a few tries and says why", async () => {
    const s = server(5, { down: true });
    expect(whyStopped(await failure(askForGroups([part("r1", ["a"])], s.deps)))).toEqual({ text: "The local Linklog API is unreachable.", usage: false });
    expect([s.sent.length, s.run.open]).toEqual([4, false]);
    // It may have been accepted all the same: its tabs are cancelled, so they don't count without anybody seeing them.
    expect(s.abandoned).toEqual(["r1"]);
  });

  test("a later request nobody confirmed is not said to be unasked, and is cancelled", async () => {
    const s = server(5, { lose: { r2: 9 } });
    const { suggestions, stopped } = await askForGroups(parts(), s.deps);
    expect(stopped).toBe("3 tabs have no answer. The local Linklog API is unreachable.");
    expect(["c", "d", "e"].map((k) => suggestions.get(k)!.error)).toEqual(["No answer", "No answer", "No answer"]);
    expect([suggestions.get("a")!.key, s.abandoned]).toEqual(["g1", ["r2"]]);
  });

  test("a status that can't be read for a moment doesn't lose the answers", async () => {
    const s = server(5);
    let reads = 0;
    const status = async (id: string) => { if (reads++ < 2) throw new OfflineError("down"); return s.deps.status(id); };
    expect((await askForGroups([part("r1", ["a"])], { ...s.deps, status })).suggestions.get("a")).toMatchObject({ key: "g1" });
  });
});

describe("ending early", () => {
  test("cancelled before it asks: nothing is sent or used", async () => {
    const s = server(5);
    s.session.cancel();
    const { suggestions } = await askForGroups(parts(), s.deps);
    expect([s.sent, s.used, s.cancelled]).toEqual([[], 0, []]);
    expect([...suggestions.values()].every((x) => x.error === "Cancelled")).toBe(true);
  });

  test("cancelled halfway: what was accepted is cancelled and no other request is sent", async () => {
    const s = server(5);
    const post = async (body: EvaluationRequest) => { const r = await s.deps.post(body); s.session.cancel(); return r; };
    await askForGroups(parts(), { ...s.deps, post });
    expect([s.sent, s.cancelled]).toEqual([["r1"], [["batch-r1"]]]);
  });

  test("cancelled while its answer is lost: the request is cancelled by its id and not sent again", async () => {
    for (const when of ["before", "during"] as const) {
      const s = server(5, { lose: { r1: 9 } });
      const post = async (body: EvaluationRequest) => { if (when === "before") s.session.cancel(); return s.deps.post(body); };
      await failure(askForGroups(parts(), { ...s.deps, post, wait: async () => s.session.cancel() }));
      expect([when, s.sent, s.abandoned]).toEqual([when, ["r1"], ["r1"]]);
    }
  });

  test("tabs that don't answer in time are cancelled, and the others keep their suggestion", async () => {
    const s = server(5, { settle: (k) => (k === "a" ? { state: "done", answer: { type: "choice", choice: "g1", confidence: 0.9, probabilities: {} } as never } : { state: "queued" }) });
    const { suggestions } = await askForGroups([part("r1", ["a", "b"])], s.deps);
    expect(suggestions.get("a")).toMatchObject({ key: "g1" });
    expect(suggestions.get("b")).toMatchObject({ key: null, error: "No answer in time" });
    expect(s.cancelled).toEqual([["batch-r1"]]);
    const none = server(5, { settle: () => ({ state: "queued" }) });
    expect(whyStopped(await failure(askForGroups([part("r1", ["a"])], none.deps))).text).toBe("Autogroup is taking too long. Check Activity.");
    expect(none.cancelled).toEqual([["batch-r1"]]);
  });
});
