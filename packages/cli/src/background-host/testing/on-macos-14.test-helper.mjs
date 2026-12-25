import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

if (process.platform === 'darwin') {
  os.release = () => '23.0.0';
  syncBuiltinESMExports();
}
