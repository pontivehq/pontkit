# Security

These packages sign users in and verify access tokens for the apps that
install them: `@pontive/react`, `@pontive/vue`, `@pontive/nextjs` and
`@pontive/pontkit-loader` in the browser, `@pontive/server` on the server, and
the `pontive` CLI, which writes an instance's settings and keys to the
project. A flaw that lets a token through that should be refused, exposes a
session, a refresh token or a secret key, or redirects a user off the app's
origin is a security issue.

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on this
repository. Please do not open a public issue.

Include the package and its version, the configuration, and what an attacker
would send. We aim to acknowledge reports within three working days.

For Pontive's services themselves (the auth server, the APIs, the MCP server),
use the same reporting channel.
