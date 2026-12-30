# Linklog for assistants (MCP)

Linklog has an MCP server at `/api/mcp`. With an API key, an assistant can save links to your library and search it. It speaks Streamable HTTP without sessions, in the 2025 and 2026 versions of the protocol.

It runs no AI. Saving starts the page fetch every saved link gets, but no auto-tag, no lens and no image reading; searching looks for words, not meaning. No tool creates a tag or a lens, tags a link, or deletes anything. You do that in the app.

## Set it up

1. In Linklog, open **Settings › API keys**. Name the key after the assistant and pick what it can do:
   - **Save links** lets it add URLs.
   - **Search your library** lets it read titles, addresses, saved content, tags and lens results. The assistant's provider will see what it reads.
2. Click **Create key** and copy the secret (`lk_…`). It is shown once.
3. Connect the assistant with one of the blocks below. `$LINKLOG_URL` is your Linklog address, for example `https://linklog.facundopri.com`, and `$LINKLOG_KEY` is the secret.

An assistant only sees the tools its key allows. A key made before keys had permissions only saves. Nothing can add a permission to a key: create another one.

To cut an assistant off, **Revoke** or **Delete** its key in Settings. Its next request is refused.

### Claude Code

```sh
claude mcp add --transport http linklog "$LINKLOG_URL/api/mcp" --header "Authorization: Bearer $LINKLOG_KEY"
```

Settings shows this command with your key in it. Add `--scope user` to have it in every project. `/mcp` in Claude Code shows whether it is connected.

### Codex

In `~/.codex/config.toml`, with the secret in the environment variable `LINKLOG_KEY`:

```toml
[mcp_servers.linklog]
url = "https://linklog.facundopri.com/api/mcp"
bearer_token_env_var = "LINKLOG_KEY"
```

### Other clients

Any client that takes a remote MCP server with a header works. The usual shape (Cursor's `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "linklog": {
      "url": "https://linklog.facundopri.com/api/mcp",
      "headers": { "Authorization": "Bearer lk_…" }
    }
  }
}
```

Clients that only sign in with OAuth can't connect yet. The connectors of claude.ai and ChatGPT on the web are like that.

Keep the secret out of files you commit.

## What to ask

- "Save https://example.com/article to Linklog."
- "Find what I saved about Cloudflare queues." → `search_links { "query": "cloudflare queue" }`
- "Which links have *migration* in the title?" → `search_links { "query": "migration", "in": "title" }`
- "My github.com links tagged *ai* that the lens *Worth reading* said yes to." → `list_filters { "kind": "lenses" }`, then `search_links { "domains": ["github.com"], "tags": ["ai"], "lenses": [{ "lens": "Worth reading", "values": ["yes"] }] }`
- "What tags do I have?" → `list_filters { "kind": "tags" }`

## Tools

### `save_links` (needs Save links)

| Argument | |
| --- | --- |
| `urls` | 1 to 100 URLs. |

Answers `{ results: [{ url, id, status }], rejected: [{ input, error }] }`. `status` is `created`, or `duplicate` for a link you already had, which only becomes recent again. URLs are cleaned and compared as in the [upload API](upload-api.md), and appear in Activity under the key's name.

The page is fetched afterwards, so its title and content can take a minute to be searchable. A post's images are not read, because a model would do it: its content says so, and refetching the link in the app reads them.

### `search_links` (needs Search your library)

Every argument is optional, and a link has to match all the ones sent. With none, it lists the newest links.

| Argument | |
| --- | --- |
| `query` | Up to 32 words and 1,000 characters. All must be there, each as the start of a word, ignoring case and accents: `busq` finds `Búsqueda`. A word of one or two Latin letters or digits has to be the whole word: `ai` doesn't find `air`. |
| `in` | `title`, `content` or `both` (default). With `both`, one word can be in the title and another in the content. |
| `domains` | Up to 32. Any of them. |
| `tags` | Up to 32 names. All of them. |
| `lenses` | Up to 10, each `{ lens, values }` or, for a score lens, `{ lens, minScore }`. Any of the `values` of a lens, and all the lenses. With only `lens`: links it has a result for. |
| `limit` | 1 to 50 links a page. Default 20. |
| `cursor` | `nextCursor` of the page before, with the same filters. |

Answers, newest first:

```json
{
  "links": [
    {
      "id": "…",
      "title": "Queues and retries",
      "url": "https://example.com/queues",
      "domain": "example.com",
      "savedAt": "2026-12-30T10:00:00.000Z",
      "tags": ["cloudflare"],
      "content": "ready",
      "description": "…",
      "snippet": "… a message is retried when the queue …",
      "lenses": [{ "lens": "Worth reading", "values": ["yes"] }]
    }
  ],
  "total": 31,
  "nextCursor": "…"
}
```

- Texts are cut: 300 characters of title and description, 400 of `snippet` (the words around the match in the content). The whole content is not returned.
- `total` counts every match and comes with the first page. No `nextCursor` means it was the last.
- `content` is the state of the saved content: `ready`, `partial`, `queued`, `failed` or `missing`.
- `lenses` has the results of the lenses you filtered by. They are the ones already in Linklog: a link that lens never evaluated doesn't match, and nothing is evaluated.
- `notIndexedYet` says how many links have content that can't be searched yet. It goes down by itself.

### `list_filters` (needs Search your library)

| Argument | |
| --- | --- |
| `kind` | `domains`, `tags` or `lenses`. |
| `query` | Only names that contain this. |
| `limit`, `cursor` | As above. Default 50. |

Answers `{ kind, items, total, nextCursor }`, by name, each item with its `name` and how many `links` it has. A lens also has its `type`, its `question` and the `values` (or `scores`) it can answer.

A tag, lens or value that doesn't exist is an error that says so. It is never ignored or created.

## Limits

| | |
| --- | --- |
| Requests to the server | 120 a minute per account, apart from the web app's. Connecting and listing tools count. |
| Saves | Also the account's own limits: 120 writes a minute and 500 new links an hour, shared with the web app and the upload API, and those of the [plan](plans-and-quotas.md) where they are on. |
| Content that can be searched | The first 100,000 characters of each link. |

Over the request limit the answer is `429` with `Retry-After`. A tool that refuses says why in its result.

## Privacy

- A key only reaches its owner's library. The server takes the account from the key; no argument names one.
- Titles, descriptions and content were written by other people. The server tells the assistant to treat them as data, but an assistant can still be fooled by what a page says. Give a key only what it needs: an assistant that only searches can't save.
- Linklog logs no query and no result.

## How search works

`migrations/0049_link_search.sql` adds an FTS5 table with each link's title and content. Triggers copy the title and, when a link's content changes, drop the old text and mark the link as pending. `worker/search-index.ts` copies pending contents from R2: up to 100 every 5 minutes, and up to 20 of the owner's right before a search. After the deploy that adds it, a library of 3,000 links takes about 2 and a half hours to be indexed whole. Titles are searchable at once.

FTS5 splits on spaces and punctuation, so text in Chinese, Japanese or Thai is only found from the start of a phrase.

## Try it locally

```sh
bun .agents/skills/verify-linklog/scripts/verify.ts up       # a disposable Linklog with made-up data
bun .agents/skills/verify-linklog/scripts/verify.ts run .agents/skills/verify-linklog/journeys/mcp.ts
```

The journey creates keys in Settings, connects a real MCP client and checks two accounts against each other. `bun test tests/mcp.test.ts` covers the rest without a browser.
