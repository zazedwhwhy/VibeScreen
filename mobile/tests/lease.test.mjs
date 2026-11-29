import assert from 'node:assert/strict';
import test from 'node:test';
import { InputLease, leaseLifetimeMs } from '../src/lease.ts';

test('input leases expire and stale renewals cannot reopen input', () => {
  const lease = new InputLease();
  const now = 400;
  assert.equal(lease.get(now), undefined);
  assert.equal(lease.accept(2, now), true);
  assert.equal(lease.get(now + leaseLifetimeMs - 1), 2);
  assert.equal(lease.get(now + leaseLifetimeMs), undefined);
  assert.equal(lease.accept(2, now + leaseLifetimeMs), false);
  assert.equal(lease.accept(1, now + leaseLifetimeMs), false);
  assert.equal(lease.accept(3, now + leaseLifetimeMs), true);
  lease.revoke();
  assert.equal(lease.get(now + leaseLifetimeMs), undefined);
  assert.equal(lease.accept(3, now + leaseLifetimeMs), false);
  lease.revoke(true);
  assert.equal(lease.accept(1, now + leaseLifetimeMs), true);
});

test('advancing video without an input grant requests recovery once per stall', () => {
  const lease = new InputLease();
  assert.equal(lease.needsVideoRecovery(0), false);
  assert.equal(lease.needsVideoRecovery(3999), false);
  assert.equal(lease.needsVideoRecovery(4000), true);
  assert.equal(lease.needsVideoRecovery(13000), false);
  assert.equal(lease.get(13000), undefined);
  lease.accept(2, 14000);
  assert.equal(lease.needsVideoRecovery(14050), false);
  assert.equal(lease.needsVideoRecovery(16000), false);
  assert.equal(lease.needsVideoRecovery(20000), true);
  lease.revoke(true);
  assert.equal(lease.needsVideoRecovery(21000), false);
});
