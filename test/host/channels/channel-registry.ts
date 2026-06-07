/**
 * VENDORED, DEV-ONLY stub of NanoClaw's `src/channels/channel-registry.ts`.
 * Not installed by the skill — present only for standalone typecheck/tests.
 * The real registry is what runs in NanoClaw; this keeps `registerChannelAdapter`
 * importable (and inspectable from tests) without the rest of the host.
 */
import type { ChannelAdapter, ChannelRegistration } from './adapter.js';

const registry = new Map<string, ChannelRegistration>();

export function registerChannelAdapter(name: string, registration: ChannelRegistration): void {
  registry.set(name, registration);
}

export function getRegisteredChannelNames(): string[] {
  return [...registry.keys()];
}

export function getChannelContainerConfig(name: string): ChannelRegistration['containerConfig'] {
  return registry.get(name)?.containerConfig;
}

export async function instantiate(name: string): Promise<ChannelAdapter | null> {
  const reg = registry.get(name);
  return reg ? await reg.factory() : null;
}
