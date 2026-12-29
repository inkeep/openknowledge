import { defineConfig } from 'tsdown';
import { brainBundleGuard } from './scripts/brain-bundle-guard.ts';
import configs, { fromPackageSources, onlyUsedSources } from './tsdown.config.ts';

const standalone = configs[0];
if (!standalone) throw new Error('The standalone CLI bundler configuration is missing');

export default defineConfig({
  ...standalone,
  entry: { openknowledge: 'src/brain-bin.ts' },
  outDir: 'project',
  clean: true,
  treeshake: onlyUsedSources,
  inputOptions: fromPackageSources,
  plugins: [brainBundleGuard(), standalone.plugins],
});
