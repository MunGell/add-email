import { describe, it, expect } from 'vitest';

import {
  stripAngles,
  parseReferences,
  computeThreadId,
  extFromMime,
  stripQuotedHistory,
  extractDataUriImages,
  pickTextNode,
  decodeBuffer,
  htmlToPlain,
  mergeIds,
} from './host/channels/email.js';
import type { Attachment, BodyNode } from './host/channels/email.js';

describe('stripAngles', () => {
  it('removes surrounding angle brackets and trims', () => {
    expect(stripAngles('<abc@host>')).toBe('abc@host');
    expect(stripAngles('  <abc@host>  ')).toBe('abc@host');
  });
  it('passes through values without brackets', () => {
    expect(stripAngles('abc@host')).toBe('abc@host');
    expect(stripAngles('')).toBe('');
  });
});

describe('parseReferences', () => {
  it('extracts all ids oldest-first', () => {
    expect(parseReferences('<a@x> <b@y> <c@z>')).toEqual(['a@x', 'b@y', 'c@z']);
  });
  it('handles whitespace/newlines between ids', () => {
    expect(parseReferences('<a@x>\r\n <b@y>')).toEqual(['a@x', 'b@y']);
  });
  it('returns [] for empty / no ids', () => {
    expect(parseReferences('')).toEqual([]);
    expect(parseReferences('no ids here')).toEqual([]);
  });
});

describe('computeThreadId', () => {
  it('prefers the root of the References chain', () => {
    expect(computeThreadId(['root@x', 'mid@y'], 'mid@y', 'new@z')).toBe('root@x');
  });
  it('falls back to In-Reply-To, then to the message id', () => {
    expect(computeThreadId([], 'parent@y', 'new@z')).toBe('parent@y');
    expect(computeThreadId([], '', 'new@z')).toBe('new@z');
  });
});

describe('extFromMime', () => {
  it('derives the subtype as the extension', () => {
    expect(extFromMime('image/png')).toBe('png');
    expect(extFromMime('application/pdf')).toBe('pdf');
    expect(extFromMime('application/octet-stream')).toBe('octet-stream');
  });
  it('falls back to "bin" for malformed types', () => {
    expect(extFromMime('weird')).toBe('bin');
    expect(extFromMime('image/')).toBe('bin');
  });
});

describe('mergeIds', () => {
  it('appends new ids, preserves order, dedupes', () => {
    expect(mergeIds(['a'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(mergeIds([], ['x', 'x', 'y'])).toEqual(['x', 'y']);
  });
  it('ignores empty ids', () => {
    expect(mergeIds(['a'], ['', 'b'])).toEqual(['a', 'b']);
  });
});

describe('stripQuotedHistory', () => {
  it('truncates at an "On ... wrote:" attribution line', () => {
    const body = ['Thanks, that works!', '', 'On Mon, Jun 2, 2026 at 10:00 AM Alice <a@x> wrote:', '> previous'].join(
      '\n',
    );
    expect(stripQuotedHistory(body)).toBe('Thanks, that works!');
  });
  it('drops quoted ">" lines and the Outlook separator', () => {
    const body = ['New reply', '----- Original Message -----', 'old stuff'].join('\n');
    expect(stripQuotedHistory(body)).toBe('New reply');
    expect(stripQuotedHistory('hi\n> quoted\nbye')).toBe('hi\nbye');
  });
});

describe('extractDataUriImages', () => {
  it('pulls inline base64 images into attachments', () => {
    const out: Attachment[] = [];
    const html = '<p>see</p><img src="data:image/png;base64,QUJD" alt="x"><img src="data:image/gif;base64,REVG">';
    extractDataUriImages(html, out);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ name: 'inline-1.png', type: 'image', mimeType: 'image/png', data: 'QUJD' });
    expect(out[1]).toMatchObject({ name: 'inline-2.gif', mimeType: 'image/gif', data: 'REVG' });
  });
  it('leaves non-data images alone', () => {
    const out: Attachment[] = [];
    extractDataUriImages('<img src="https://x/y.png">', out);
    expect(out).toEqual([]);
  });
});

describe('pickTextNode', () => {
  const plain: BodyNode = { type: 'text/plain', part: '1' };
  const html: BodyNode = { type: 'text/html', part: '2' };
  it('prefers text/plain over text/html', () => {
    expect(pickTextNode([html, plain])).toBe(plain);
  });
  it('falls back to text/html when no plain part', () => {
    expect(pickTextNode([html])).toBe(html);
  });
  it('ignores parts marked as attachments and non-text parts', () => {
    const attached: BodyNode = { type: 'text/plain', part: '3', disposition: 'attachment' };
    expect(pickTextNode([attached, { type: 'image/png', part: '4' }])).toBeNull();
  });
});

describe('decodeBuffer', () => {
  it('decodes utf-8', () => {
    expect(decodeBuffer(Buffer.from('héllo', 'utf-8'), 'utf-8')).toBe('héllo');
  });
  it('decodes a non-utf charset', () => {
    expect(decodeBuffer(Buffer.from([0xe9]), 'latin1')).toBe('é'); // 0xE9 = é in ISO-8859-1
  });
  it('falls back to utf-8 on an unknown charset instead of throwing', () => {
    expect(decodeBuffer(Buffer.from('ok', 'utf-8'), 'totally-not-a-charset')).toBe('ok');
  });
});

describe('htmlToPlain', () => {
  it('extracts text, keeps link URLs and alt text, skips style/script', () => {
    const html =
      '<style>.x{}</style><script>bad()</script><p>Hello <a href="https://example.com">site</a></p>' +
      '<img alt="a chart" src="cid:1">';
    const text = htmlToPlain(html);
    expect(text).toContain('Hello');
    expect(text).toContain('https://example.com');
    expect(text).not.toContain('bad()');
    expect(text).not.toContain('.x{}');
  });
});
