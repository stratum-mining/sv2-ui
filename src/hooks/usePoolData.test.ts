import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import type {
  ExtendedChannelInfo,
  ServerChannelsResponse,
  ServerExtendedChannelInfo,
  ServerStandardChannelInfo,
  StandardChannelInfo,
} from '../types/api';
import { fetchAllSv2Clients, normalizeServerChannels } from './usePoolData';

// Fixtures follow the JDC `/clients/{id}/channels` and tProxy `/server/channels`
// payloads, typed so a change in the upstream shape fails the type check.

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const extendedChannel: ExtendedChannelInfo = {
  channel_id: 2,
  user_identity: 'acct.bitaxe',
  nominal_hashrate: 1.2e12,
  stable_hashrate: true,
  target_hex: '00000000ffff0000000000000000000000000000000000000000000000000000',
  requested_max_target_hex: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  extranonce_prefix_hex: '0000000100000002',
  full_extranonce_size: 16,
  rollable_extranonce_size: 8,
  expected_shares_per_minute: 6,
  shares_accepted: 120,
  shares_rejected: 0,
  shares_rejected_by_reason: {},
  share_work_sum: 7_864_320,
  last_share_sequence_number: 120,
  best_diff: 9_000_000,
  last_batch_accepted: 1,
  last_batch_work_sum: 65_536,
  share_batch_size: 1,
  blocks_found: 1,
};

const standardChannel: StandardChannelInfo = {
  channel_id: 1,
  user_identity: 'acct.s21',
  nominal_hashrate: 1.1e14,
  stable_hashrate: true,
  target_hex: '00000000ffff0000000000000000000000000000000000000000000000000000',
  requested_max_target_hex: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  extranonce_prefix_hex: '00000001000000020000000300000004',
  expected_shares_per_minute: 6,
  shares_accepted: 40,
  shares_rejected: 0,
  shares_rejected_by_reason: {},
  share_work_sum: 2_621_440,
  last_share_sequence_number: 40,
  best_diff: 2_500_000,
  last_batch_accepted: 1,
  last_batch_work_sum: 65_536,
  share_batch_size: 1,
  blocks_found: 0,
};

const serverExtendedChannel: ServerExtendedChannelInfo = {
  channel_id: 2,
  user_identity: 'acct.bitaxe',
  nominal_hashrate: 1.2e12,
  target_hex: '00000000ffff0000000000000000000000000000000000000000000000000000',
  extranonce_prefix_hex: '00000001',
  full_extranonce_size: 16,
  rollable_extranonce_size: 12,
  version_rolling: true,
  shares_acknowledged: 118,
  shares_submitted: 120,
  shares_rejected: 0,
  shares_rejected_by_reason: {},
  acknowledged_work_sum: 7_733_248,
  validated_work_sum: 7_864_320,
  best_diff: 9_000_000,
  blocks_found: 1,
};

const serverStandardChannel: ServerStandardChannelInfo = {
  channel_id: 1,
  user_identity: 'acct.s21',
  nominal_hashrate: 1.1e14,
  target_hex: '00000000ffff0000000000000000000000000000000000000000000000000000',
  extranonce_prefix_hex: '00000001',
  shares_acknowledged: 40,
  shares_submitted: 40,
  shares_rejected: 0,
  shares_rejected_by_reason: {},
  acknowledged_work_sum: 2_621_440,
  validated_work_sum: 2_621_440,
  best_diff: 2_500_000,
  blocks_found: 0,
};

const clientsPage = {
  offset: 0,
  limit: 100,
  total: 1,
  items: [{
    client_id: 1,
    client_kind: 'translator_proxy',
    extended_channels_count: 1,
    standard_channels_count: 1,
    total_hashrate: 1.2e12,
    management_ip: null,
    miner_telemetry_status: null,
    miner_telemetry: null,
  }],
};

function clientChannelsPage(extended: unknown, standard: unknown) {
  return {
    client_id: 1,
    offset: 0,
    limit: 100,
    total_extended: 1,
    total_standard: 1,
    extended_channels: extended,
    standard_channels: standard,
  };
}

function serverChannelsPage(extended: unknown, standard: unknown) {
  return {
    offset: 0,
    limit: 100,
    total_extended: 1,
    total_standard: 1,
    extended_channels: extended,
    standard_channels: standard,
  } as unknown as ServerChannelsResponse;
}

async function fetchClientWithChannels(channels: unknown) {
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    new Response(JSON.stringify(String(input).includes('/channels') ? channels : clientsPage))) as typeof fetch;

  const [client] = await fetchAllSv2Clients('/jdc-api/v1');
  return client;
}

test('fetchAllSv2Clients: a channel list that is not an array is treated as missing, the other list is kept', async () => {
  const badExtended = await fetchClientWithChannels(clientChannelsPage(null, [standardChannel]));
  assert.deepEqual(badExtended.extended_channels, []);
  assert.deepEqual(badExtended.standard_channels, [standardChannel]);

  const badStandard = await fetchClientWithChannels(clientChannelsPage([extendedChannel], { channel_id: 1 }));
  assert.deepEqual(badStandard.extended_channels, [extendedChannel]);
  assert.deepEqual(badStandard.standard_channels, []);
});

test('fetchAllSv2Clients: well-formed channel lists are unchanged', async () => {
  const client = await fetchClientWithChannels(clientChannelsPage([extendedChannel], [standardChannel]));

  assert.deepEqual(client.extended_channels, [extendedChannel]);
  assert.deepEqual(client.standard_channels, [standardChannel]);
});

test('normalizeServerChannels: each list is checked on its own and the paging fields are kept', () => {
  const badExtended = normalizeServerChannels(serverChannelsPage(null, [serverStandardChannel]));
  assert.deepEqual(badExtended.extended_channels, []);
  assert.deepEqual(badExtended.standard_channels, [serverStandardChannel]);

  const badStandard = normalizeServerChannels(serverChannelsPage([serverExtendedChannel], 42));
  assert.deepEqual(badStandard.extended_channels, [serverExtendedChannel]);
  assert.deepEqual(badStandard.standard_channels, []);
  assert.equal(badStandard.limit, 100);

  const wellFormed = serverChannelsPage([serverExtendedChannel], [serverStandardChannel]);
  assert.deepEqual(normalizeServerChannels(wellFormed), wellFormed);
});
