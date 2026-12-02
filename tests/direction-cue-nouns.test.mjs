import test from 'node:test';
import assert from 'node:assert/strict';
import { assertionFeatures, verifyClaims } from '../src/core/evidence-analysis.js';

const flagsOf = (sentence) => assertionFeatures(sentence, '12%', '2024').flags;

test('noun "contract(s)" and seasonal "fall" do not make a rising clause direction_ambiguous', () => {
  for (const sentence of [
    'Acme revenue rose 12% in 2024 on new contracts.',
    'Sales rose 12% in 2024 under the contract.',
    'Sales rose 12% in 2024 after contract renewals.',
    'Sales rose 12% in 2024 from government contracts.',
    'Sales rose 12% in the fall of 2024.'
  ]) {
    assert.ok(!flagsOf(sentence).includes('direction_ambiguous'), sentence);
  }
});

test('genuine downward movement alongside a rise stays direction_ambiguous', () => {
  for (const sentence of [
    'Sales rose 12% in 2024, then fell.',
    'Sales rose 12% in 2024 despite the fall in prices.',
    'Sales rose 12% in 2024 before the fall of the dollar.',
    'Sales rose 12% in 2024 as margins fall.',
    'Sales rose 12% in 2024 as margins contract 3%.',
    'Sales rose 12% in 2024 as output contracts sharply.',
    'Sales rose 12% in 2024 as the economy contracted.'
  ]) {
    assert.ok(flagsOf(sentence).includes('direction_ambiguous'), sentence);
  }
});

test('evidence mentioning contracts still counts as a plain assertion in verifyClaims', () => {
  const rows = [
    { url: 'https://a.example.com/x', content: 'Acme revenue rose 12% in 2024 on new contracts.' },
    { url: 'https://b.example.org/y', content: 'Acme revenue rose 12% in 2024.' }
  ];
  const out = verifyClaims(
    rows,
    rows.map((r) => ({ subject: 'Acme', metric: 'revenue', value: '12%', time: '2024', source_url: r.url, quote: r.content }))
  );
  assert.equal(out.claims[0].status, 'corroboration_candidate');
  assert.equal(out.claims[0].values[0].plain_assertion_count, 2);
});
