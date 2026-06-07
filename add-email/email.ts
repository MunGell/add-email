/**
 * Email channel adapter (native, host-side).
 *
 * Bridges NanoClaw with a single IMAP/SMTP mailbox. The whole mailbox is one
 * "shared inbox" messaging group (platformId = the mailbox address) and each
 * email thread — keyed by the root Message-ID — becomes its own session, so
 * the agent converses over email threads exactly as it does over chat threads.
 *
 *   IMAP poll  → onInbound(mailbox, threadId = rootMessageId, { chat })
 *   agent reply → deliver() → SMTP, threaded via In-Reply-To / References
 *
 * Design notes (why this differs from a naive first cut):
 *   - The adapter runs on the HOST, not in the container. Inbound attachments
 *     are therefore emitted as base64 `data`; the host stages them into the
 *     per-session inbox (session-manager.ts) and rewrites `localPath`. The
 *     adapter never writes to the container's /workspace.
 *   - deliver() receives only (platformId, threadId, message) — no recipient,
 *     subject, or Message-ID chain. Those are reconstructed from a small
 *     SQLite store keyed by threadId, updated on every inbound message, so
 *     replies still thread correctly after a host restart.
 *   - Every inbound email sets isMention=true (it is, by definition, addressed
 *     to the bot) and isGroup=true (a shared inbox with many threads). Without
 *     isMention the router would silently drop the first email; isGroup lets
 *     the router auto-apply per-thread sessions (see router.ts).
 *
 * Required .env: EMAIL_USER, EMAIL_PASSWORD, EMAIL_IMAP_HOST, EMAIL_SMTP_HOST
 * Optional .env: EMAIL_IMAP_PORT (993), EMAIL_SMTP_PORT (587),
 *                EMAIL_SMTP_SECURE ("false" = STARTTLS; "true" = implicit TLS),
 *                EMAIL_POLL_INTERVAL_MS (60000), EMAIL_FROM_NAME (NanoClaw),
 *                EMAIL_MAILBOX (INBOX), EMAIL_THREAD_DB (data/email-threads.db)
 *
 * The factory returns null when credentials are missing, so NanoClaw skips the
 * channel gracefully — same behaviour as every other adapter.
 *
 * Source of truth: nanoclaw-email-channel repo (add-email/email.ts).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Readable } from 'node:stream';

import { convert } from 'html-to-text';
import iconv from 'iconv-lite';
import { ImapFlow } from 'imapflow';
import { marked } from 'marked';
import nodemailer from 'nodemailer';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type { ChannelAdapter, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';

const REQUIRED_ENV = ['EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_IMAP_HOST', 'EMAIL_SMTP_HOST'] as const;
const OPTIONAL_ENV = [
  'EMAIL_IMAP_PORT',
  'EMAIL_SMTP_PORT',
  'EMAIL_SMTP_SECURE',
  'EMAIL_POLL_INTERVAL_MS',
  'EMAIL_FROM_NAME',
  'EMAIL_MAILBOX',
  'EMAIL_THREAD_DB',
] as const;

type EmailEnv = { [K in (typeof REQUIRED_ENV)[number]]: string } & {
  [K in (typeof OPTIONAL_ENV)[number]]?: string;
};

interface Attachment {
  name: string;
  type: 'image' | 'file';
  mimeType: string;
  data: string; // base64 — host stages it into the session inbox
  size: number;
}

/** Minimal view of imapflow's bodyStructure tree (the fields we traverse). */
interface BodyNode {
  type?: string;
  part?: string;
  childNodes?: BodyNode[];
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  disposition?: string;
  id?: string;
  size?: number;
}

interface ThreadRow {
  thread_id: string;
  to_address: string;
  to_name: string | null;
  subject: string;
  message_ids: string; // JSON array of raw Message-IDs, oldest first
  updated_at: string;
}

// ── Header / id helpers ──────────────────────────────────────────────────────

function stripAngles(value: string): string {
  return value.trim().replace(/^</, '').replace(/>$/, '').trim();
}

/** All Message-IDs in a References header, oldest first. */
function parseReferences(header: string): string[] {
  const out: string[] = [];
  const re = /<([^>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header))) out.push(m[1].trim());
  return out;
}

/** Stable thread identity: the root of the References chain. */
function computeThreadId(references: string[], inReplyTo: string, messageId: string): string {
  if (references.length > 0) return references[0];
  if (inReplyTo) return inReplyTo;
  return messageId;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function extFromMime(mime: string): string {
  const sub = mime.split('/')[1]?.split(';')[0]?.trim();
  return sub && /^[a-z0-9.+-]+$/i.test(sub) ? sub : 'bin';
}

// ── Body extraction helpers ──────────────────────────────────────────────────

function* flattenParts(node: BodyNode): Generator<BodyNode> {
  if (node.childNodes && node.childNodes.length > 0) {
    for (const child of node.childNodes) yield* flattenParts(child);
  } else {
    yield node;
  }
}

/** Prefer text/plain, fall back to text/html; never an explicit attachment. */
function pickTextNode(leaves: BodyNode[]): BodyNode | null {
  const candidates = leaves.filter(
    (n) => (n.type === 'text/plain' || n.type === 'text/html') && n.disposition !== 'attachment',
  );
  return candidates.find((n) => n.type === 'text/plain') ?? candidates.find((n) => n.type === 'text/html') ?? null;
}

function decodeBuffer(buffer: Buffer, charset: string): string {
  try {
    if (!iconv.encodingExists(charset)) return buffer.toString('utf8');
    return iconv.decode(buffer, charset);
  } catch {
    return buffer.toString('utf8');
  }
}

function htmlToPlain(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'head', format: 'skip' },
      { selector: 'style', format: 'skip' },
      { selector: 'script', format: 'skip' },
    ],
  });
}

/** Pull `data:` URI images out of HTML into attachments (base64 passed through). */
function extractDataUriImages(html: string, out: Attachment[]): void {
  const re = /<img[^>]+src=["']data:(image\/[^;]+);base64,([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(html))) {
    const mime = m[1];
    const b64 = m[2];
    out.push({
      name: `inline-${++idx}.${extFromMime(mime)}`,
      type: 'image',
      mimeType: mime,
      data: b64,
      size: Math.floor((b64.length * 3) / 4),
    });
  }
}

/**
 * Best-effort removal of quoted reply history so the agent sees only the new
 * text. Heuristic, not a full MIME reply parser — good enough for v1.
 */
function stripQuotedHistory(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^On .+ wrote:$/i.test(trimmed)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(trimmed)) break;
    if (trimmed.startsWith('>')) continue;
    result.push(line);
  }
  return result.join('\n').trim();
}

function streamToBuffer(readable: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    readable.on('data', (chunk: Buffer) => chunks.push(chunk));
    readable.on('end', () => resolve(Buffer.concat(chunks)));
    readable.on('error', reject);
  });
}

// ── Per-thread reply context (durable across restarts) ───────────────────────

function mergeIds(existing: string[], incoming: string[]): string[] {
  const out = [...existing];
  for (const id of incoming) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

interface ThreadStore {
  recordInbound(
    threadId: string,
    info: { fromAddress: string; fromName: string; subject: string; messageId: string; references: string[] },
  ): void;
  get(threadId: string): ThreadRow | undefined;
  appendOutbound(threadId: string, messageId: string): void;
  close(): void;
}

async function makeThreadStore(dbPath: string): Promise<ThreadStore> {
  // Lazy-load the native driver: merely importing this module (e.g. to
  // register the channel, or to unit-test the pure helpers) shouldn't pull in
  // better-sqlite3's binding — only an actually-running email channel needs it.
  const { default: Database } = await import('better-sqlite3');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_threads (
      thread_id   TEXT PRIMARY KEY,
      to_address  TEXT NOT NULL,
      to_name     TEXT,
      subject     TEXT NOT NULL,
      message_ids TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )
  `);

  const selectStmt = db.prepare('SELECT * FROM email_threads WHERE thread_id = ?');
  const upsertStmt = db.prepare(`
    INSERT INTO email_threads (thread_id, to_address, to_name, subject, message_ids, updated_at)
    VALUES (@thread_id, @to_address, @to_name, @subject, @message_ids, @updated_at)
    ON CONFLICT(thread_id) DO UPDATE SET
      to_address  = excluded.to_address,
      to_name     = excluded.to_name,
      subject     = excluded.subject,
      message_ids = excluded.message_ids,
      updated_at  = excluded.updated_at
  `);
  const updateIdsStmt = db.prepare('UPDATE email_threads SET message_ids = ?, updated_at = ? WHERE thread_id = ?');

  return {
    recordInbound(threadId, info) {
      const existing = selectStmt.get(threadId) as ThreadRow | undefined;
      const prevIds = existing ? (JSON.parse(existing.message_ids) as string[]) : [];
      const ids = mergeIds(prevIds, [...info.references, info.messageId]);
      upsertStmt.run({
        thread_id: threadId,
        to_address: info.fromAddress,
        to_name: info.fromName || null,
        subject: info.subject,
        message_ids: JSON.stringify(ids),
        updated_at: new Date().toISOString(),
      });
    },
    get(threadId) {
      return selectStmt.get(threadId) as ThreadRow | undefined;
    },
    appendOutbound(threadId, messageId) {
      const existing = selectStmt.get(threadId) as ThreadRow | undefined;
      if (!existing) return;
      const ids = mergeIds(JSON.parse(existing.message_ids) as string[], [messageId]);
      updateIdsStmt.run(JSON.stringify(ids), new Date().toISOString(), threadId);
    },
    close() {
      db.close();
    },
  };
}

// ── Adapter ──────────────────────────────────────────────────────────────────

function createAdapter(env: EmailEnv): ChannelAdapter {
  const mailbox = env.EMAIL_MAILBOX || 'INBOX';
  const pollIntervalMs = parseInt(env.EMAIL_POLL_INTERVAL_MS || '60000', 10);
  const fromName = env.EMAIL_FROM_NAME || 'NanoClaw';
  const domain = env.EMAIL_USER.split('@')[1] || 'localhost';
  const threadDbPath = env.EMAIL_THREAD_DB || 'data/email-threads.db';

  let config: ChannelSetup | null = null;
  let threads: ThreadStore | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let connected = false;
  let lastConnectOk = true;
  let polling = false;

  function newImapClient(): ImapFlow {
    return new ImapFlow({
      host: env.EMAIL_IMAP_HOST,
      port: parseInt(env.EMAIL_IMAP_PORT || '993', 10),
      secure: true,
      auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD },
      logger: false,
    });
  }

  async function downloadPart(
    client: ImapFlow,
    uid: number,
    part: string,
  ): Promise<{ buffer: Buffer; charset?: string }> {
    const dl = await client.download(String(uid), part, { uid: true });
    const buffer = await streamToBuffer(dl.content);
    const meta = dl.meta as { charset?: string } | undefined;
    return { buffer, charset: meta?.charset };
  }

  async function extractContent(
    client: ImapFlow,
    uid: number,
    bodyStructure: unknown,
  ): Promise<{ text: string; attachments: Attachment[] }> {
    const attachments: Attachment[] = [];
    let text = '(email body could not be decoded)';

    try {
      const leaves = [...flattenParts(bodyStructure as BodyNode)];
      const textNode = pickTextNode(leaves);

      if (textNode) {
        const { buffer, charset: metaCharset } = await downloadPart(client, uid, textNode.part || '1');
        const charset = metaCharset || textNode.parameters?.charset || 'utf-8';
        let body = decodeBuffer(buffer, charset);
        if (textNode.type === 'text/html') {
          extractDataUriImages(body, attachments);
          body = body.replace(/<img[^>]*>/gi, '[inline image — see attachments]');
          text = htmlToPlain(body);
        } else {
          text = body;
        }
      }

      // Everything that isn't the chosen body part and looks like a file.
      for (const node of leaves) {
        if (node === textNode) continue;
        const filename = node.dispositionParameters?.filename || node.parameters?.name;
        const isAttachment = node.disposition === 'attachment';
        const isInlineFile = node.disposition === 'inline' && !!filename;
        const isBinary = !String(node.type || '').startsWith('text/');
        if (!(isAttachment || isInlineFile || isBinary)) continue;

        try {
          const { buffer } = await downloadPart(client, uid, node.part || '1');
          const mime = node.type || 'application/octet-stream';
          attachments.push({
            name: filename || `attachment-${attachments.length + 1}.${extFromMime(mime)}`,
            type: mime.startsWith('image/') ? 'image' : 'file',
            mimeType: mime,
            data: buffer.toString('base64'),
            size: buffer.length,
          });
        } catch (err) {
          log.warn('[email] attachment download failed', { part: node.part, err: errMsg(err) });
        }
      }
    } catch (err) {
      log.error('[email] content extraction failed', { uid, err: errMsg(err) });
    }

    return { text, attachments };
  }

  async function ingest(client: ImapFlow, uid: number): Promise<void> {
    const msg = await client.fetchOne(
      String(uid),
      { uid: true, envelope: true, bodyStructure: true, headers: ['references'] },
      { uid: true },
    );
    if (!msg || !msg.envelope) return;

    const envelope = msg.envelope;
    const messageId = stripAngles(envelope.messageId || '');
    const fromAddress = envelope.from?.[0]?.address || '';
    const fromName = envelope.from?.[0]?.name || '';
    const subject = envelope.subject || '(no subject)';
    const inReplyTo = stripAngles(envelope.inReplyTo || '');
    const references = parseReferences(msg.headers ? msg.headers.toString('utf8') : '');
    const threadId = computeThreadId(references, inReplyTo, messageId);

    const { text, attachments } = await extractContent(client, uid, msg.bodyStructure);

    // Persist reply context BEFORE handing off, so an outbound reply can thread
    // even if it arrives before the next inbound poll.
    threads?.recordInbound(threadId, { fromAddress, fromName, subject, messageId, references });

    const content: Record<string, unknown> = {
      text: stripQuotedHistory(text),
      sender: fromName || fromAddress,
      senderId: fromAddress,
      subject,
      messageId,
      references,
    };
    if (attachments.length > 0) content.attachments = attachments;

    await config!.onInbound(env.EMAIL_USER, threadId, {
      id: `email-${messageId || uid}`,
      kind: 'chat',
      content,
      timestamp: (envelope.date ? new Date(envelope.date) : new Date()).toISOString(),
      isGroup: true,
      isMention: true,
    });

    // Mark seen only after a successful handoff — a crash mid-ingest re-delivers
    // the message, and the stable `email-<messageId>` id dedups it downstream.
    await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
  }

  async function poll(): Promise<void> {
    if (polling || !connected) return;
    polling = true;
    const client = newImapClient();
    try {
      await client.connect();
      lastConnectOk = true;
      const lock = await client.getMailboxLock(mailbox);
      try {
        const uids = (await client.search({ seen: false }, { uid: true })) || [];
        for (const uid of uids) {
          await ingest(client, uid).catch((err) =>
            log.error('[email] failed to ingest message', { uid, err: errMsg(err) }),
          );
        }
      } finally {
        lock.release();
      }
    } catch (err) {
      lastConnectOk = false;
      log.error('[email] IMAP poll error', { err: errMsg(err) });
    } finally {
      await client.logout().catch(() => {});
      polling = false;
    }
  }

  function schedulePoll(): void {
    pollTimer = setTimeout(async () => {
      await poll();
      if (connected) schedulePoll();
    }, pollIntervalMs);
  }

  return {
    name: 'email',
    channelType: 'email',
    supportsThreads: true,

    async setup(setupConfig: ChannelSetup): Promise<void> {
      config = setupConfig;
      threads = await makeThreadStore(threadDbPath);
      connected = true;
      await poll();
      schedulePoll();
      log.info('[email] adapter ready', { mailbox, user: env.EMAIL_USER });
    },

    async teardown(): Promise<void> {
      connected = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      threads?.close();
      threads = null;
    },

    isConnected(): boolean {
      return connected && lastConnectOk;
    },

    async deliver(_platformId: string, threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      const ctx = threadId ? threads?.get(threadId) : undefined;
      if (!ctx) {
        // Reply-only design: every reply descends from an inbound message, so a
        // missing context means the store was lost or this is an unsupported
        // proactive send. Throw → NanoClaw retries, then marks it failed.
        throw new Error(`[email] no thread context for threadId=${threadId}`);
      }

      const content = (message.content ?? {}) as { text?: string };
      const text = typeof content.text === 'string' ? content.text : '';
      const files = message.files ?? [];
      if (!text && files.length === 0) return undefined;

      const ids = JSON.parse(ctx.message_ids) as string[];
      const inReplyTo = ids.length > 0 ? `<${ids[ids.length - 1]}>` : undefined;
      const references = ids.length > 0 ? ids.map((id) => `<${id}>`).join(' ') : undefined;
      const newMsgId = `<${randomBytes(12).toString('hex')}@${domain}>`;
      const subject = /^re:/i.test(ctx.subject) ? ctx.subject : `Re: ${ctx.subject}`;
      const htmlBody = text ? await marked.parse(text) : undefined;

      const transporter = nodemailer.createTransport({
        host: env.EMAIL_SMTP_HOST,
        port: parseInt(env.EMAIL_SMTP_PORT || '587', 10),
        secure: (env.EMAIL_SMTP_SECURE || 'false') === 'true',
        auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD },
      });

      try {
        await transporter.sendMail({
          from: `${fromName} <${env.EMAIL_USER}>`,
          to: ctx.to_name ? `${ctx.to_name} <${ctx.to_address}>` : ctx.to_address,
          subject,
          messageId: newMsgId,
          inReplyTo,
          references,
          text: text || undefined,
          html: htmlBody,
          ...(files.length > 0 ? { attachments: files.map((f) => ({ filename: f.filename, content: f.data })) } : {}),
        });
      } finally {
        transporter.close();
      }

      const bareId = stripAngles(newMsgId);
      threads?.appendOutbound(threadId!, bareId);
      return bareId;
    },
  };
}

registerChannelAdapter('email', {
  factory: () => {
    const env = readEnvFile([...REQUIRED_ENV, ...OPTIONAL_ENV]);
    if (!env.EMAIL_USER || !env.EMAIL_PASSWORD || !env.EMAIL_IMAP_HOST || !env.EMAIL_SMTP_HOST) {
      return null;
    }
    return createAdapter(env as EmailEnv);
  },
});

// Exported for unit tests (see the repo's test/). Importing this module for its
// exports does not connect to anything — the factory above only runs when
// NanoClaw initialises channels with credentials present.
export {
  stripAngles,
  parseReferences,
  computeThreadId,
  extFromMime,
  flattenParts,
  pickTextNode,
  decodeBuffer,
  htmlToPlain,
  extractDataUriImages,
  stripQuotedHistory,
  mergeIds,
  makeThreadStore,
};
export type { Attachment, BodyNode, ThreadRow, ThreadStore };
