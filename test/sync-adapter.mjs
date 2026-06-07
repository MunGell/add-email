/**
 * Copy the real adapter (add-email/email.ts) into the vendored host mirror so it
 * resolves its `./adapter.js`, `./channel-registry.js`, `../env.js`, `../log.js`
 * imports against the stubs and can be typechecked / unit-tested standalone.
 *
 * The copy (test/host/channels/email.ts) is gitignored and regenerated here,
 * so there is never any drift from the shipped source.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'add-email', 'email.ts');
const dest = join(here, 'host', 'channels', 'email.ts');

mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);
console.log(`synced ${src} -> ${dest}`);
