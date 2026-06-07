import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { makeThreadStore } from './host/channels/email.js';
import type { ThreadStore } from './host/channels/email.js';

// The thread store uses the native better-sqlite3 driver. Skip (don't fail) when
// its binding can't load for the current runtime (e.g. a Node release newer than
// the installed better-sqlite3's prebuilts) — the logic is runtime-agnostic and
// runs wherever NanoClaw itself runs. Detect by actually instantiating a DB,
// which is what makeThreadStore does (a bare import doesn't trigger the binding
// load under vitest's module pipeline).
let bindingOk = true;
try {
  const { default: Database } = await import('better-sqlite3');
  new Database(':memory:').close();
} catch {
  bindingOk = false;
  console.warn('[thread-store.test] skipping: better-sqlite3 native binding unavailable in this runtime');
}

describe.skipIf(!bindingOk)('thread store', () => {
  let dir: string;
  let store: ThreadStore;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'email-threads-'));
    store = await makeThreadStore(join(dir, 'threads.db'));
  });

  afterAll(() => {
    store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('records a new thread', () => {
    store.recordInbound('root@x', {
      fromAddress: 'a@x.com',
      fromName: 'Alice',
      subject: 'Hi',
      messageId: 'root@x',
      references: [],
    });
    const row = store.get('root@x')!;
    expect(JSON.parse(row.message_ids)).toEqual(['root@x']);
    expect(row.to_address).toBe('a@x.com');
    expect(row.to_name).toBe('Alice');
    expect(row.subject).toBe('Hi');
  });

  it('merges References + new id on reply and updates the subject', () => {
    store.recordInbound('root@x', {
      fromAddress: 'a@x.com',
      fromName: 'Alice',
      subject: 'Re: Hi',
      messageId: 'm2@x',
      references: ['root@x'],
    });
    const row = store.get('root@x')!;
    expect(JSON.parse(row.message_ids)).toEqual(['root@x', 'm2@x']);
    expect(row.subject).toBe('Re: Hi');
  });

  it('appends our sent id so the next reply threads under it', () => {
    store.appendOutbound('root@x', 'reply1@me');
    const ids = JSON.parse(store.get('root@x')!.message_ids) as string[];
    expect(ids).toEqual(['root@x', 'm2@x', 'reply1@me']);
    // The adapter uses the last id as In-Reply-To for the next outbound.
    expect(ids[ids.length - 1]).toBe('reply1@me');
  });

  it('updates the recipient to the latest sender (multi-party thread)', () => {
    store.recordInbound('root@x', {
      fromAddress: 'bob@y.com',
      fromName: 'Bob',
      subject: 'Re: Hi',
      messageId: 'm3@y',
      references: ['root@x', 'm2@x'],
    });
    const row = store.get('root@x')!;
    expect(row.to_address).toBe('bob@y.com');
    expect(row.to_name).toBe('Bob');
    expect(JSON.parse(row.message_ids)).toEqual(['root@x', 'm2@x', 'reply1@me', 'm3@y']);
  });

  it('returns undefined for unknown threads and no-ops appendOutbound', () => {
    expect(store.get('missing@z')).toBeUndefined();
    expect(() => store.appendOutbound('missing@z', 'whatever@me')).not.toThrow();
    expect(store.get('missing@z')).toBeUndefined();
  });

  it('keeps threads independent (upsert per thread_id)', () => {
    store.recordInbound('other@w', {
      fromAddress: 'c@w.com',
      fromName: '',
      subject: 'Other',
      messageId: 'other@w',
      references: [],
    });
    expect(store.get('other@w')!.to_name).toBeNull(); // empty fromName → null
    expect(JSON.parse(store.get('root@x')!.message_ids)).toContain('m3@y');
  });
});
