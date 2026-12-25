# Google opens only the account it was connected to

Continue with Google is optional: it exists, on the server and on the page, only when the server has both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. A Google account that Linklog hasn't seen gets a new account when nobody uses its verified address. When the address already has an account, Google neither signs in nor connects, even though Google verified the address. The owner signs in the way they do now (password or email link) and connects Google in Settings, in a step of its own, for the same address. Connecting and disconnecting need a sign-in from the last 10 minutes. The owner decided in FAC-628 (2026-12) that Google shows only where it is configured, and that connecting it takes the current sign-in method and an explicit step. They also confirmed that Google can be disconnected without a password, because the email link still opens the account, and that resetting the password leaves Google connected until it is removed in Settings.

## Considered Options

- **Connecting by itself when the address matches.** It is Better Auth's default. An address can change hands and Google's word on it can be old, so whoever holds a matching Google account would open someone else's library without them knowing.
- **Asking only for an open session.** A session lasts 7 days and extends itself, so it shows someone used this browser, not that they are the owner.
- **A Google account with another address.** It would let one person use two addresses, but a mistaken click would leave the library open to an account the owner may not notice.

## Consequences

- An account made with Google has no password. An email link always opens it, so turning the feature off locks nobody out.
- Google can be disconnected even when it is the only method connected, for the same reason. The alternative was refusing until there is a password.
- Resetting the password leaves Google connected. Someone whose Google account still has an address they lost can make the account first, and keeps that way in until the owner disconnects Google in Settings (docs/google-sign-in.md has the steps). The alternative is a reset that disconnects it, which would also undo it for whoever only forgot the password.
- An address Google has not verified counts as no address. The answer is the same whether or not Linklog knows it.
- Linklog keeps the Google account's id and address, and no token, name or picture. The id is the row's primary key, so the database refuses to connect one Google account twice without a migration.
- Someone who signed up with another person's address and never confirmed it can't block the owner: their email link removes that password, and then they connect Google.
