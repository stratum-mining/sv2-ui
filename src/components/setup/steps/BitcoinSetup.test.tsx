import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { BitcoinRpcDiscoveryResult } from '@/hooks/useBitcoinRpcDiscovery';
import { BitcoinSetup, discoveryPrefillNode } from './BitcoinSetup';
import { initialSetupData, type SetupData } from '../types';

const data: SetupData = {
  ...initialSetupData,
  mode: 'jd',
  bitcoin: { core_version: '31', network: 'mainnet', os: 'umbrel', customDataDir: '', socket_path: '~/.bitcoin/node.sock' },
};

const mainnetNode: BitcoinRpcDiscoveryResult = {
  valid: true,
  dataDir: '~/.bitcoin',
  network: 'mainnet',
  chain: 'main',
  version: 310000,
  initialBlockDownload: false,
};

const regtestNode: BitcoinRpcDiscoveryResult = {
  valid: true,
  dataDir: '~/regtest',
  network: 'regtest',
  chain: 'regtest',
  version: 310000,
  initialBlockDownload: true,
};

function render() {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <BitcoinSetup data={data} updateData={() => {}} onNext={() => {}} onBack={() => {}} />
    </QueryClientProvider>,
  );
}

test('the Bitcoin step does not ask for a version, because the node is what counts', () => {
  const html = render();
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(html, /Select a supported version/);
});

test('Continue waits for the node, even with a version saved before', () => {
  assert.match(render(), /<button[^>]*disabled=""[^>]*>Continue<\/button>/);
});

test('discovery does not replace the network chosen in the previous step', () => {
  assert.equal(discoveryPrefillNode([mainnetNode], 'regtest'), null);
});

test('discovery prefills from the chosen network when its node is found', () => {
  assert.equal(discoveryPrefillNode([mainnetNode, regtestNode], 'regtest'), regtestNode);
});

test('discovery prefers mainnet only when no network was chosen', () => {
  assert.equal(discoveryPrefillNode([regtestNode, mainnetNode], null), mainnetNode);
  assert.equal(discoveryPrefillNode([], null), null);
});
