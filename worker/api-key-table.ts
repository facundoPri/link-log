import { defaultKeyHasher } from "@better-auth/api-key";

// The only raw SQL on the API key plugin's table (migrations/0026_api_keys.sql) besides the usage
// summary's status read and the trigger below; everything else goes through the plugin. It couples to
// the plugin's columns: "key" holds the SHA-256 hash of the secret (defaultKeyHasher) and is indexed,
// "enabled" is 1 for an active key and 0 once revoked, and dates are ISO strings. If the plugin changes
// any, it changes here.

/**
 * Whether a key with this secret exists and is on, or null when none exists. Throws when the lookup
 * itself fails. verifyApiKey answers an unknown key and a failed read the same way (INVALID_API_KEY),
 * so after that answer the public API reads the row to tell a retryable failure (503) from an
 * invalid key (401). tests/api-keys.test.ts pins this coupling against a key the plugin created.
 */
export async function findBySecret(db: D1Database, secret: string): Promise<{ enabled: boolean } | null> {
  const row = await db.prepare('SELECT enabled FROM apikey WHERE "key"=?').bind(await defaultKeyHasher(secret)).first<{ enabled: number | null }>();
  return row && { enabled: row.enabled === 1 };
}

/**
 * How the secret of a key that can't save starts. The trigger `search_key_added` (migrations/0049_link_search.sql) stores
 * such a key as `search.<hash>`, which is the hash of nothing: the plugin's own lookup never finds it, and neither does a
 * Worker from before permissions, where every key it finds can save. So only this Worker takes them, by `useSearchKey`.
 */
export const SEARCH_KEY_PREFIX = "lks_";

/** What the plugin's createApiKey takes for a key that may do `access` ("read", "write" or both). Only the server can send it. */
export const newKey = (userId: string, name: string, access: string[]) =>
  ({ userId, name, permissions: { links: access }, ...(!access.includes("write") && { prefix: SEARCH_KEY_PREFIX }) });

export type UsedKey = { id: string; name: string | null; referenceId: string; permissions?: Record<string, string[]> | null };

/** The active search key with this secret, recording its use as the plugin does, or null. Throws when the database fails. */
export async function useSearchKey(db: D1Database, secret: string): Promise<UsedKey | null> {
  const row = await db.prepare(`UPDATE apikey SET "lastRequest"=?1,"updatedAt"=?1 WHERE "key"='search.'||?2 AND enabled=1 RETURNING id,name,"referenceId",permissions`)
    .bind(new Date().toISOString(), await defaultKeyHasher(secret)).first<Omit<UsedKey, "permissions"> & { permissions: string }>();
  return row && { ...row, permissions: JSON.parse(row.permissions) };
}
