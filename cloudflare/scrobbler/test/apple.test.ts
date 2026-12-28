import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findToken, tokenExpiry } from '../src/apple.ts';

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (exp: number) => `${encode({ alg: 'ES256', kid: 'key' })}.${encode({ iss: 'issuer', exp })}.${'s'.repeat(86)}`;

test('finds the longest-lived unexpired token in a script', () => {
  const [expired, short, long] = [token(1_000), token(3_000), token(4_000)];
  assert.equal(findToken(`a="${expired}",b="${short}",c="${long}"`, 2_000_000), long);
  assert.equal(findToken(`a="${expired}"`, 2_000_000), undefined);
});

test('reads when a token expires', () => {
  assert.equal(tokenExpiry(token(3_000)), 3_000_000);
  assert.equal(tokenExpiry('nonsense'), undefined);
  assert.equal(tokenExpiry(undefined), undefined);
});
