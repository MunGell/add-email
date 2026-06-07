# Remove Email

## 1. Disable the adapter

Remove (or comment out) the import in `src/channels/index.ts`:

```typescript
// import './email.js';
```

## 2. Delete the adapter source

```bash
rm -f src/channels/email.ts
```

## 3. Remove credentials

Remove the `EMAIL_*` lines from `.env`:

```bash
EMAIL_USER
EMAIL_PASSWORD
EMAIL_IMAP_HOST
EMAIL_SMTP_HOST
# plus any optional EMAIL_* you set (EMAIL_IMAP_PORT, EMAIL_SMTP_PORT,
# EMAIL_SMTP_SECURE, EMAIL_POLL_INTERVAL_MS, EMAIL_FROM_NAME, EMAIL_MAILBOX,
# EMAIL_THREAD_DB)
```

(Leaving them in place also disables the channel, since `src/channels/email.ts`
is gone — but removing them keeps `.env` clean.)

## 4. Rebuild and restart

```bash
pnpm run build

# macOS
launchctl kickstart -k gui/$(id -u)/com.nanoclaw

# Linux
systemctl --user restart nanoclaw
```

## 5. Remove the packages (optional)

Only if no other customization uses them:

```bash
pnpm remove imapflow nodemailer marked html-to-text iconv-lite
pnpm remove -D @types/nodemailer @types/html-to-text
```

## 6. Remove the wiring and thread store (optional)

This deletes the email messaging group, its wiring, and the per-thread reply
context. The agent group and your other channels are untouched.

```bash
# Remove wiring + messaging group (replace <addr> with your EMAIL_USER)
pnpm exec tsx scripts/q.ts data/v2.db "DELETE FROM messaging_group_agents WHERE messaging_group_id IN (SELECT id FROM messaging_groups WHERE channel_type='email'); DELETE FROM messaging_groups WHERE channel_type='email'"

# Remove the host-side per-thread reply store
rm -f data/email-threads.db data/email-threads.db-wal data/email-threads.db-shm
```

> Leave these in place if you might reinstall — the wiring and thread history
> will be reused.

## Verification

After removal, confirm the adapter is no longer starting:

```bash
grep "email" logs/nanoclaw.log | tail -5
```

Expected: no `Channel adapter started { channel: 'email' }` entry after the last
restart.
