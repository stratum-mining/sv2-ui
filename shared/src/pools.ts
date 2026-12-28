import type { PoolConfig } from './types.js';

export const BRAIINS_POOL_AUTHORITY_KEY = '9awtMD5KQgvRUh2yFbjVeT7b6hjipWcAsQHd6wEhgtDT9soosna';
export const BRAIINS_POOL_ADDRESS = 'stratum.braiins.com';
export const DMND_POOL_AUTHORITY_KEY = '9c44K6QVizyPWb9xfeqhckFRosxWwB3EfytGa4CfTdD526qb2QV';
export const DMND_POOL_ADDRESS = 'mining.dmnd.work';

// A pool is recognized by its authenticated identity, not a user-controlled
// name: it must match on BOTH address and authority public key, so a spoofed
// single field (address OR key) cannot pass for it.
function isPool(pool: PoolConfig | null, address: string, authorityKey: string): boolean {
  return (
    !!pool &&
    pool.address.trim().toLowerCase() === address &&
    pool.authority_public_key === authorityKey
  );
}

export function isBraiinsPool(pool: PoolConfig | null): boolean {
  return isPool(pool, BRAIINS_POOL_ADDRESS, BRAIINS_POOL_AUTHORITY_KEY);
}

// The pools a Translator can only mine on with one channel shared by all miners:
// - Braiins Pool allows a single channel per connection;
// - DMND closes a connection as soon as its last channel is closed, and a
//   Translator that gives each miner its own channel closes the one it holds
//   while idle right before it opens the first miner's (sv2-apps #1108).
export function shouldAggregateTranslatorChannels(pool: PoolConfig | null): boolean {
  return isBraiinsPool(pool) || isPool(pool, DMND_POOL_ADDRESS, DMND_POOL_AUTHORITY_KEY);
}

export function shouldAggregateTranslatorChannelsForPools(
  pools: readonly (PoolConfig | null | undefined)[],
): boolean {
  return pools.some((pool) => shouldAggregateTranslatorChannels(pool ?? null));
}

export function isFullDonationIdentity(userIdentity: string): boolean {
  return userIdentity === 'sri/donate' || /^sri\/donate\/[^/]+$/.test(userIdentity);
}
