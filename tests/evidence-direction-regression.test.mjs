import test from 'node:test';
import assert from 'node:assert/strict';
import { assertionFeatures, verifyClaims } from '../src/core/evidence-analysis.js';

const flagsOf = (sentence, value = '12%', time = '2024') => assertionFeatures(sentence, value, time).flags;

// Two independent hosts quote the same value; direction words decide whether they may corroborate each other.
function verifyPair(subject, metric, value, time, upQuote, otherQuote) {
  const rows = [
    { url: 'https://a.example.com/x', content: upQuote },
    { url: 'https://b.example.org/y', content: otherQuote }
  ];
  const out = verifyClaims(
    rows,
    rows.map((r) => ({ subject, metric, value, time, source_url: r.url, quote: r.content }))
  );
  const entry = out.claims[0].values[0];
  return { claim: out.claims[0], entry, flags: entry.evidence.map((e) => e.assertion.flags) };
}

test('verb "contracts" with a magnitude keeps a downward signal (paired with a rise it is direction_ambiguous)', () => {
  for (const [sentence, value, time] of [
    ['Acme supply rose 12% in 2024 as employment contracts 3%.', '12%', '2024'],
    ['Acme supply rose 12% in 2024 as employment contracts sharply.', '12%', '2024'],
    ['Acme supply rose 12% in 2024 as employment contracts by 3%.', '12%', '2024'],
    ['Acme supply rose 12% in 2024 as the supply chain contracts to 3%.', '12%', '2024']
  ]) {
    assert.ok(flagsOf(sentence, value, time).includes('direction_ambiguous'), sentence);
  }
});

test('verb "contracts" after a noun modifier is downward: "Acme supply contracts 12% in 2024"', () => {
  const { flags, claim } = verifyPair('Acme', 'supply', '12%', '2024',
    'Acme supply rose 12% in 2024.', 'Acme supply contracts 12% in 2024.');
  assert.ok(flags.every((f) => f.includes('direction_mismatch')), JSON.stringify(flags));
  assert.notEqual(claim.status, 'corroboration_candidate');
  assert.equal(claim.values[0].plain_assertion_count, 0);
});

test('verb "contracts" after "employment" is downward: "employment contracts 3% in 2023"', () => {
  for (const down of [
    'Acme employment contracts 3% in 2023.',
    'Acme employment contracts by 3% in 2023.',
    'Acme employment contracts sharply, 3% in 2023.'
  ]) {
    const { flags, claim } = verifyPair('Acme', 'employment', '3%', '2023',
      'Acme employment grew 3% in 2023.', down);
    assert.ok(flags.every((f) => f.includes('direction_mismatch')), down + ' ' + JSON.stringify(flags));
    assert.notEqual(claim.status, 'corroboration_candidate', down);
  }
});

test('two sources that both report contraction still corroborate each other', () => {
  const { claim, entry } = verifyPair('Acme', 'supply', '12%', '2024',
    'Acme supply contracts 12% in 2024.', 'Acme supply fell 12% in 2024.');
  assert.equal(claim.status, 'corroboration_candidate');
  assert.equal(entry.plain_assertion_count, 2);
});

test('noun "contracts" stays non-directional and does not block corroboration', () => {
  for (const sentence of [
    'Acme signed supply contracts in 2024, revenue 12%.',
    'Acme supply rose 12% in 2024 as employment contracts were renewed.',
    'Acme supply rose 12% in 2024 under supply contracts with the state.',
    'Acme supply rose 12% in 2024 thanks to the contracts.',
    'Acme supply rose 12% in 2024 on signed supply contracts worth $3m.'
  ]) {
    assert.ok(!flagsOf(sentence).includes('direction_ambiguous'), sentence);
  }
  const { claim, entry } = verifyPair('Acme', 'supply', '12%', '2024',
    'Acme supply rose 12% in 2024.', 'Acme supply rose 12% in 2024 on signed supply contracts.');
  assert.equal(claim.status, 'corroboration_candidate');
  assert.equal(entry.plain_assertion_count, 2);
});
