import { expectBlockedNetworkRequest } from '../../no-net-connect';
import {
  defineDeclaredFetchBlockTest,
  defineSwallowedFetchBlockTest,
  defineSwallowedNodeHttpBlockTest,
  recordWorker,
} from './shared-worker.test-helper';

recordWorker();
defineSwallowedNodeHttpBlockTest();
defineSwallowedFetchBlockTest();
defineDeclaredFetchBlockTest(expectBlockedNetworkRequest);
