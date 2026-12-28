import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { MinerTelemetry } from '../../types/api';
import { DownstreamWorkerTable, getTelemetryText, type DownstreamWorkerRow } from './DownstreamWorkerTable';

// `miner_telemetry` follows the JDC and tProxy client payloads.

function worker(identity: string, telemetry: unknown): DownstreamWorkerRow {
  return {
    connection_id: 1,
    channel_id: 1,
    channel_type: 'sv1',
    identity,
    management_ip: '192.168.1.20',
    miner_telemetry_status: 'matched',
    miner_telemetry: telemetry as MinerTelemetry,
    client_kind: null,
    estimated_hashrate: 1.1e14,
    hashrate_source: 'miner_telemetry',
    best_diff: null,
  };
}

test('getTelemetryText: only a non-blank string is kept, trimmed', () => {
  assert.equal(getTelemetryText('  Antminer '), 'Antminer');
  for (const missing of ['  ', null, undefined, 42, {}, ['Antminer']]) {
    assert.equal(getTelemetryText(missing), null);
  }
});

test('worker table: a wrong-typed telemetry text field does not break the table', () => {
  const html = renderToStaticMarkup(
    <DownstreamWorkerTable
      workers={[
        worker('acct.good', { make: 'Antminer', model: 'S21', firmware_version: '1.2.3' }),
        worker('acct.bad', { make: 42, model: { name: 'M50' }, firmware_version: ['1.0'] }),
      ]}
      sortKey="identity"
      sortDir="asc"
      onSort={() => {}}
    />,
  );

  assert.ok(html.includes('Antminer S21') && html.includes('1.2.3'));
  assert.ok(html.includes('acct.bad'));
});
