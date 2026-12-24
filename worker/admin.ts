/** The emails in the ADMIN_EMAILS secret, in lower case. */
export const adminEmails = (env: Env) => (env.ADMIN_EMAILS ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean);

/** Whether this server has anyone who can open `/admin`. */
export const hasAdmin = (env: Env) => adminEmails(env).length > 0;

/**
 * Who may read `/api/admin/*`: a signed-in user whose verified email is in the ADMIN_EMAILS secret (comma-separated,
 * case and spaces ignored). Without the secret, or with an empty one, nobody is. There is no role in the database, so
 * no request or stored row can grant it.
 */
export function isAdmin(env: Env, user: { email: string; emailVerified: boolean }) {
  return user.emailVerified && adminEmails(env).includes(user.email.toLowerCase());
}
