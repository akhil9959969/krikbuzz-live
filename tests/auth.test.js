'use strict';

// Unit tests for passwords and login tokens. No database needed.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hashPassword, verifyPassword, signToken, verifyToken, isValidEmail } = require('../src/auth');

test('a password verifies against its own hash', () => {
  const hash = hashPassword('correct horse battery');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('correct horse battery', hash), true);
  assert.equal(verifyPassword('wrong password', hash), false);
});

test('the same password hashes differently every time (random salt)', () => {
  const a = hashPassword('same-password');
  const b = hashPassword('same-password');
  assert.notEqual(a, b);
  assert.equal(verifyPassword('same-password', a), true);
  assert.equal(verifyPassword('same-password', b), true);
});

test('a token round-trips and keeps the user id and role', () => {
  const token = signToken({ id: 42, role: 'fan', name: 'Test Fan' });
  const payload = verifyToken(token);
  assert.equal(payload.sub, 42);
  assert.equal(payload.role, 'fan');
  assert.equal(payload.name, 'Test Fan');
});

test('editing the payload invalidates the signature', () => {
  const token = signToken({ id: 42, role: 'fan', name: 'Test Fan' });
  const [body, signature] = token.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  decoded.role = 'admin'; // the attack: make yourself an admin
  const forgedBody = Buffer.from(JSON.stringify(decoded)).toString('base64url');
  assert.equal(verifyToken(`${forgedBody}.${signature}`), null);
});

test('an expired token is rejected', () => {
  const token = signToken({ id: 1, role: 'fan', name: 'Old' }, -10);
  assert.equal(verifyToken(token), null);
});

test('junk tokens are rejected without throwing', () => {
  for (const value of ['', 'abc', 'a.b', 'a.b.c', null, undefined, '..']) {
    assert.equal(verifyToken(value), null);
  }
});

test('email validation accepts normal addresses and rejects rubbish', () => {
  assert.equal(isValidEmail('fan@example.com'), true);
  assert.equal(isValidEmail(' fan@example.co.in '), true);
  assert.equal(isValidEmail('not-an-email'), false);
  assert.equal(isValidEmail('a@b'), false);
  assert.equal(isValidEmail(''), false);
});
