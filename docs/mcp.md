# Linklog for assistants (MCP)

Linklog has an MCP server at `/api/mcp`. With an API key, an assistant can save links to your library and search it. It speaks Streamable HTTP without sessions, in the 2025 and 2026 versions of the protocol.

It runs no AI. Saving starts the page fetch every saved link gets, but no auto-tag, no lens and no image reading; searching looks for words, not meaning. No tool creates a tag or a lens, tags a link, or deletes anything. You do that in the app.

## Set it up

1. In Linklog, open **Settings › API keys**. Name the key after the assistant and pick what it can do:
   - **Save links** lets it add URLs.
   - **Search your library** lets it read titles, addresses, excerpts of the content, tags, lenses and their results. If the assistant runs on a provider's servers, that provider sees what it reads.
2. Click **Create key** and copy the secret. It is shown once. It starts with `lk_`, or with `lks_` if the key only searches.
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

- Texts are cut: 300 characters of title and description, 400 of `snippet` (the text around the first match in the content). The whole content is not returned.
- `total` counts every match and comes with the first page. No `nextCursor` means it was the last.
- `content` is the state of the saved content: `ready`, `partial`, `queued`, `failed` or `missing`.
- `lenses` has the results of the lenses you filtered by. They are the ones already in Linklog: a link that lens never evaluated doesn't match, and nothing is evaluated.
- `notIndexedYet` says how many links have a title or content that can't be searched yet. It goes down by itself.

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

`migrations/0049_link_search.sql` adds two plain tables: `link_texts`, with each link's title, and `link_words`, with the different words of its content, without case or accents. Triggers drop the old words when a title or a content changes and mark the link as pending. `worker/search-index.ts` writes the words of pending links, reading the contents from R2: up to 2,000 titles and 100 contents every 5 minutes, and up to 2,000 titles and 20 contents of the owner's right before a search. After the deploy that adds it, a library of 3,000 links takes about 2 and a half hours to be indexed whole, the newest first.

Indexing only reads the links and their contents. Each link is one transaction, so if a run is cut short, what was done stays and the rest is still pending. A link that fails goes behind the others.

A search reads the words of its owner's links only, so it doesn't get slower as other accounts grow. With 20,000 links of 700 words one to three words take about 0.1 seconds on a laptop, and the worst case, 32 very common words, about 2.

A word is letters and digits together, so text in Chinese, Japanese or Thai, without spaces, is only found from the start of a phrase. Something typed together, such as `node.js`, is looked for as its words. Only the first 64 characters of a word count.

## Export and restore

The index has no virtual table (FTS5) on purpose: D1 can't restore the export of a database that has one. The export needs one step before it can be restored, with or without the index. These are the commands for a deployed database, but **only their local version has been tried** (see below):

```sh
bunx wrangler d1 export <database> --remote --output local/linklog.sql
bun scripts/order-d1-export.ts local/linklog.sql local/linklog.restore.sql
bunx wrangler d1 execute <another, empty database> --remote --file local/linklog.restore.sql
```

Restored as it is, a local export fails with `no such table: main.user` as soon as there is one saved job: it has the rows of `batches` before the statement that creates the `user` table they refer to. The script writes a copy with every `CREATE TABLE` first, then the rows, then the indexes and triggers. The values are the same. It leaves the original alone and never writes over a file. It takes only the layout that wrangler writes locally, checked line by line, and stops without writing at anything else. It can't tell an export that was cut between two rows from a whole one, so only use one whose command ended well. Both files have everything in the database, so keep them in `local/` (create it first), which the pre-commit hook keeps out of the repo, and delete them afterwards.

One thing a local export itself changes: in a text that has both a line break and the two characters `\n` (or a carriage return and `\r`), those two characters come back as a break. The file has them written the same way, so no script can tell. It takes both in one value, such as a page's description that quotes code over several lines. The JSON that Linklog stores is all on one line, so it comes back whole.

The export carries the index. To make it again from the links and their contents, for example if it was left out or is wrong, mark everything as pending. The cron does the rest, 100 contents per run:

```sql
DELETE FROM link_words;
DELETE FROM link_texts;
INSERT OR IGNORE INTO link_texts(link_id,pending) SELECT id,content_key IS NOT NULL FROM links;
```

A link saved meanwhile already has its row, so it is left alone. The contents themselves are in R2, not in the export. They have to be there first: a link whose content is missing is indexed by its title only.

**Proved on local databases only.** `bun test ./scripts/check-d1-export.ts` does all this with made-up links, jobs, payments and texts that look like SQL. It compares the schema and every row, and checks the references between tables. Nobody has exported or restored a deployed D1 this way yet. Its export and import are another program, so this is still to be seen there: how long they take and how long they block the database, that they lay out the SQL the same way (if not, the script stops), whether they change the texts above, and that no row of the other tables is too long. A row whose `INSERT` is over 100,000 bytes can be exported but not imported. The index splits its rows so that none is, but a table from before could have one, such as a link whose page gives a very long preview image address.

## Try it locally

```sh
bun .agents/skills/verify-linklog/scripts/verify.ts up       # a disposable Linklog with made-up data
bun .agents/skills/verify-linklog/scripts/verify.ts run .agents/skills/verify-linklog/journeys/mcp.ts
```

The journey creates keys in Settings, connects a real MCP client and checks two accounts against each other. `bun test tests/mcp.test.ts` covers the rest without a browser.
