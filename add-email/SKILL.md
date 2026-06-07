---
name: add-email
description: Add an email channel to NanoClaw via native IMAP/SMTP. The agent reads email and replies in-thread, with each email thread as its own session. Native adapter — no Chat SDK bridge. Works with Fastmail, Gmail, or any IMAP/SMTP provider.
---

# Add Email Channel

A native channel adapter that lets a NanoClaw agent operate over email. It polls
a mailbox over **IMAP**, routes each inbound email into NanoClaw, and sends the
agent's replies over **SMTP** — threaded correctly with `In-Reply-To` /
`References` so they land in the same email conversation.

## How it works

- **One shared inbox.** The whole mailbox is a single messaging group
  (`platform_id` = the mailbox address). You wire it once.
- **Each email thread is a session.** The thread id is the root `Message-ID` of
  the conversation, so a long email back-and-forth maps to one agent session,
  just like a chat thread.
- **Allowlist by default.** Email is an open channel — anyone can write to the
  address. The wiring is `strict`: only senders you've added are answered;
  everyone else is dropped silently. Add senders as you go.
- **Host-side, reply-only.** The adapter runs in the NanoClaw host process (not
  the container) and does all IMAP/SMTP. The agent just reads messages and
  replies in-thread; it never handles raw credentials. (Composing brand-new
  emails to arbitrary recipients is out of scope for this version.)
- **Attachments both ways.** Inbound attachments (and inline images) are saved
  into the session inbox; the agent can attach files to its replies.

## Install

### Pre-flight (idempotent)

Skip to **Mailbox setup** if all of these are already in place:

- `src/channels/email.ts` exists
- `src/channels/index.ts` contains `import './email.js';`
- `imapflow`, `nodemailer`, `marked`, `html-to-text`, `iconv-lite` are in `package.json`

Otherwise continue. Every step below is safe to re-run.

### 1. Copy the adapter

The adapter source ships with this skill. Copy it into the NanoClaw source tree:

```bash
cp .claude/skills/add-email/email.ts src/channels/email.ts
```

> Upgrade-safe: NanoClaw upgrades never touch `src/channels/email.ts` (it
> doesn't exist upstream). If an upgrade overwrites `src/channels/index.ts`,
> re-run this skill to re-append the import below.

### 2. Append the self-registration import

Append to `src/channels/index.ts` (skip if already present):

```typescript
import './email.js';
```

### 3. Install the dependencies (pinned)

```bash
pnpm add imapflow@1.3.5 nodemailer@8.0.10 marked@18.0.4 html-to-text@10.0.0 iconv-lite@0.7.2
pnpm add -D @types/nodemailer@8.0.0 @types/html-to-text@9.0.4
```

(`imapflow`, `marked`, and `iconv-lite` ship their own types; only `nodemailer`
and `html-to-text` need `@types`.)

### 4. Build

```bash
pnpm run build
```

## Mailbox setup

Use a dedicated mailbox for the agent — it will accumulate conversations and the
agent will reply from it.

**Fastmail** (the reference provider): create an **app password** (Settings →
Privacy & Security → App passwords) scoped to "IMAP/POP/SMTP". Hosts are
`imap.fastmail.com:993` (IMAP, SSL/TLS) and `smtp.fastmail.com:587` (SMTP,
STARTTLS).

**Gmail / Google Workspace**: enable 2FA and create an app password. Hosts are
`imap.gmail.com:993` and `smtp.gmail.com:587`.

**Any other provider**: find its IMAP/SMTP hosts (usually under "manual setup" or
"IMAP access" in the provider's docs). To discover the mail host for a domain:

```bash
node -e "require('dns').resolveMx('example.com', (e,r) => console.log(r))"
```

## Credentials

Add to `.env` (these are read by the **host**, like every other channel's
credentials — they are not OneCLI-managed and the container never sees them):

```bash
EMAIL_USER=agent@your-domain.com
EMAIL_PASSWORD=your-app-password
EMAIL_IMAP_HOST=imap.fastmail.com
EMAIL_SMTP_HOST=smtp.fastmail.com
```

The adapter returns `null` (channel disabled) unless `EMAIL_USER`,
`EMAIL_PASSWORD`, `EMAIL_IMAP_HOST`, and `EMAIL_SMTP_HOST` are all set.

### Optional settings (defaults shown)

| Variable | Default | Description |
|----------|---------|-------------|
| `EMAIL_IMAP_PORT` | `993` | IMAP port (SSL/TLS) |
| `EMAIL_SMTP_PORT` | `587` | SMTP port |
| `EMAIL_SMTP_SECURE` | `false` | `false` = STARTTLS (587); `true` = implicit TLS (465) |
| `EMAIL_POLL_INTERVAL_MS` | `60000` | How often to poll IMAP for new mail |
| `EMAIL_FROM_NAME` | `NanoClaw` | Display name on outgoing mail |
| `EMAIL_MAILBOX` | `INBOX` | IMAP mailbox to poll |
| `EMAIL_THREAD_DB` | `data/email-threads.db` | Host-side store of per-thread reply context |

### Restart

```bash
# macOS
launchctl kickstart -k gui/$(id -u)/com.nanoclaw

# Linux
systemctl --user restart nanoclaw
```

## Wiring

You need an agent group first. If you don't have one, run `/init-first-agent`
for your DM channel, then come back here.

Wire the mailbox to your agent group and allowlist your own email address:

```bash
pnpm exec tsx .claude/skills/add-email/scripts/wire-email.ts \
  --user-id email:you@example.com
```

This creates the email messaging group with the settings the shared-inbox model
needs (`is_group=1`, `unknown_sender_policy=strict`, wiring `engage_mode=pattern`
`engage_pattern=.`, `sender_scope=known`, `session_mode=per-thread`) and adds you
as an allowed sender. It auto-selects your only agent group, or prompts if you
have several (pass `--agent-group <id>` to skip the prompt). The mailbox address
is read from `.env` (`EMAIL_USER`); override with `--email`.

### Allowing more senders

Each person who should be able to email the agent must be an allowed sender — a
member of the agent group (owners/admins are implicitly allowed). The simplest
way, which creates the user record and the membership in one step, is to re-run
the wiring helper with their address:

```bash
pnpm exec tsx .claude/skills/add-email/scripts/wire-email.ts --user-id email:friend@example.com
```

It re-applies the same (idempotent) shared-inbox settings and adds the new
sender. No restart needed — the access gate checks membership on each inbound
email.

Alternatively, if that user has already emailed the agent at least once (so their
user record already exists), add the membership directly with `ncl` — note this
is approval-gated and takes the agent-group id:

```bash
ncl members add --user email:friend@example.com --group <agent-group-id>
```

To open the channel to anyone instead of keeping an allowlist (not recommended —
spam and prompt-injection exposure), re-run `wire-email.ts` with
`--sender-policy public`, or `--sender-policy request_approval` to be asked to
approve each new sender.

## Channel Info

- **type**: `email`
- **terminology**: an email *thread* (one conversation) → one NanoClaw session
- **supports-threads**: yes — the thread's root `Message-ID` is the session key
- **platform-id-format**: the mailbox address (e.g. `agent@your-domain.com`) — a
  single shared inbox for all email
- **user-id-format**: `email:{address}` — the sender's email address
- **how-to-find-id**: the sender's address is the part after `email:`; the
  mailbox is your `EMAIL_USER`
- **typical-use**: a personal assistant you (and a few allowlisted people) can
  email; long email threads become durable agent sessions
- **default-isolation**: allowlist (`strict`). One mailbox = one agent group;
  each thread is isolated as its own session

### Features

- Inbound: plain-text and HTML email (HTML is converted to text; quoted reply
  history is stripped so the agent sees just the new message)
- Inbound attachments and inline images — saved into the session inbox, passed
  to the agent as files
- Outbound: replies render Markdown to a `multipart/alternative` (text + HTML)
  email, threaded via `In-Reply-To` / `References`
- Outbound attachments — files the agent attaches to its reply are sent as email
  attachments
- Durable threading — per-thread reply context (recipient, subject, Message-ID
  chain) survives host restarts (stored in `EMAIL_THREAD_DB`)

Not supported in this version: composing new emails to arbitrary recipients
(reply-in-thread only), reply-all / multiple recipients, BCC, calendar invites.

## Security notes

- **Allowlist.** Keep `unknown_sender_policy=strict` unless you have a reason not
  to. Anyone can send mail to the address; strict means only senders you've added
  are ever processed.
- **Attachments from email are untrusted.** They're staged into the session
  inbox like any other channel's attachments; the same path-safety guards apply.
- **Spoofing.** Email `From` is trivially spoofable. The allowlist matches on the
  `From` address, so treat the allowlist as a convenience gate, not strong
  authentication. For higher assurance, use a provider/inbox that enforces
  SPF/DKIM/DMARC and consider a dedicated address only known to trusted senders.

## Next steps

If you're in the middle of `/setup`, return to the setup flow now. Otherwise,
send a test email from your allowlisted address to the mailbox — the agent should
reply in-thread within a poll interval (default 60s). See `VERIFY.md` for checks
and `REMOVE.md` to uninstall.

## Troubleshooting

### Adapter not starting — credentials missing

```bash
grep "Channel credentials missing" logs/nanoclaw.log | grep email
```

All four of `EMAIL_USER`, `EMAIL_PASSWORD`, `EMAIL_IMAP_HOST`, `EMAIL_SMTP_HOST`
must be present in `.env`.

### IMAP/SMTP errors

```bash
grep "\[email\]" logs/nanoclaw.log | tail -20
grep "\[email\]" logs/nanoclaw.error.log | tail -20
```

Common causes: wrong host/port, app password not generated, or
`EMAIL_SMTP_SECURE`/port mismatch (use `EMAIL_SMTP_SECURE=true` + port `465` for
implicit-TLS providers).

### Email arrives but the agent doesn't reply

1. Adapter started? `grep "Channel adapter started.*email" logs/nanoclaw.log`
2. Messaging group wired? `pnpm exec tsx scripts/q.ts data/v2.db "SELECT mg.platform_id, mga.agent_group_id, mga.session_mode FROM messaging_groups mg LEFT JOIN messaging_group_agents mga ON mga.messaging_group_id=mg.id WHERE mg.channel_type='email'"`
3. Sender allowlisted? Unknown senders are dropped under the strict policy —
   check `pnpm exec tsx scripts/q.ts data/v2.db "SELECT reason, sender_name FROM dropped_messages WHERE channel_type='email' ORDER BY rowid DESC LIMIT 5"` and add them (see "Allowing more senders").

### Replies aren't threaded / "no thread context"

The per-thread reply store lives at `EMAIL_THREAD_DB` (`data/email-threads.db`).
If it was deleted, replies to in-flight threads can't be reconstructed until the
next inbound message in that thread rebuilds the context. A `no thread context`
error in the logs for a brand-new outbound is expected only if you're trying to
send outside a reply flow (unsupported in this version).
