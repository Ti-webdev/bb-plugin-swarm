import {defineRpcContract} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {selector} from './policy';

export const hostContract=defineRpcContract({
  ompQuota:{input:z.array(selector).min(1).max(13),output:z.array(z.number().min(0).max(100).nullable()).min(1).max(13)},
});