import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesPhone, phoneDigits } from '../src/utils/phoneSearch.mjs';

test('el buscador acepta teléfonos completos y parciales escritos con separadores', () => {
  assert.ok(matchesPhone('+56 9 8765-4321', phoneDigits('+56 (9) 8765 4321')));
  assert.ok(matchesPhone('987654321', phoneDigits('+56 9 8765 4321')));
  assert.ok(matchesPhone(987654321, phoneDigits('65-43')));
  assert.equal(matchesPhone(null, '4321'), false);
  assert.equal(matchesPhone('+56 9 8765-4321', '1234'), false);
});
