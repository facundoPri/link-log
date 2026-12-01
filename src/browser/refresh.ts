/**
 * Catches the list up with Chrome. With a live handshake it asks for a snapshot; when none comes back (the
 * worker was suspended, or the port died without a disconnect event) or there is no live handshake, it runs
 * the handshake again, which reads the snapshot itself.
 */
export async function refreshOrReconnect(
  matched: boolean,
  snapshot: () => Promise<boolean>,
  handshake: () => Promise<void>,
): Promise<void> {
  if (matched && (await snapshot().catch(() => false))) return;
  await handshake();
}
