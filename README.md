# NanoClaw email channel

A native **email** channel for [NanoClaw](https://github.com/nanocoai/nanoclaw) —
lets an agent operate over email via IMAP (inbound) and SMTP (outbound), with
**each email thread as its own session**.

This repository is self-contained: it holds both the adapter source and the
`add-email` skill that installs it. Install it into a NanoClaw checkout and run
`/add-email`.

## What it does

- **One shared inbox.** The whole mailbox is a single messaging group
  (`platform_id` = the mailbox address). Wire it once.
- **Threads → sessions.** The root `Message-ID` of an email conversation is the
  session key, so a long email back-and-forth is one durable agent session.
- **Allowlist by default.** Only senders you add are answered; everyone else is
  dropped (`unknown_sender_policy=strict`). Email is open to the world — this
  keeps the agent from talking to strangers.
- **Reply-in-thread.** The agent replies into the originating thread with correct
  `In-Reply-To` / `References` and a Markdown-rendered `multipart/alternative`
  body. Attachments work both directions.
- **Host-side & credential-safe.** The adapter runs in the NanoClaw host process;
  IMAP/SMTP credentials live in the host `.env` and never reach the container.

## Layout

```
add-email/
  README.md                  ← this file
  SPEC.md                    ← design specification
  add-email/                 ← the skill (copy into .claude/skills/) — the only shipped part
    SKILL.md                 ← install + wiring instructions (run via /add-email)
    REMOVE.md                ← uninstall
    VERIFY.md                ← post-install checks
    email.ts                 ← the channel adapter (installed to src/channels/email.ts)
    scripts/
      wire-email.ts          ← one-shot wiring helper (shared-inbox settings)
  package.json               ← dev: standalone typecheck + tests
  tsconfig.json
  vitest.config.ts
  test/                      ← dev only (never installed)
    helpers.test.ts          ← unit tests for the parsing/charset/threading helpers
    thread-store.test.ts     ← unit tests for the durable per-thread reply store
    sync-adapter.mjs         ← copies add-email/email.ts into the host mirror before checks
    host/                    ← vendored stubs of the NanoClaw host modules the adapter imports
      env.ts  log.ts
      channels/adapter.ts  channel-registry.ts
```

## Install

Install the `add-email` skill into your NanoClaw project, then run it.

**Option A — with Claude Code (recommended).** From your NanoClaw project, prompt
Claude Code:

> Add new skill from https://github.com/MunGell/add-email/tree/main/add-email

It fetches the skill into `.claude/skills/add-email/`. Then run `/add-email`.

**Option B — manual.** Clone this repo and copy the skill directory in:

```bash
cp -R /path/to/add-email/add-email .claude/skills/add-email
/add-email
```

`/add-email` copies `email.ts` into `src/channels/`, appends the
self-registration import to `src/channels/index.ts`, installs the pinned
dependencies, builds, and walks you through credentials and wiring. It is
idempotent — safe to re-run after a NanoClaw upgrade to re-apply the import.

## Dependencies (pinned)

Installed by the skill into the NanoClaw project:

| Package | Version | Use |
|---------|---------|-----|
| `imapflow` | `1.3.5` | IMAP client (inbound) |
| `nodemailer` | `8.0.10` | SMTP client (outbound) |
| `marked` | `18.0.4` | Markdown → HTML for reply bodies |
| `html-to-text` | `10.0.0` | HTML email → plain text for the agent |
| `iconv-lite` | `0.7.2` | Charset decoding |
| `@types/nodemailer` | `8.0.0` | dev — types (`nodemailer` ships none) |
| `@types/html-to-text` | `9.0.4` | dev — types (`html-to-text` ships none) |

Versions are pinned and chosen to satisfy NanoClaw's pnpm `minimumReleaseAge`
supply-chain gate.

## Configuration

All via the host `.env` (see `add-email/SKILL.md` for the full table):

```bash
EMAIL_USER=agent@your-domain.com
EMAIL_PASSWORD=your-app-password
EMAIL_IMAP_HOST=imap.fastmail.com
EMAIL_SMTP_HOST=smtp.fastmail.com
# optional: EMAIL_IMAP_PORT, EMAIL_SMTP_PORT, EMAIL_SMTP_SECURE,
#           EMAIL_POLL_INTERVAL_MS, EMAIL_FROM_NAME, EMAIL_MAILBOX, EMAIL_THREAD_DB
```

## Development

The adapter imports NanoClaw host modules (`./adapter.js`, `./channel-registry.js`,
`../env.js`, `../log.js`). To typecheck and unit-test it **standalone**, `test/host/`
vendors small stubs of those modules and `test/sync-adapter.mjs` copies
`add-email/email.ts` into that mirror so its imports resolve. None of `test/` is
installed by the skill.

```bash
pnpm install        # builds better-sqlite3's native binding (allowed via pnpm-workspace.yaml)
pnpm typecheck      # tsc --noEmit against the vendored host contract
pnpm test           # vitest: parsing/charset/threading helpers + the reply store
pnpm check          # both
```

The `thread-store` tests use the native `better-sqlite3` driver and skip
automatically if its binding can't load for your Node version (e.g. a Node
release newer than the pinned driver's prebuilts); the helper tests have no
native dependency. On pnpm 11 you may be prompted to `pnpm approve-builds`
for `better-sqlite3` once.

To verify against the real NanoClaw interfaces (not just the stubs), drop
`add-email/email.ts` into a checkout's `src/channels/` and run that project's
`pnpm run build`.

`wire-email.ts` is self-contained (only `better-sqlite3` + Node built-ins) and
runs against the live `data/v2.db`.

## Notes & limits

- Reply-in-thread only — composing brand-new emails to arbitrary recipients is
  out of scope for this version (it would need a way for the agent to specify
  recipients and likely container-side sending). Reply-all / CC / BCC are also
  not handled.
- HTML email is converted to text and quoted reply history is stripped
  heuristically, so the agent sees just the new message.
- The `From` header is spoofable; the allowlist is a convenience gate, not strong
  authentication. Prefer a provider that enforces SPF/DKIM/DMARC.

See `SPEC.md` for the full design and `add-email/SKILL.md` for install details.
