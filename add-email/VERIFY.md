# Verify Email

## 1. Check the adapter started

```bash
grep "Channel adapter started.*email" logs/nanoclaw.log | tail -1
```

Expected: `Channel adapter started { channel: 'email', type: 'email' }`
(you should also see `[email] adapter ready`).

## 2. Check IMAP/SMTP reachability

Uses the hosts from `.env`:

```bash
IMAP=$(grep '^EMAIL_IMAP_HOST=' .env | cut -d= -f2)
SMTP=$(grep '^EMAIL_SMTP_HOST=' .env | cut -d= -f2)
IMAP_PORT=$(grep '^EMAIL_IMAP_PORT=' .env | cut -d= -f2); IMAP_PORT=${IMAP_PORT:-993}
SMTP_PORT=$(grep '^EMAIL_SMTP_PORT=' .env | cut -d= -f2); SMTP_PORT=${SMTP_PORT:-587}

bash -c "echo >/dev/tcp/$IMAP/$IMAP_PORT" && echo "IMAP open" || echo "IMAP blocked"
bash -c "echo >/dev/tcp/$SMTP/$SMTP_PORT" && echo "SMTP open" || echo "SMTP blocked"
```

## 3. Check the wiring

```bash
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT mg.platform_id, mg.is_group, mg.unknown_sender_policy, mga.engage_mode, mga.session_mode, mga.agent_group_id
   FROM messaging_groups mg
   LEFT JOIN messaging_group_agents mga ON mga.messaging_group_id = mg.id
   WHERE mg.channel_type='email'"
```

Expected: one row with `is_group=1`, `unknown_sender_policy=strict`,
`engage_mode=pattern`, `session_mode=per-thread`, and a non-null
`agent_group_id`. If `agent_group_id` is empty, run `wire-email.ts` (see
SKILL.md → Wiring).

Confirm your address is allowlisted:

```bash
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT user_id, agent_group_id FROM agent_group_members WHERE user_id LIKE 'email:%'"
```

## 4. End-to-end message test

1. From your **allowlisted** address, send an email to the mailbox (`EMAIL_USER`).
2. Within one poll interval (default 60s) the agent should reply **in the same
   thread** — check your sent-folder/inbox for the reply, and that it threads
   under your original (same subject, `Re:` prefix).

If nothing arrives, check the logs:

```bash
grep "\[email\]" logs/nanoclaw.log | tail -20
grep "Message routed\|Message delivered" logs/nanoclaw.log | tail -10
```

## 5. Check thread → session mapping

After the exchange, each email thread should have its own session:

```bash
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT id, thread_id, agent_group_id FROM sessions WHERE messaging_group_id IN (SELECT id FROM messaging_groups WHERE channel_type='email') ORDER BY created_at DESC LIMIT 5"
```

Expected: `thread_id` is set (the root Message-ID), and a second, unrelated email
thread produces a *different* session row.

## 6. Check the per-thread reply store

```bash
ls -la data/email-threads.db
```

Expected: the file exists after the first inbound email. It holds the recipient,
subject, and Message-ID chain per thread so replies thread correctly across host
restarts.

## 7. Attachment round-trip (optional)

1. Email the agent with a file or image attached, and ask it to describe/use it.
2. The file should land under the session inbox:

```bash
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT json_extract(content,'$.attachments') FROM messages_in WHERE content LIKE '%attachments%' LIMIT 1" 2>/dev/null || true
# or inspect the session dir directly:
ls -R data/v2-sessions/*/*/inbox 2>/dev/null | head
```

(The host rewrites each attachment to `inbox/<message-id>/<filename>`, which the
agent reads at `/workspace/inbox/...`.)
