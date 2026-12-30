# A key does only what it was created for

An API key has permissions: save links, search the library, or both. The user picks them when creating the key and nothing changes them afterwards, so a key that should do more is a new key. A key created before permissions existed was promised to be write-only, and stays so. The owner asked for it with the MCP server (2026-12-30): separate, revocable, minimal permissions, and no silent widening of old keys.

Assistants use the same keys as scripts. What an assistant saves or searches starts no AI: no auto-tag, no lens and no OCR, and it creates no tag or lens. The owner decided that making tags stays an explicit act in the app. Search is full text, over an index in D1 that is filled from the content already stored.

## Considered Options

- **Giving old keys the search.** One key fewer to create, but a key in a phone shortcut or a server's environment would start to open the whole library without its owner knowing.
- **Letting Settings change what a key may do.** Whoever holds a leaked write-only key would gain the library by the owner's later click. A new secret for a new power avoids that.
- **OAuth.** Assistants that only connect that way (the web versions of Claude and ChatGPT) would work. It needs an authorization server, a consent page and token storage. Keys cover the assistants that run on the user's computer, and OAuth can be added beside them.
- **Reading images when an assistant saves a post.** The content would be complete, but a model reads them, and the owner asked for no AI as a side effect.

## Consequences

- A post saved through MCP keeps the text in its images unread, says so in its content, and counts as partial. Refetching it in the app reads them.
- The upload API and Slack still read images: nothing changes for them.
- The index holds a second copy of each link's text, in D1. It goes with the link and with the account.
