#!/usr/bin/env pnpm exec tsx
/**
 * Wire the email mailbox to an agent group with the settings the email
 * channel's "shared inbox" model needs.
 *
 * The email adapter routes every inbound message under a single platform_id
 * (the mailbox address) and uses the email thread's root Message-ID as the
 * thread id. For each thread to become its own session — and for the channel
 * to stay an allowlist rather than an open relay — the messaging group and the
 * wiring need non-default settings that `/init-first-agent` does not produce:
 *
 *   messaging_groups        is_group = 1               (shared inbox, many threads)
 *                           unknown_sender_policy      = strict   (allowlist)
 *   messaging_group_agents  engage_mode = 'pattern', engage_pattern = '.'
 *                           sender_scope = 'known'     (only allowlisted senders)
 *                           session_mode = 'per-thread' (one session per thread)
 *   agent_destinations      channel destination named 'email'    (so the agent can
 *                           address its reply back to the email thread; without it
 *                           the agent falls back to another destination, e.g. a
 *                           Telegram DM, and answers there instead)
 *
 * It also adds the operator as a member of the agent group so they pass the
 * access gate under the strict policy. Add more allowed senders later by
 * re-running with a different --user-id.
 *
 * This writes directly to the central DB (data/v2.db) with raw SQL against the
 * current schema, so it is self-contained and location-independent — it does
 * not import NanoClaw internals. Idempotent: safe to re-run.
 *
 * Usage (from the NanoClaw project root, after /add-email):
 *   pnpm exec tsx .claude/skills/add-email/scripts/wire-email.ts \
 *     --user-id email:you@example.com \
 *     [--email agent@your-domain.com]      # mailbox; default: EMAIL_USER from .env
 *     [--agent-group <id>]                 # default: sole agent group, else interactive
 *     [--display-name "Your Name"]
 *     [--sender-policy strict|request_approval|public]   # default: strict
 *     [--session-mode per-thread|shared]   # default: per-thread
 *     [--non-interactive]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import Database from 'better-sqlite3';

const DB_PATH = process.env.NANOCLAW_DB_PATH ?? path.join(process.cwd(), 'data', 'v2.db');

type SenderPolicy = 'strict' | 'request_approval' | 'public';
type SessionMode = 'per-thread' | 'shared';

interface Args {
  userId?: string;
  email?: string;
  agentGroupId?: string;
  displayName?: string;
  senderPolicy: SenderPolicy;
  sessionMode: SessionMode;
  interactive: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { senderPolicy: 'strict', sessionMode: 'per-thread', interactive: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const val = argv[i + 1];
    switch (flag) {
      case '--user-id':
        args.userId = val;
        i++;
        break;
      case '--email':
        args.email = val;
        i++;
        break;
      case '--agent-group':
        args.agentGroupId = val;
        i++;
        break;
      case '--display-name':
        args.displayName = val;
        i++;
        break;
      case '--sender-policy':
        if (val !== 'strict' && val !== 'request_approval' && val !== 'public') {
          throw new Error(`bad --sender-policy: ${val} (use strict | request_approval | public)`);
        }
        args.senderPolicy = val;
        i++;
        break;
      case '--session-mode':
        if (val !== 'per-thread' && val !== 'shared') throw new Error(`bad --session-mode: ${val}`);
        args.sessionMode = val;
        i++;
        break;
      case '--non-interactive':
        args.interactive = false;
        break;
      case '--help':
      case '-h':
        console.log('See .claude/skills/add-email/scripts/wire-email.ts header for usage.');
        process.exit(0);
    }
  }
  return args;
}

/** Minimal, dependency-free read of one key from the project .env. */
function readEnvValue(key: string): string | undefined {
  try {
    const content = readFileSync(path.join(process.cwd(), '.env'), 'utf-8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim() !== key) continue;
      let v = trimmed.slice(eq + 1).trim();
      if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        v = v.slice(1, -1);
      }
      return v || undefined;
    }
  } catch {
    /* no .env */
  }
  return undefined;
}

async function prompt(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(q, (a) => (rl.close(), resolve(a.trim()))));
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Mirror of core's destination-name normalizer (migration 004 / createMessagingGroupAgent). */
function normalizeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unnamed'
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date().toISOString();

  // Resolve the mailbox (platform_id). Must match what the adapter emits as
  // event.platformId, which is EMAIL_USER verbatim.
  const mailbox = args.email ?? readEnvValue('EMAIL_USER');
  if (!mailbox) {
    throw new Error('mailbox address unknown — pass --email or set EMAIL_USER in .env');
  }

  // Resolve the allowed sender (the operator's email identity).
  let userId = args.userId;
  if (!userId && args.interactive) {
    const a = await prompt('Your email address (the sender to allow): ');
    userId = a ? `email:${a.replace(/^email:/, '')}` : undefined;
  }
  if (!userId) throw new Error('--user-id is required (e.g. --user-id email:you@example.com)');
  if (!userId.startsWith('email:')) userId = `email:${userId}`;
  const displayName = args.displayName ?? userId.slice('email:'.length);

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');

  // Resolve the agent group.
  let agentGroupId = args.agentGroupId;
  if (!agentGroupId) {
    const agents = db.prepare('SELECT id, name, folder FROM agent_groups ORDER BY created_at ASC').all() as Array<{
      id: string;
      name: string;
      folder: string;
    }>;
    if (agents.length === 0) {
      throw new Error('no agent groups exist — run /init-first-agent first, then re-run this script');
    }
    if (agents.length === 1 || !args.interactive) {
      agentGroupId = agents[0].id;
      console.log(`Using agent group: ${agents[0].name} (${agentGroupId})`);
    } else {
      console.log('Agent groups:');
      agents.forEach((a, i) => console.log(`  ${i + 1}. ${a.name} (${a.id}) @ groups/${a.folder}`));
      const pick = await prompt('Pick one [1]: ');
      const idx = pick === '' ? 0 : parseInt(pick, 10) - 1;
      if (Number.isNaN(idx) || idx < 0 || idx >= agents.length) throw new Error('invalid choice');
      agentGroupId = agents[idx].id;
    }
  }
  const ag = db.prepare('SELECT id, name FROM agent_groups WHERE id = ?').get(agentGroupId) as
    | { id: string; name: string }
    | undefined;
  if (!ag) throw new Error(`no agent_group with id = ${agentGroupId}`);

  const tx = db.transaction(() => {
    // 1. User row (sender identity).
    db.prepare(
      'INSERT INTO users (id, kind, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
    ).run(userId, 'email', displayName, now);

    // 2. Membership so the operator passes the access gate under strict policy.
    db.prepare(
      'INSERT OR IGNORE INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, NULL, ?)',
    ).run(userId, ag.id, now);

    // 3. The shared-inbox messaging group (is_group=1 → per-thread sessions).
    const existingMg = db
      .prepare('SELECT id FROM messaging_groups WHERE channel_type = ? AND platform_id = ?')
      .get('email', mailbox) as { id: string } | undefined;
    let mgId: string;
    if (existingMg) {
      mgId = existingMg.id;
      db.prepare(
        "UPDATE messaging_groups SET is_group = 1, unknown_sender_policy = ?, name = COALESCE(name, 'Email') WHERE id = ?",
      ).run(args.senderPolicy, mgId);
    } else {
      mgId = generateId('mg');
      db.prepare(
        `INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at)
         VALUES (?, 'email', ?, 'Email', 1, ?, ?)`,
      ).run(mgId, mailbox, args.senderPolicy, now);
    }

    // 4. The wiring (engage on every email; one session per thread).
    const existingWire = db
      .prepare('SELECT id FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ?')
      .get(mgId, ag.id) as { id: string } | undefined;
    if (existingWire) {
      db.prepare(
        `UPDATE messaging_group_agents
           SET engage_mode = 'pattern', engage_pattern = '.', sender_scope = 'known',
               ignored_message_policy = 'accumulate', session_mode = ?
         WHERE id = ?`,
      ).run(args.sessionMode, existingWire.id);
    } else {
      db.prepare(
        `INSERT INTO messaging_group_agents
           (id, messaging_group_id, agent_group_id, engage_mode, engage_pattern, sender_scope,
            ignored_message_policy, session_mode, priority, created_at)
         VALUES (?, ?, ?, 'pattern', '.', 'known', 'accumulate', ?, 10, ?)`,
      ).run(generateId('mga'), mgId, ag.id, args.sessionMode, now);
    }

    // 5. Destination registration. The standard wiring path
    //    (createMessagingGroupAgent) auto-creates an agent_destinations row;
    //    since we insert the wiring directly we must too. Without it the agent
    //    has no `email` destination to address replies to, so it falls back to
    //    whatever destination it does have (e.g. a Telegram DM) and answers
    //    there instead of in the email thread. Mirrors core's logic and name
    //    normalization (migration 004 / createMessagingGroupAgent). Guarded:
    //    agent_destinations only exists when the agent-to-agent module is
    //    installed; without it there are no destinations and replies go to the
    //    session origin anyway, so skipping is correct.
    let destName: string | null = null;
    const hasDestinations = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_destinations'")
      .get();
    if (hasDestinations) {
      const existingDest = db
        .prepare(
          "SELECT local_name FROM agent_destinations WHERE agent_group_id = ? AND target_type = 'channel' AND target_id = ?",
        )
        .get(ag.id, mgId) as { local_name: string } | undefined;
      if (existingDest) {
        destName = existingDest.local_name;
      } else {
        const mgName = (
          db.prepare('SELECT name FROM messaging_groups WHERE id = ?').get(mgId) as { name: string | null }
        ).name;
        const base = normalizeName(mgName || `email-${mgId.slice(0, 8)}`);
        let localName = base;
        let suffix = 2;
        while (db.prepare('SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND local_name = ?').get(ag.id, localName)) {
          localName = `${base}-${suffix}`;
          suffix++;
        }
        db.prepare(
          `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
           VALUES (?, ?, 'channel', ?, ?)`,
        ).run(ag.id, localName, mgId, now);
        destName = localName;
      }
    }

    return { mgId, destName };
  });
  const { mgId, destName } = tx();

  console.log('');
  console.log('Email channel wired.');
  console.log(`  mailbox:      ${mailbox}  (messaging_group ${mgId})`);
  console.log(`  agent:        ${ag.name} (${ag.id})`);
  console.log(`  allowed:      ${userId}`);
  console.log(`  sender policy: ${args.senderPolicy}   session mode: ${args.sessionMode}`);
  if (destName) console.log(`  destination:  ${destName}  (the agent replies to="${destName}" → this thread)`);
  console.log('');
  console.log('Email that address from the allowed sender — the agent replies in-thread.');
  console.log('Add more senders by re-running this script with a different --user-id (it creates the user + membership).');
  db.close();
}

main().catch((err) => {
  console.error('FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
