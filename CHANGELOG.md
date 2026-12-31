# Changelog

All notable changes to this project. The version in `package.json` is 1.0.0. The release image `1.0.0-ec5b9021` has
been deployed since 2026-11-26; no git tag exists. The public repository starts from a single clean commit, so earlier
history is summarised here.

## 1.0.0 (deployed 2026-11-26, not tagged)

### Changed and documented (2026-12-09)

- The site is live at https://dipeshpansuriya.tech (since 2026-11-26); `http://` and `www` redirect to it. The docs no
  longer say "not deployed". The independent re-check of D1-D10 passed on all ten; the docs no longer say "pending".
- Dev dependency `cross-spawn` 7.0.6 to 7.1.2 (lockfile only; clears three audit advisories; never in the runtime image).
- The image build now runs `apk upgrade`, so it is not reproducible from the base digest alone; the offline build skips it.
- PostgreSQL pin `17.11-alpine` to `17.12-alpine3.24`. As last recorded (2026-11-26 deploy report), the server keeps the old digest until the next approved deploy.
- PostgreSQL pin to `17.12-alpine3.25` (2026-12-22): clears krb5 and one BusyBox finding. No accepted id added, no date
  moved. Gate 7 still fails on findings with no fixed official image yet (BusyBox, gosu).
- Database image built from `deploy/postgres`: BusyBox updated, gosu removed, accept list deleted. `compose.yaml`
  is unchanged until the published digest is pinned.
- Accepted findings: three entries for CVE-2026-140044 (BusyBox httpd applet, not started), same expiry 2026-12-27;
  49 entries (47 ids) in all. Review is due by 2026-12-26.
- Test count: 168 of 168 on SQLite in the published copy (16 files).

### Security lows (2026-12-09)

- Sign-in: a junk or expired `dp_device` cookie no longer skips the early throttle check.
- Password hashing: at most 2 scrypt hashes in flight (about 68 MB each, 256 MB container); the rest queue.
- Sign-in and password-change bodies are capped at 16 KB; server `headersTimeout` 15 s, `requestTimeout` 30 s, `keepAliveTimeout` 95 s.
- New passwords: 12+ characters, upper, lower, number, nothing obvious. Sign-in is not checked, so older passwords still work.
- CSP: `style-src` no longer has `'unsafe-inline'`; the noscript `<style>` is allowed by hash and the noscript `<p>` uses that style, not an attribute.
- Production session cookie is `__Host-dp_session`. **The owner signs in once more after this deploy** (old sessions are not read).

### Review hardening (2026-12-09)

- Sign-in: a blocked address (no known-device token) is refused before any database query; only the needed columns are read.
- Passwords: scrypt cost raised to N 65536, r 8, p 2. Older hashes still verify and are rewritten at the next correct sign-in
  (this retires other browsers' known-device tokens once).
- Admin UI: a non-JSON reply (proxy 502/504) shows `HTTP <status>` instead of a SyntaxError.
- Content: text fields without an entry in the length table are capped at 2000 characters.
- Shutdown: open requests get `SHUTDOWN_TIMEOUT_MS` (default 8000) before connections are cut.
- CI: `actions/setup-node` 7.2.0.

### Fixed and documented (2026-11-26)

- Quality defects D1-D10 from the independent QA pass are fixed in the code. (Update 2026-12-09: the independent re-check passed on all ten.)
- The HSTS header covers this host only (no `includeSubDomains`).
- Release pipeline: a build agent (gates 1-8, linux/amd64) and a deploy agent (stages 9-11) with an approval step;
  the deploy refuses without `TRUSTED_PROXY_IPS`; a released database stays on its volume. Not run on Jenkins or on a server.
- Documents added: CI and pull request checks, VPS deployment; README status and test section updated.

### Added

- Reading mode and the 3D drive circuit with gates, timed lap, best time, keyboard and touch controls.
- `/admin` editor: sign-in, content tabs, raw JSON, history with restore, password change.
- Content stored in the database: newest valid revision is live; seed file for an empty database.
- Production guards, readiness endpoint, server-rendered hero for fast first paint.
- Page title, share title, structured data and no-script note filled from the live content; optional search and
  share descriptions.
- Container image, server stack, nightly database dump and restore test, deploy with rollback and undo.
- Eight CI gates, size budgets, Jenkins pipeline (not active).
- Repository safety: secret scanner, git hooks, security audit, GitHub workflows, Dependabot configuration, issue and
  pull request templates, settings script.
- Documentation set, licence, security policy, contributing guide and code of conduct.
- Licence texts for the bundled fonts in `public/fonts/`.

### Changed

- Navigation uses a menu below 1024 px, below 1280 px with seven or eight chapters, and at every width with more.
- Contact buttons stay when the `contact` chapter is renamed: the last chapter shows them.
- The tech ring icon size follows each item's level.
- Stats fill their rows for any count; item numbers always have two digits.
- History always lists the first revision.
- Saves have length limits per field.

### Fixed

- Small screens: mobile menu scrolling, drive buttons, intro and finish cards, gate card against the drive pad,
  notice position, admin chapter rows and sliders.
- Admin errors are linked to their fields.
- A save from an older revision is refused instead of overwriting newer edits.
- A social link with a non-text handle is refused instead of breaking the public page.
- An invalid stored revision is not served, and restoring a damaged one is refused.
- A failed deploy undo can be run again.

### Security

- Cap on parallel password hashing; sign-in limits that do not let a stranger lock the owner out from another
  address. Known limitation: a new browser may get 503 during a sustained flood of sign-in attempts.
- No personal defaults built into the first start or password reset.
- Read-only database role for backups.
- Repository protection tightened: the secret scanner catches more password, token and key shapes and skips no
  folder, file type or size; installed hooks also run on branches without them and check the committed tree before a push;
  release tags are set to be immovable; only the comment job of the review workflow can write; the settings check
  compares more of each ruleset. Not yet applied or run on GitHub. (Update 2026-12-09: the GitHub policy records the settings as applied on 2026-11-26; whether this tightening was part of that is UNVERIFIED.)
