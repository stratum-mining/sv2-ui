import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateJdcConfig, generateTranslatorConfig, normalizeSetupData } from './config-generator.js';
import {
  BRAIINS_POOL_AUTHORITY_KEY,
  JDC_AUTHORITY_PUBLIC_KEY,
  formatSupportedVersions,
  rpcVersionToCoreVersion,
} from '@sv2-ui/shared';
import type { SetupData } from './types.js';

const BASE_DATA: SetupData = {
  miningMode: 'pool',
  mode: 'jd',
  miner_telemetry_cidr: '192.168.1.0/24',
  pool: {
    name: 'Custom Pool',
    address: 'pool.example.com',
    port: 34254,
    authority_public_key: 'authority-key',
    user_identity: 'miner.worker1',
  },
  fallbackPools: [],
  bitcoin: {
    network: 'testnet4',
    os: 'linux',
    customDataDir: '',
    socket_path: '/tmp/bitcoin.sock',
  },
  jdc: {
    jdc_signature: 'custom-miner-tag',
    coinbase_reward_address: 'tb1qexample',
  },
  translator: {
    enable_vardiff: true,
    aggregate_channels: false,
    min_hashrate: 100_000_000_000_000,
    shares_per_minute: 12.5,
    downstream_extranonce2_size: 8,
  },
};

const BASE_DATA_SOLO: SetupData = {
  ...BASE_DATA,
  miningMode: 'solo',
  pool: null,
};

const NO_JD_DATA: SetupData = {
  miningMode: 'pool',
  mode: 'no-jd',
  miner_telemetry_cidr: '192.168.1.0/24',
  pool: {
    name: 'Remote Pool',
    address: 'remote.pool.com',
    port: 3333,
    authority_public_key: 'remote-pool-key',
    user_identity: 'miner.solo',
  },
  fallbackPools: [],
  bitcoin: null,
  jdc: null,
  translator: {
    enable_vardiff: true,
    aggregate_channels: false,
    min_hashrate: 100_000_000_000_000,
    shares_per_minute: 6,
    downstream_extranonce2_size: 4,
  },
};

test('translator config uses advanced setup values', () => {
  const config = generateTranslatorConfig(BASE_DATA);

  assert.match(config, /min_individual_miner_hashrate = 100000000000000\.0/);
  assert.match(config, /downstream_extranonce2_size = 8/);
  assert.match(config, /shares_per_minute = 12\.5/);
  assert.match(config, /monitoring_cache_refresh_secs = 5/);
  assert.match(config, /\[miner_telemetry\]\ncidrs = \["192\.168\.1\.0\/24"\]/);
});

test('translator config omits payout verification for pool mining', () => {
  const config = generateTranslatorConfig(BASE_DATA);

  assert.doesNotMatch(config, /verify_payout/);
});

test('translator config enables payout verification for solo pool mining', () => {
  const config = generateTranslatorConfig({
    ...BASE_DATA,
    miningMode: 'solo',
    mode: 'no-jd',
    pool: {
      ...BASE_DATA.pool!,
      user_identity: 'tb1qexample',
    },
  });

  assert.match(config, /user_identity = "tb1qexample"/);
  assert.match(config, /verify_payout = true/);
});

test('translator config allows payout verification to be disabled for solo pool mining', () => {
  const config = generateTranslatorConfig({
    ...BASE_DATA,
    miningMode: 'solo',
    mode: 'no-jd',
    pool: {
      ...BASE_DATA.pool!,
      user_identity: 'tb1qexample',
    },
    translator: {
      ...BASE_DATA.translator!,
      verify_payout: false,
    },
  });

  assert.match(config, /verify_payout = false/);
});

test('translator config disables payout verification for full donation solo identities', () => {
  const config = generateTranslatorConfig({
    ...BASE_DATA,
    miningMode: 'solo',
    mode: 'no-jd',
    pool: {
      ...BASE_DATA.pool!,
      user_identity: 'sri/donate/worker1',
    },
  });

  assert.match(config, /user_identity = "sri\/donate\/worker1"/);
  assert.match(config, /verify_payout = false/);
});

test('translator config omits payout verification for sovereign solo mining', () => {
  const config = generateTranslatorConfig({
    ...BASE_DATA,
    miningMode: 'solo',
    pool: null,
    fallbackPools: [],
    jdc: {
      ...BASE_DATA.jdc!,
      jdc_signature: '',
    },
  });

  assert.match(config, /user_identity = "solo_miner"/);
  assert.doesNotMatch(config, /verify_payout/);
});

test('translator config turns vardiff off only for a no-JD setup that saved it off', () => {
  const vardiffOff = { ...NO_JD_DATA.translator!, enable_vardiff: false };

  assert.match(generateTranslatorConfig(NO_JD_DATA), /^enable_vardiff = true$/m);
  assert.match(
    generateTranslatorConfig({ ...NO_JD_DATA, translator: vardiffOff }),
    /^enable_vardiff = false$/m,
  );
  // The switch is not offered with Job Declaration, so a value saved before switching mode is ignored.
  assert.match(
    generateTranslatorConfig({ ...BASE_DATA, translator: vardiffOff }),
    /^enable_vardiff = true$/m,
  );
});

test('normalization keeps vardiff on when the saved value is missing', () => {
  const normalized = normalizeSetupData({
    ...NO_JD_DATA,
    translator: { ...NO_JD_DATA.translator, enable_vardiff: undefined },
  } as unknown as SetupData);

  assert.equal(normalized.translator?.enable_vardiff, true);
});

test('jdc config uses shared shares-per-minute and miner signature', () => {
  const config = generateJdcConfig(BASE_DATA);

  assert.ok(config);
  assert.match(config, /shares_per_minute = 12\.5/);
  assert.match(config, /reserved_downstream_rollable_extranonce_size = 8/);
  assert.match(config, /jdc_signature = "custom-miner-tag"/);
  assert.match(config, /monitoring_cache_refresh_secs = 5/);
  assert.match(config, /\[miner_telemetry\]\ncidrs = \["192\.168\.1\.0\/24"\]/);
});

test('jdc config presents a pre-issued certificate and never the authority secret key', () => {
  const config = generateJdcConfig(BASE_DATA);

  assert.ok(config);
  assert.match(config, /^static_private_key = "\w+"$/m);
  assert.match(config, /^certificate = "\w+"$/m);
  assert.match(config, new RegExp(`^authority_public_key = "${JDC_AUTHORITY_PUBLIC_KEY}"$`, 'm'));
  // JDC refuses to start when either of these is present.
  assert.doesNotMatch(config, /authority_secret_key|cert_validity_sec/);
});

test('jdc config writes the regtest network and reward address', () => {
  const config = generateJdcConfig({
    ...BASE_DATA,
    bitcoin: {
      ...BASE_DATA.bitcoin!,
      network: 'regtest',
      socket_path: '/tmp/bitcoin/regtest/node.sock',
    },
    jdc: {
      ...BASE_DATA.jdc!,
      coinbase_reward_address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
    },
  });

  assert.ok(config);
  assert.match(config, /network = "regtest"/);
  assert.match(
    config,
    /coinbase_reward_script = "addr\(bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080\)"/,
  );
});

test('miner telemetry config is omitted when LAN CIDR is blank', () => {
  const data = {
    ...BASE_DATA,
    miner_telemetry_cidr: '',
  };

  const translatorConfig = generateTranslatorConfig(data);
  const jdcConfig = generateJdcConfig(data);

  assert.doesNotMatch(translatorConfig, /\[miner_telemetry\]/);
  assert.ok(jdcConfig);
  assert.doesNotMatch(jdcConfig, /\[miner_telemetry\]/);
});

test('normalization backfills advanced defaults for old saved configs', () => {
  const data = {
    ...BASE_DATA,
    miner_telemetry_cidr: undefined,
    translator: {
      ...BASE_DATA.translator,
      min_hashrate: undefined,
      shares_per_minute: undefined,
      downstream_extranonce2_size: undefined,
    },
  } as unknown as SetupData;

  const normalized = normalizeSetupData(data);

  assert.ok(normalized.translator);
  assert.equal(normalized.translator.min_hashrate, 100_000_000_000_000);
  assert.equal(normalized.miner_telemetry_cidr, '');
  assert.equal(normalized.translator.shares_per_minute, 6);
  assert.equal(normalized.translator.downstream_extranonce2_size, 4);
  assert.equal('verify_payout' in normalized.translator, false);
});

test('normalization replaces an out-of-range downstream extranonce2 size', () => {
  const normalized = normalizeSetupData({
    ...BASE_DATA,
    translator: {
      ...BASE_DATA.translator!,
      downstream_extranonce2_size: 1_000_000_000_000,
    },
  });

  assert.equal(normalized.translator?.downstream_extranonce2_size, 4);
  assert.match(generateTranslatorConfig(normalized), /downstream_extranonce2_size = 4/);
});

test('normalization backfills payout verification only for solo pool mining', () => {
  const normalized = normalizeSetupData({
    ...BASE_DATA,
    miningMode: 'solo',
    mode: 'no-jd',
    pool: {
      ...BASE_DATA.pool!,
      user_identity: 'tb1qexample',
    },
  });

  assert.ok(normalized.translator);
  assert.equal(normalized.translator.verify_payout, true);
});

test('normalization migrates legacy translator identity into primary and fallback pools', () => {
  const data = {
    ...BASE_DATA,
    pool: {
      name: 'Legacy Primary',
      address: 'legacy.primary',
      port: 3333,
      authority_public_key: 'legacy-primary-key',
    },
    fallbackPool: {
      name: 'Legacy Fallback',
      address: 'legacy.fallback',
      port: 4444,
      authority_public_key: 'legacy-fallback-key',
    },
    fallbackPools: undefined,
    translator: {
      ...BASE_DATA.translator,
      user_identity: 'legacy.worker',
    },
  } as unknown as SetupData;

  const normalized = normalizeSetupData(data);

  assert.equal(normalized.pool?.user_identity, 'legacy.worker');
  assert.equal(normalized.fallbackPools.length, 1);
  assert.equal(normalized.fallbackPools[0].user_identity, 'legacy.worker');
  assert.equal('fallbackPool' in normalized, false);
  assert.equal('user_identity' in normalized.translator!, false);
});

test('normalization migrates legacy jdc identity to the pool without changing pool-mode signature', () => {
  const data = {
    ...BASE_DATA,
    pool: {
      name: 'Legacy Primary',
      address: 'legacy.primary',
      port: 3333,
      authority_public_key: 'legacy-primary-key',
    },
    jdc: {
      user_identity: 'legacy.pool.worker',
      jdc_signature: '',
      coinbase_reward_address: 'tb1qexample',
    },
  } as unknown as SetupData;

  const normalized = normalizeSetupData(data);

  assert.equal(normalized.pool?.user_identity, 'legacy.pool.worker');
  assert.equal(normalized.jdc?.jdc_signature, '');
});

test('normalization preserves legacy sovereign solo identity as signature fallback', () => {
  const data = {
    ...BASE_DATA_SOLO,
    mode: 'jd',
    jdc: {
      user_identity: 'legacy_solo_miner',
      jdc_signature: '',
      coinbase_reward_address: 'tb1qexample',
    },
  } as unknown as SetupData;

  const normalized = normalizeSetupData(data);

  assert.equal(normalized.pool, null);
  assert.equal(normalized.fallbackPools.length, 0);
  assert.equal(normalized.jdc?.jdc_signature, 'legacy_solo_miner');
});

test('normalization enables translator aggregation when a fallback pool requires it', () => {
  const normalized = normalizeSetupData({
    ...NO_JD_DATA,
    fallbackPools: [
      {
        name: 'Braiins Pool',
        address: 'stratum.braiins.com',
        port: 3333,
        authority_public_key: BRAIINS_POOL_AUTHORITY_KEY,
        user_identity: 'miner.fallback',
      },
    ],
  });

  assert.equal(normalized.translator?.aggregate_channels, true);
});

test('normalization does not aggregate a pool that only matches Braiins by address', () => {
  const normalized = normalizeSetupData({
    ...NO_JD_DATA,
    fallbackPools: [
      {
        name: 'Braiins Pool',
        address: 'stratum.braiins.com',
        port: 3333,
        authority_public_key: 'fallback-key',
        user_identity: 'miner.fallback',
      },
    ],
  });

  assert.equal(normalized.translator?.aggregate_channels, false,
    'a wrong authority key must not trigger aggregation even on the Braiins address');
});

test('translator puts user_identity inside [[upstreams]] for JD mode', () => {
  const config = generateTranslatorConfig(BASE_DATA);
  const upstreamIdx = config.indexOf('[[upstreams]]');
  const identityIdx = config.indexOf('user_identity');

  assert.ok(identityIdx > upstreamIdx);
  assert.equal(config.slice(0, upstreamIdx).includes('user_identity'), false);
  assert.match(config, /\[\[upstreams\]\][\s\S]*user_identity = "miner\.worker1"/);
});

test('jdc in pool mode puts user_identity inside [[upstreams]]', () => {
  const config = generateJdcConfig(BASE_DATA);

  assert.ok(config);
  const upstreamIdx = config.indexOf('[[upstreams]]');
  const identityIdx = config.indexOf('user_identity');

  assert.ok(identityIdx > upstreamIdx);
  assert.equal(config.slice(0, upstreamIdx).includes('user_identity'), false);
  assert.match(config, /\[\[upstreams\]\][\s\S]*user_identity = "miner\.worker1"/);
});

test('jdc config uses a custom JD port and defaults fallbacks to 3334', () => {
  const config = generateJdcConfig({
    ...BASE_DATA,
    pool: {
      ...BASE_DATA.pool!,
      jds_port: 3337,
    },
    fallbackPools: [
      {
        name: 'Fallback Pool',
        address: 'fallback.pool.com',
        port: 4444,
        authority_public_key: 'fallback-key',
        user_identity: 'miner.fallback',
      },
    ],
  });

  assert.ok(config);
  const fallbackIndex = config.indexOf('pool_address = "fallback.pool.com"');

  assert.ok(fallbackIndex > 0);
  assert.match(config.slice(0, fallbackIndex), /jds_port = 3337/);
  assert.match(config.slice(fallbackIndex), /jds_port = 3334/);
});

test('jdc config names no Bitcoin Core version, which JDC reads from the node', () => {
  // Setups saved by releases that wrote the version still carry it.
  const savedWithVersion = {
    ...BASE_DATA,
    bitcoin: { ...BASE_DATA.bitcoin!, core_version: '31' },
  } as SetupData;

  for (const data of [BASE_DATA, savedWithVersion]) {
    const config = generateJdcConfig(data);

    assert.ok(config);
    assert.match(config, /\[template_provider_type\.BitcoinCoreIpc\]\nnetwork = "testnet4"\n/);
    assert.doesNotMatch(config, /^version\s*=/m);
  }
});

test('a node reporting Bitcoin Core 32.x over RPC is recognized as supported', () => {
  assert.equal(rpcVersionToCoreVersion(320100), '32');
  assert.equal(rpcVersionToCoreVersion(330000), null);
  assert.equal(formatSupportedVersions(), '30.x, 31.x, or 32.x');
});

test('jdc in solo mode omits user_identity entirely', () => {
  const config = generateJdcConfig(BASE_DATA_SOLO);

  assert.ok(config);
  assert.doesNotMatch(config, /user_identity/);
  assert.match(config, /upstreams = \[\]/);
});

test('jdc in solo mode emits upstreams before miner telemetry table', () => {
  const config = generateJdcConfig(BASE_DATA_SOLO);

  assert.ok(config);

  const upstreamsIndex = config.indexOf('upstreams = []');
  const telemetryIndex = config.indexOf('[miner_telemetry]');

  assert.notEqual(upstreamsIndex, -1);
  assert.notEqual(telemetryIndex, -1);
  assert.ok(upstreamsIndex < telemetryIndex);
});

test('no-jd mode: translator uses new format (user_identity inside [[upstreams]])', () => {
  const config = generateTranslatorConfig(NO_JD_DATA);
  const upstreamIdx = config.indexOf('[[upstreams]]');
  const identityIdx = config.indexOf('user_identity');

  assert.ok(identityIdx > upstreamIdx);
  assert.match(config, /\[\[upstreams\]\][\s\S]*user_identity = "miner\.solo"/);
});

test('no-jd mode: translator emits fallback upstreams after the primary pool', () => {
  const config = generateTranslatorConfig({
    ...NO_JD_DATA,
    fallbackPools: [
      {
        name: 'Fallback Pool',
        address: 'fallback.pool.com',
        port: 4444,
        authority_public_key: 'fallback-key',
        user_identity: 'miner.fallback',
      },
    ],
  });

  const primaryIdx = config.indexOf('address = "remote.pool.com"');
  const fallbackIdx = config.indexOf('address = "fallback.pool.com"');

  assert.ok(primaryIdx > 0);
  assert.ok(fallbackIdx > primaryIdx);
  assert.match(config, /address = "remote\.pool\.com"[\s\S]*user_identity = "miner\.solo"/);
  assert.match(config, /address = "fallback\.pool\.com"[\s\S]*user_identity = "miner\.fallback"/);
});

test('jdc config emits fallback upstreams after the primary pool', () => {
  const config = generateJdcConfig({
    ...BASE_DATA,
    fallbackPools: [
      {
        name: 'Fallback Pool',
        address: 'fallback.pool.com',
        port: 4444,
        authority_public_key: 'fallback-key',
        user_identity: 'miner.fallback',
      },
    ],
  });

  assert.ok(config);
  const primaryIdx = config.indexOf('pool_address = "pool.example.com"');
  const fallbackIdx = config.indexOf('pool_address = "fallback.pool.com"');

  assert.ok(primaryIdx > 0);
  assert.ok(fallbackIdx > primaryIdx);
  assert.match(config, /pool_address = "pool\.example\.com"[\s\S]*user_identity = "miner\.worker1"/);
  assert.match(config, /pool_address = "fallback\.pool\.com"[\s\S]*user_identity = "miner\.fallback"/);
});

test('translator config serializes exponential min hashrates as valid TOML', () => {
  const config = generateTranslatorConfig({
    ...NO_JD_DATA,
    translator: {
      ...NO_JD_DATA.translator!,
      min_hashrate: 1e21,
    },
  });

  assert.match(config, /min_individual_miner_hashrate = 1e\+21$/m);
  assert.doesNotMatch(
    config,
    /^min_individual_miner_hashrate = [^\n]*e[+-]\d+\.0$/m,
  );
});

test('translator config serializes fractional min hashrates without appending .0', () => {
  const config = generateTranslatorConfig({
    ...NO_JD_DATA,
    translator: {
      ...NO_JD_DATA.translator!,
      min_hashrate: 1.5,
    },
  });

  assert.match(config, /min_individual_miner_hashrate = 1\.5$/m);
});

test('translator config serializes integer min hashrates with .0 suffix', () => {
  const config = generateTranslatorConfig({
    ...NO_JD_DATA,
    translator: {
      ...NO_JD_DATA.translator!,
      min_hashrate: 100_000_000_000_000,
    },
  });

  assert.match(config, /min_individual_miner_hashrate = 100000000000000\.0$/m);
});
