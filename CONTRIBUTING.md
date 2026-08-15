# Contributing

1. Fork the repository and create a focused branch.
2. Use synthetic addresses and messages in code, tests, screenshots, and Issues.
3. Run `npm ci`, `npm test`, and `npm audit --omit=dev --audit-level=high`.
4. Never add write-capable mail scopes or IMAP operations without a separate security review.
5. Keep credentials out of source, logs, errors, DOM, localStorage, fixtures, and snapshots.
6. Describe user-visible behavior and security impact in the pull request.

Bug reports should include the OS, Node.js version, provider, sanitized error code, reproduction steps, and expected behavior. Never include passwords or authorization codes.
