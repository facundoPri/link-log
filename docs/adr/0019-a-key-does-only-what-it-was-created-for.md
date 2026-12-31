# A key does only what it was created for

An API key has permissions: save links, search the library, or both. The user picks them when creating the key and nothing changes them afterwards, so a key that should do more is a new key. A key created before permissions existed was promised to be write-only, and stays so. The owner asked for it with the MCP server (2026-12-30): separate, revocable, minimal permissions, and no silent widening of old keys.

Assistants use the same keys as scripts. What an assistant saves or searches starts no AI: no auto-tag, no lens and no OCR, and it creates no tag or lens. The owner decided that making tags stays an explicit act in the app. Search looks for words, in an index in D1 that is filled from the content already stored.

A Worker from before permissions lets every key it recognises save. So that rolling back to one never turns a key that only searches into one that saves, the database stores such a key in a form that Worker can't find, whatever it is sent, and only this one looks for it. No step has to be remembered.

The index is two plain tables with each link's different words, not SQLite's full-text search (FTS5). D1 can't restore the export of a database with a virtual table, and being able to export the main database came first (the owner, 2026-12-30).

## Considered Options

- **Giving old keys the search.** One key fewer to create, but a key in a phone shortcut or a server's environment would start to open the whole library without its owner knowing.
- **Letting Settings change what a key may do.** Whoever holds a leaked write-only key would gain the library by the owner's later click. A new secret for a new power avoids that.
- **OAuth.** Assistants that only connect that way (the web versions of Claude and ChatGPT) would work. It needs an authorization server, a consent page and token storage. Keys cover the assistants that run on the user's computer, and OAuth can be added beside them.
- **Revoking the keys that only search when rolling back.** It works only if someone remembers it, in a hurry.
- **FTS5 in a database of its own.** Faster with very common words, ranks by relevance, and leaves the main one exportable. It needs a second D1 for each environment before deploying, and links and index could no longer be deleted together. It is the next step if one library outgrows reading its own words, at a few hundred thousand links.
- **FTS5 in the main database, dropped for each export.** Search would be off meanwhile, and a backup would start with a destructive step.
- **One row per word and link.** The fastest to search with plain tables, but hundreds of rows written and deleted per link: deleting a large account would not fit in one transaction.
- **Reading images when an assistant saves a post.** The content would be complete, but a model reads them, and the owner asked for no AI as a side effect.

## Consequences

- A post saved through MCP keeps the text in its images unread, says so in its content, and counts as partial. Refetching it in the app reads them.
- The upload API and Slack still read images: nothing changes for them.
- The index holds each link's different words, in D1. It goes with the link and with the account, and can be made again at any time.
- Each search reads all the words of its owner's links. With 20,000 links that is about 0.1 seconds for one to three words, and 2 for 32 very common ones.
- A key that only searches starts with `lks_`, so it can be told apart, also by whoever finds a leaked one.
