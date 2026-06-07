/**
 * VENDORED, DEV-ONLY stub of NanoClaw's `src/log.ts`.
 * Not installed by the skill — present only for standalone typecheck/tests.
 * No-op logger matching the call signatures the adapter uses.
 */
type Meta = Record<string, unknown>;

export const log = {
  info: (_message: string, _meta?: Meta): void => {},
  warn: (_message: string, _meta?: Meta): void => {},
  error: (_message: string, _meta?: Meta): void => {},
  debug: (_message: string, _meta?: Meta): void => {},
};
