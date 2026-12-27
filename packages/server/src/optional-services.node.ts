import { loadMermaidWithHappyDom } from './mermaid-happy-dom.ts';
import { createMermaidFenceValidator } from './mermaid-validator.ts';

export { loadNativeWatcher } from './native-watcher.ts';

export const supportsParseWorkers = true;

export const validateMermaidFences = createMermaidFenceValidator(loadMermaidWithHappyDom);
