# Project skills

Installed locally in `.agents/skills/`; `.claude/skills/` contains relative links to the same files.

- [Matt Pocock](https://github.com/mattpocock/skills): 38 skills.
- [Pstack standalone mirror](https://github.com/backnotprop/pstack): 54 skills.
- The existing `typesafe-ai` skill is preserved.
- [elayadesign/ai-design-skills](https://github.com/elayadesign/ai-design-skills): `landing-page-design` and `figma-designer`, installed with `npx skills add` and recorded in the root `skills-lock.json`.

Pstack's `tdd` and `teach` are installed as `pstack-tdd` and `pstack-teach` to keep both collections. Pstack references use those aliases.

`skills-sources.json` records the pinned source commits, original paths, local aliases, and SHA-256 hashes of installed files. It is a provenance manifest, not a skills CLI lockfile. Review these aliases before updating either collection.

`code-review` and `pr` carry Linklog edits on top of their upstream versions (the issue-tracker contract, the session-tracing spec brief, Merge Danger for separately shipped parts). Keep them when re-syncing from upstream; their hashes in `skills-sources.json` no longer match the installed files. `reflect` carries one extra line in `SKILL.md`, a pointer to the transcript dump script in the user-level `retro` skill (FAC-230); keep it too, and its hash no longer matches either.

Installation does not run setup workflows. Invoke `setup-matt-pocock-skills` or `setup-pstack` when you want to configure their workflows.
