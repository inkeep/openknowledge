import { t } from '@lingui/core/macro';
import { componentNames } from '../components/property-labels';
import type { BlockChainEntry } from '../extensions/selection-state-plugin.ts';
import { getDescriptor } from '../registry/index.ts';

interface EntryLabelOptions {
  unregisteredSuffix?: boolean;
}

export function getEntryLabel(
  entry: Pick<BlockChainEntry, 'componentName'>,
  opts: EntryLabelOptions = {},
): string {
  const descriptor = getDescriptor(entry.componentName);
  if (descriptor.name === '*') {
    const componentName = entry.componentName;
    return opts.unregisteredSuffix ? t`${componentName} (unregistered)` : componentName;
  }
  const name = descriptor.displayName ?? descriptor.name;
  const message = componentNames.get(name);
  return message ? t(message) : name;
}
