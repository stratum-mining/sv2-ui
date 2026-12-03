import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  AdvancedMiningConfigForm,
  createAdvancedMiningConfigValues,
  isAdvancedMiningConfigValid,
  parseAdvancedMiningConfigValues,
  setVardiffEnabled,
} from './mining/AdvancedMiningConfigForm';

test('creates advanced mining form values from shared defaults', () => {
  assert.deepEqual(createAdvancedMiningConfigValues(), {
    sharesPerMinute: '6',
    downstreamExtranonce2Size: '4',
    verifyPayout: true,
    enableVardiff: true,
  });
});

test('creates advanced mining form values from translator configuration', () => {
  assert.deepEqual(createAdvancedMiningConfigValues({
    enable_vardiff: false,
    aggregate_channels: false,
    verify_payout: false,
    min_hashrate: 100_000_000_000_000,
    shares_per_minute: 12.5,
    downstream_extranonce2_size: 8,
  }), {
    sharesPerMinute: '12.5',
    downstreamExtranonce2Size: '8',
    verifyPayout: false,
    enableVardiff: false,
  });
});

test('validates positive share rates and unsigned 16-bit extranonce2 sizes', () => {
  assert.equal(isAdvancedMiningConfigValid({
    sharesPerMinute: '6.5',
    downstreamExtranonce2Size: '65535',
    verifyPayout: true,
    enableVardiff: true,
  }), true);
  assert.equal(isAdvancedMiningConfigValid({
    sharesPerMinute: '0',
    downstreamExtranonce2Size: '8',
    verifyPayout: true,
    enableVardiff: true,
  }), false);
  assert.equal(isAdvancedMiningConfigValid({
    sharesPerMinute: '6.5',
    downstreamExtranonce2Size: '4.5',
    verifyPayout: true,
    enableVardiff: true,
  }), false);
  assert.equal(isAdvancedMiningConfigValid({
    sharesPerMinute: '6.5',
    downstreamExtranonce2Size: '65536',
    verifyPayout: true,
    enableVardiff: true,
  }), false);
  assert.equal(isAdvancedMiningConfigValid({
    sharesPerMinute: '6.5',
    downstreamExtranonce2Size: '1000000000000',
    verifyPayout: true,
    enableVardiff: true,
  }), false);
});

test('parses form values for translator configuration', () => {
  assert.deepEqual(parseAdvancedMiningConfigValues({
    sharesPerMinute: '12.5',
    downstreamExtranonce2Size: '8',
    verifyPayout: false,
    enableVardiff: false,
  }), {
    sharesPerMinute: 12.5,
    downstreamExtranonce2Size: 8,
    verifyPayout: false,
    enableVardiff: false,
  });
});

test('falls back to the default for an out-of-range extranonce2 size', () => {
  assert.equal(parseAdvancedMiningConfigValues({
    sharesPerMinute: '6',
    downstreamExtranonce2Size: '1000000000000',
    verifyPayout: true,
    enableVardiff: true,
  }).downstreamExtranonce2Size, 4);
});

test('turning vardiff off resets a share rate that could no longer be corrected', () => {
  const invalid = { ...createAdvancedMiningConfigValues(), sharesPerMinute: '0' };

  assert.deepEqual(setVardiffEnabled(invalid, false), {
    ...invalid,
    enableVardiff: false,
    sharesPerMinute: '6',
  });
  assert.equal(setVardiffEnabled({ ...invalid, sharesPerMinute: '12.5' }, false).sharesPerMinute, '12.5');
  assert.equal(setVardiffEnabled(invalid, true).sharesPerMinute, '0');
});

function renderForm(enableVardiff: boolean, showVardiff: boolean): string {
  return renderToStaticMarkup(createElement(AdvancedMiningConfigForm, {
    idPrefix: 'test',
    value: { ...createAdvancedMiningConfigValues(), enableVardiff },
    onChange: () => {},
    showVardiff,
  }));
}

test('locks the share rate only while the vardiff switch is shown and off', () => {
  const sharesInput = (html: string) =>
    html.match(/<input[^>]*id="test-shares-per-minute"[^>]*>/)?.[0] ?? '';

  assert.match(sharesInput(renderForm(false, true)), / disabled=""/);
  assert.doesNotMatch(sharesInput(renderForm(true, true)), / disabled=""/);
  assert.doesNotMatch(sharesInput(renderForm(false, false)), / disabled=""/);
  assert.doesNotMatch(renderForm(false, false), /test-vardiff-switch/);
});
