import {experimental_defineHostEntry} from '@get-bb/plugin-sdk/host';
import {hostContract} from './host-contract';
import {readOmpQuota} from './quota';

export default experimental_defineHostEntry({
  contract:hostContract,
  handlers:{ompQuota:(ids,context)=>readOmpQuota(ids,AbortSignal.any([context.signal,context.lifecycle.signal]))},
});