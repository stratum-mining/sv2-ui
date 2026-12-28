import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { BRAIINS_POOL_ADDRESS, BRAIINS_POOL_AUTHORITY_KEY, type PoolConfig } from '@sv2-ui/shared';
import { POOL_MINING_NO_JD, knownPoolToConfig } from '@/lib/pools';
import { PoolIdentityFields } from './PoolIdentityFields';

function render(pool: PoolConfig) {
  return renderToStaticMarkup(
    <PoolIdentityFields pool={pool} miningMode="pool" network="mainnet" idPrefix="pool" onChange={() => {}} />,
  );
}

test('the exact-username warning is for Braiins Pool, not for every pool that aggregates channels', () => {
  const dmnd = POOL_MINING_NO_JD.find((pool) => pool.id === 'dmnd');
  assert.ok(dmnd);
  const braiins: PoolConfig = {
    name: 'My pool',
    address: BRAIINS_POOL_ADDRESS,
    port: 3333,
    authority_public_key: BRAIINS_POOL_AUTHORITY_KEY,
    user_identity: '',
  };

  assert.match(render(braiins), /exact username from your Braiins Pool account/);
  const dmndHtml = render(knownPoolToConfig(dmnd));
  assert.doesNotMatch(dmndHtml, /Braiins/);
  assert.match(dmndHtml, /PPLNS password from your DMND account/);
});
