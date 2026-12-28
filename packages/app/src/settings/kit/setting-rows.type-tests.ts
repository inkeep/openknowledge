import { expectTypeOf } from 'vitest';
import type { SettingSwitchRowProps } from './setting-rows';

type SwitchName = SettingSwitchRowProps['setting'];

expectTypeOf<'editor.wordWrap'>().toExtend<SwitchName>();
expectTypeOf<'validation.links'>().not.toExtend<SwitchName>();
