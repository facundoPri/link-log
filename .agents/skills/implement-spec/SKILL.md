---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Steps

1. Read the spec and tickets to understand the task graph. If the spec, the tickets or the owner ask for a delivery shape this run won't produce (stacked PRs, one PR per ticket), or for a criterion it can't meet, ask the owner before the first merge.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch. Fetch first, and read repo facts on the base ref, not in a worktree: `git show <base>:<path>`, `git ls-tree <base> <dir>`, the next ADR number. Write setup edits as check-then-write, never as a copy from another checkout. The integration branch holds only ticket merges. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. Use **implementer subagents** to implement each ticket, each in its own worktree on its own branch. Each implementer subagent:
   - confirms its worktree is based on the integration branch before starting, and resets onto it if not;
   - calls the Skill tool with `tdd` and builds the ticket test-first: a failing test before each fix or behavior;
   - ships a doc its ticket makes true (ADR, glossary term) in the ticket's own commits;
   - merges the integration branch tip into its own branch before reporting done

5. Once an **implementer subagent** completes, merge its work to the integration branch with a **merger subagent**.

6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, call the Skill tool with `code-review` on the full integration branch. Fix all issues raised in a single **implementer subagent**.
   - Run `code-review` on the delta of every fix round (this one, the holdouts, the verifier's findings), with the commit before the round as the fixed point. A later round that no review saw is not done.
   - When you brief a reviewer or verifier with earlier dismissals, say who made each one: the coordinator or the owner. Mark a dismissal contested when an agent has disputed its premise, so the verifier judges it again.
   - Put the failure scenarios you already suspect in the review brief as known risks to probe.

8. A rule the spec sets for future code lands in the repo before the verifier runs, as an ADR or a `CODING_STANDARDS.md` rule. An ADR or glossary term decided before the tickets existed goes to main in its own docs PR, not through this branch. Keep rollout state in the PR or the tickets, not in the ADR. Review this delta as in step 7.

9. Run a **verifier subagent** with a clean context after the review fixes and the rule step, so no commit lands after the last review. It also checks the rule against the code. It runs the app, adds a scenario of its own, and audits each spec claim about "all/every/never X" across the whole repo. Send its findings through an implementer, then review that delta as in step 7.

10. If a draft PR exists, mark it ready for review. Otherwise, resolve each ticket the way the issue tracker closes work, and report the integration branch. The final report:
    - names the commit each verdict covers;
    - lists changes made after the last verdict as unverified, or re-verifies them;
    - repeats only what an agent's report states.

11. Clean up: remove each ticket worktree, then `git branch -d` each merged ticket branch. `-d` refuses unmerged work, so never use `-D`; report any branch it refuses.
