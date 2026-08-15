# Security Policy

## Supported version

Security fixes are applied to the latest `main` branch.

## Reporting a vulnerability

Do not open a public Issue containing credentials, OAuth tokens, authorization codes, mailbox metadata, screenshots of private mail, or the contents of `data/`.

Use GitHub's private vulnerability reporting feature when it is enabled. Include the affected commit, reproduction steps using synthetic accounts, impact, and a suggested mitigation. Remove every secret before submitting.

## Deployment boundary

Policy Watch is local-first and intentionally accepts only localhost requests. Do not expose port 4173 directly to the internet. A remote deployment requires an authenticated HTTPS reverse proxy, host firewall rules, secret management, backups, and regular updates.
