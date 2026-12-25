# The usage limit shows when the user asks for it or reaches it

Linklog has one limit a user can run into in normal use, the links saved per hour. Usage is a section of Settings, and nothing in the sidebar or the library shows how much is left. When the hourly limit refuses a save, the message says what was not saved, until when, and leads to Usage. Refusals for any other reason (too many requests in a minute, too many feedback reports) keep their own message and never lead to Usage, which does not list them. Decided by the owner in FAC-647 (2026-12).

Amended by FAC-176 (2026-12): with plan limits on (they are off by default), a plan's monthly limits, links kept and tags are limits a user can run into too. The same rule covers them: Usage lists them, their refusals lead there, and nothing shows before one is reached.

## Considered Options

- **A meter in the sidebar.** The owner tried it in the prototype and rejected it: a user is rarely near the limit, so it takes room and suggests a plan that does not exist.
- **A warning before the limit is reached.** It would interrupt people who are not going to reach it.
