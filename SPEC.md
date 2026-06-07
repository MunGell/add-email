# NanoClaw Email Channel Adapter — Specification

**Status:** as built. This documents the implemented adapter; the source of
truth is [`add-email/email.ts`](add-email/email.ts) (and the wiring helper
[`add-email/scripts/wire-email.ts`](add-email/scripts/wire-email.ts)). Code
snippets below are illustrative, not authoritative.

## Overview

A native email channel for NanoClaw, implemented as a `ChannelAdapter` — the
same interface used by Telegram, WhatsApp, and DeltaChat. It polls a mailbox over
**IMAP** (inbound) and sends replies over **SMTP** (outbound), integrating with
NanoClaw's routing, session, and delivery systems with no core-code changes. The
whole mailbox is one "shared inbox" and **each email thread becomes its own agent
session**.

- **Providers:** any IMAP/SMTP mailbox (e.g. Fastmail, Gmail), using a dedicated
  agent address such as `agent@your-domain.com`.
- **Protocol:** IMAP (inbound poll) + SMTP (outbound).
- **Libraries:** `imapflow`, `nodemailer`, `marked`, `html-to-text`,
  `iconv-lite` (runtime); `better-sqlite3` for the per-thread reply store
  (already a NanoClaw dependency).

## Design decisions

| Decision | Choice | Why |
|----------|--------|-----|
| Conversation model | **Single shared inbox** — `platform_id` = the mailbox address; one messaging group for all email | Mirrors how threaded channels (Slack/Discord) map: one channel, many threads. Wire it once. |
| Session granularity | **Each thread = a session** (`supportsThreads: true`, thread id = root `Message-ID`) | The agent converses over an email thread exactly as it does a chat thread. |
| Access | **Allowlist by default** (`unknown_sender_policy = strict`) | Email is open to the world; only senders you add are answered. |
| Where it runs | **Host-side** (in the NanoClaw process, not the container) | The adapter does all IMAP/SMTP; credentials live in host `.env` and never reach the container. |
| Agent scope | **Reply-in-thread only** | Composing new emails to arbitrary recipients would need recipient selection + container-side sending — out of scope for this version. |

## Architecture

```
Fastmail/Gmail IMAP
      │  poll (unseen)
      ▼
EmailChannelAdapter.poll() ──► onInbound(mailbox, threadId, message)
      │                              │
      │ (per-thread reply store)     ▼
      │                        NanoClaw router → messages_in → wake container
      ▼                              │
  data/email-threads.db             ▼
      ▲                        agent-runner → messages_out
      │  resolve recipient/subject/  │
      │  Message-ID chain            ▼
EmailChannelAdapter.deliver() ◄── NanoClaw delivery loop
      │
      ▼
   SMTP (threaded reply)
```

The adapter has two responsibilities — receive email (call `onInbound`) and send
email (SMTP in `deliver`). Routing, DB writes, and container lifecycle are
NanoClaw's. Two host-side concerns the adapter owns and that shaped the design:

1. **Inbound attachments are emitted as base64**, not written to disk by the
   adapter — the host stages them into the per-session inbox (the adapter runs on
   the host and has no `/workspace`).
2. **A durable per-thread store** reconstructs outbound threading headers, since
   `deliver()` is given only `(platformId, threadId, message)`.

## Routing model

How email maps onto NanoClaw's entity model:

- **`messaging_groups`** — one row, `channel_type='email'`,
  `platform_id=<mailbox address>`, `is_group=1`, `unknown_sender_policy='strict'`.
  `platform_id` matches what the adapter emits as `event.platformId` (the mailbox
  address contains `@`, so it is never channel-prefixed).
- **`thread_id`** — the thread's root `Message-ID`. With `supportsThreads: true`
  and `is_group=1`, the router assigns each thread its own session.
- **User identity** — `email:<sender address>`. The access gate decides who is
  answered.
- **Allowlist** — `unknown_sender_policy='strict'` on the messaging group plus
  `sender_scope='known'` on the wiring; allowed senders are members (or
  owner/admin) of the agent group. Unknown senders are dropped silently.
- **Wiring** — `engage_mode='pattern'`, `engage_pattern='.'` (every email
  engages, subject to the access gate), `session_mode='per-thread'`.

[`scripts/wire-email.ts`](add-email/scripts/wire-email.ts) creates this exact
configuration (messaging group + wiring + membership) in one step.

## Repository layout

This repo is self-contained — it holds both the adapter source and the skill
that installs it.

```
nanoclaw-email-channel/
  add-email/                 ← the skill (the only part installed into NanoClaw)
    SKILL.md                 ← install + wiring instructions (run via /add-email)
    REMOVE.md                ← uninstall
    VERIFY.md                ← post-install checks
    email.ts                 ← the adapter (copied to src/channels/email.ts)
    scripts/wire-email.ts    ← one-shot wiring helper (shared-inbox settings)
  test/                      ← dev only; never installed
    helpers.test.ts          ← parsing/charset/threading unit tests
    thread-store.test.ts     ← reply-store unit tests
    sync-adapter.mjs         ← copies email.ts into the host mirror before checks
    host/                    ← vendored stubs of the NanoClaw host modules
  package.json tsconfig.json vitest.config.ts pnpm-workspace.yaml
  README.md SPEC.md
```

When `/add-email` runs it copies `add-email/email.ts` to
`src/channels/email.ts` and adds `import './email.js';` to
`src/channels/index.ts`. NanoClaw's own build compiles it alongside the other
adapters. Upgrades never touch `src/channels/email.ts` (it doesn't exist
upstream); re-running the skill re-appends the import if an upgrade overwrites
`index.ts`.

## Channel adapter interface

The adapter implements `ChannelAdapter` from `./adapter.js`:

```typescript
class EmailChannelAdapter implements ChannelAdapter {
  name = 'email';
  channelType = 'email';
  supportsThreads = true;            // email threads are the conversation unit

  setup(config: ChannelSetup): Promise<void>;
  teardown(): Promise<void>;
  isConnected(): boolean;
  deliver(platformId, threadId, message): Promise<string | undefined>;
}
```

`ChannelSetup` provides `onInbound`, `onInboundEvent`, `onMetadata`, and
`onAction`; this adapter only needs **`onInbound`** — calling it routes the email
into the correct session.

Registration takes no `containerConfig` (the container does no email I/O):

```typescript
registerChannelAdapter('email', {
  factory: () => {
    const env = readEnvFile([...REQUIRED_ENV, ...OPTIONAL_ENV]);
    if (!env.EMAIL_USER || !env.EMAIL_PASSWORD || !env.EMAIL_IMAP_HOST || !env.EMAIL_SMTP_HOST) {
      return null; // missing credentials → channel disabled, like every other adapter
    }
    return createAdapter(env);
  },
});
```

## Inbound (IMAP → `onInbound`)

1. Every `EMAIL_POLL_INTERVAL_MS`, open a fresh IMAP connection, search the
   mailbox for **unseen** messages, ingest each, then mark it `\Seen` — only
   after a successful handoff, so a crash mid-ingest re-delivers (and the stable
   `email-<messageId>` id dedupes downstream).
2. Read fields from the IMAP **envelope** (`messageId`, `from`, `subject`,
   `inReplyTo`, `date`) and parse the **References** header for the chain.
3. Compute the thread id (see [Thread ID](#thread-id)).
4. Extract the body: prefer `text/plain`, else `text/html` converted to text
   (`html-to-text`), with quoted reply history stripped. Charset is decoded with
   `iconv-lite`.
5. Collect attachments (and inline `data:` images) as **base64**.

`onInbound` is then called with `platformId = EMAIL_USER`, the thread id, and:

```jsonc
{
  "text": "plain-text body (quoted history stripped)",
  "sender": "Alice",                       // display name, or address if none
  "senderId": "alice@example.com",         // → user id email:alice@example.com
  "subject": "Re: project update",
  "messageId": "abc123@example.com",       // raw, no angle brackets
  "references": ["root@example.com", "prev@example.com"],
  "attachments": [                          // present only when attachments exist
    { "name": "chart.png", "type": "image", "mimeType": "image/png", "data": "<base64>", "size": 20480 }
  ]
}
```

The message is flagged `isGroup: true` and `isMention: true`. `isMention: true`
is required: it lets the router engage on every email and lets the first email
bootstrap the channel (without it the router would drop unaddressed mail).

**Attachments:** the adapter emits `{ name, type, mimeType, data, size }` with
`data` base64-encoded. NanoClaw's host (`session-manager.ts`) writes each into
`inbox/<message-id>/<filename>`, rewrites it to `localPath`, and drops `data`;
the agent reads it at `/workspace/inbox/...`. The adapter never writes container
paths itself.

## Outbound (`deliver` → SMTP)

`deliver(platformId, threadId, message)`:

1. Look up the thread's reply context (recipient, subject, Message-ID chain) in
   the per-thread store. If none exists, throw — NanoClaw retries, then marks the
   message failed. (Reply-only: every reply descends from an inbound message.)
2. Build threading headers: `In-Reply-To` = the most recent Message-ID;
   `References` = the full chain. Add a `Re:` subject prefix if absent.
3. Render the agent's Markdown reply to a `multipart/alternative` body (plain text
   + HTML via `marked`). Outbound files (`message.files`) become email
   attachments.
4. Send via `nodemailer`, append the new Message-ID to the thread (so the next
   reply threads under it), and return the bare Message-ID.

NanoClaw writes outbound content as `{ "text": "agent reply in markdown" }`.

## Per-thread reply store

`deliver()` receives no recipient, subject, or Message-ID chain — only
`(platformId, threadId, message)`. Those are reconstructed from a small SQLite
store keyed by thread id, updated on every inbound message and persisted at
`EMAIL_THREAD_DB` (default `data/email-threads.db`). This survives host restarts,
so replies thread correctly even after a restart mid-conversation.
`better-sqlite3` is loaded lazily — only a running email channel pulls in the
native driver.

```sql
CREATE TABLE IF NOT EXISTS email_threads (
  thread_id   TEXT PRIMARY KEY,
  to_address  TEXT NOT NULL,
  to_name     TEXT,
  subject     TEXT NOT NULL,
  message_ids TEXT NOT NULL,   -- JSON array of raw Message-IDs, oldest first
  updated_at  TEXT NOT NULL
);
```

On each inbound message the row is upserted (recipient/subject refreshed to the
latest sender, the new Message-ID merged into the chain). On each outbound send
the sent Message-ID is appended.

## Thread ID

Thread identity must be stable across every message in a thread. Use the **root
Message-ID** — the oldest entry in the `References` chain:

```typescript
function computeThreadId(references: string[], inReplyTo: string, messageId: string): string {
  if (references.length > 0) return references[0]; // oldest = root
  if (inReplyTo) return inReplyTo;                 // single-level reply
  return messageId;                                // new thread
}
```

All IDs are stripped of angle brackets (`<abc@def>` → `abc@def`).

## Configuration

All via the host `.env` (read by the adapter on the host; the container never
sees these):

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `EMAIL_USER` | yes | — | Mailbox address; also the messaging-group `platform_id` |
| `EMAIL_PASSWORD` | yes | — | App password |
| `EMAIL_IMAP_HOST` | yes | — | IMAP host |
| `EMAIL_SMTP_HOST` | yes | — | SMTP host |
| `EMAIL_IMAP_PORT` | no | `993` | IMAP port (SSL/TLS) |
| `EMAIL_SMTP_PORT` | no | `587` | SMTP port |
| `EMAIL_SMTP_SECURE` | no | `false` | `false` = STARTTLS (587); `true` = implicit TLS (465) |
| `EMAIL_POLL_INTERVAL_MS` | no | `60000` | IMAP poll interval |
| `EMAIL_FROM_NAME` | no | `NanoClaw` | Display name on outgoing mail |
| `EMAIL_MAILBOX` | no | `INBOX` | IMAP mailbox to poll |
| `EMAIL_THREAD_DB` | no | `data/email-threads.db` | Per-thread reply store path |

The factory returns `null` (channel disabled) unless all four required vars are
set.

## Installation

The adapter is installed via the `add-email` skill (`SKILL.md`). Summary:

1. Copy the bundled adapter: `cp .claude/skills/add-email/email.ts src/channels/email.ts`
2. Append `import './email.js';` to `src/channels/index.ts`
3. Install pinned dependencies (pnpm; versions chosen to satisfy NanoClaw's
   `minimumReleaseAge` supply-chain gate):
   ```bash
   pnpm add imapflow@1.3.5 nodemailer@8.0.10 marked@18.0.4 html-to-text@10.0.0 iconv-lite@0.7.2
   pnpm add -D @types/nodemailer@8.0.0 @types/html-to-text@9.0.4
   ```
   (`imapflow`, `marked`, `iconv-lite` ship their own types; `better-sqlite3` is
   already present in NanoClaw.)
4. Add the `.env` keys above, `pnpm run build`, and restart the service.
5. Wire the mailbox and allowlist your address:
   ```bash
   pnpm exec tsx .claude/skills/add-email/scripts/wire-email.ts --user-id email:you@example.com
   ```

## Testing

The repo typechecks and unit-tests the adapter standalone. `test/host/` vendors
small stubs of the NanoClaw host modules the adapter imports
(`adapter.ts`, `channel-registry.ts`, `env.ts`, `log.ts`), and
`test/sync-adapter.mjs` copies `add-email/email.ts` into that mirror so its
imports resolve.

```bash
pnpm install      # builds better-sqlite3's native binding
pnpm typecheck    # tsc --noEmit against the vendored host contract
pnpm test         # vitest: parsing/charset/threading helpers + the reply store
```

The helper functions and the thread store are exported from `email.ts` for unit
testing. The thread-store tests use the native `better-sqlite3` driver and skip
automatically if its binding can't load for the current Node version; the helper
tests have no native dependency. To verify against the real host interfaces
(not the stubs), drop `email.ts` into a NanoClaw checkout's `src/channels/` and
run that project's `pnpm run build`.

## Error handling

| Scenario | Handling |
|----------|----------|
| Required `EMAIL_*` not set | Factory returns `null`; channel disabled silently |
| IMAP connection failure | Logged; retried on the next poll; `isConnected()` reflects last poll |
| SMTP send failure | `deliver()` throws; NanoClaw retries up to 3× then marks failed |
| Malformed / undecodable body | `text: "(email body could not be decoded)"`, continue |
| Attachment download failure | Logged with the part id; other attachments still delivered |
| Duplicate message | `onInbound` id is `email-<messageId>`; deduped by `messages_in` primary key |
| Outbound with no thread context | `deliver()` throws (unsupported proactive send); retried then failed |

## Limitations

- **Reply-in-thread only** — no composing new emails to arbitrary recipients.
- **No reply-all / CC / BCC** — replies go to the latest sender in the thread.
- **Lossy text extraction** — HTML is converted to text and quoted history is
  stripped heuristically, so the agent sees just the new message.
- **Spoofing** — the `From` header is trivially spoofable; the allowlist is a
  convenience gate, not strong authentication. Prefer a mailbox/provider that
  enforces SPF/DKIM/DMARC.
