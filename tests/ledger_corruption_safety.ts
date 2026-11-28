import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuditLedgerCorruptionError,
  appendLedgerEntry,
  createLedgerBackup,
  getLedgerEntries,
  runWithLedgerFile,
  verifyLedgerChain,
} from '../server/ledgerStore.ts';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-ledger-safety-'));
}

async function run(): Promise<void> {
  let passed = 0;
  let failed = 0;

  async function runTest(name: string, fn: () => void | Promise<void>) {
    try {
      await fn();
      passed += 1;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`  [FAIL] ${name}:`, (err as Error).message);
    }
  }

  console.log('=== AUDIT LEDGER CORRUPTION SAFETY REGRESSION TESTS ===');

  // 1. Missing ledger initializes cleanly to genesis state and accepts writes
  await runTest('1. Missing ledger initializes cleanly and verifies genesis + append', () => {
    const dir = makeTempDir();
    const ledgerFile = path.join(dir, 'missing_ledger.json');
    try {
      assert.equal(fs.existsSync(ledgerFile), false);
      runWithLedgerFile(ledgerFile, () => {
        const entries = getLedgerEntries();
        assert.deepEqual(entries, []);
        assert.equal(fs.existsSync(ledgerFile), true);

        const genesis = verifyLedgerChain();
        assert.equal(genesis.valid, true);
        assert.equal(genesis.total_entries, 0);

        const appended = appendLedgerEntry({
          event_type: 'CONTRACT_COMPILED',
          contract_id: 'SAFE-INIT-01',
          actor: 'demo.admin@northstar-demo.example',
          summary: 'Initial entry on missing ledger',
          snapshot: { rules_count: 3 },
        });
        assert.equal(appended.seq, 1);

        const verified = verifyLedgerChain();
        assert.equal(verified.valid, true);
        assert.equal(verified.total_entries, 1);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 2. Valid existing ledger reads, verifies, appends, and backs up cleanly
  await runTest('2. Valid existing ledger reads, verifies, appends, and backs up cleanly', () => {
    const dir = makeTempDir();
    const ledgerFile = path.join(dir, 'valid_ledger.json');
    try {
      runWithLedgerFile(ledgerFile, () => {
        appendLedgerEntry({
          event_type: 'CONTRACT_COMPILED',
          contract_id: 'SAFE-VALID-01',
          actor: 'demo.admin@northstar-demo.example',
          summary: 'Entry 1',
          snapshot: { step: 1 },
        });
        appendLedgerEntry({
          event_type: 'RULES_APPROVED',
          contract_id: 'SAFE-VALID-01',
          actor: 'demo.reviewer@northstar-demo.example',
          summary: 'Entry 2',
          snapshot: { approved: true },
        });

        const entries = getLedgerEntries();
        assert.equal(entries.length, 2);
        assert.equal(entries[1].prev_hash, entries[0].entry_hash);

        const verification = verifyLedgerChain();
        assert.equal(verification.valid, true);
        assert.equal(verification.total_entries, 2);
        assert.equal(verification.head_hash, entries[1].entry_hash);

        const backup = createLedgerBackup();
        assert.equal(backup.chain_valid, true);
        assert.equal(backup.entries_count, 2);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 3. Malformed JSON fails closed and preserves original file byte-for-byte
  await runTest('3. Malformed JSON fails closed on read/verify/write and preserves original file', () => {
    const dir = makeTempDir();
    const ledgerFile = path.join(dir, 'malformed_ledger.json');
    const rawCorrupted = '[{"seq": 1, "event_type": "CONTRACT_COMPILED", TRUNCATED_JSON';
    fs.writeFileSync(ledgerFile, rawCorrupted, 'utf-8');
    const originalHash = sha256File(ledgerFile);

    try {
      runWithLedgerFile(ledgerFile, () => {
        assert.throws(
          () => getLedgerEntries(),
          (err: unknown) => err instanceof AuditLedgerCorruptionError && err.code === 'AUDIT_LEDGER_CORRUPTED'
        );

        const verification = verifyLedgerChain();
        assert.equal(verification.valid, false);
        assert.match(verification.reason, /malformed JSON/i);

        assert.throws(
          () =>
            appendLedgerEntry({
              event_type: 'PAYOUT_CALCULATED',
              contract_id: 'SAFE-MALFORMED-01',
              actor: 'tester',
              summary: 'Must be refused',
              snapshot: { gross: '100.00' },
            }),
          (err: unknown) => err instanceof AuditLedgerCorruptionError && err.code === 'AUDIT_LEDGER_CORRUPTED'
        );

        assert.throws(
          () => createLedgerBackup(),
          (err: unknown) => err instanceof AuditLedgerCorruptionError
        );
      });

      // File must remain byte-for-byte intact for forensic investigation
      assert.equal(sha256File(ledgerFile), originalHash);
      assert.equal(fs.readFileSync(ledgerFile, 'utf-8'), rawCorrupted);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 4. Invalid ledger structures (object root, null root, invalid entry shape) fail closed
  await runTest('4. Invalid ledger structures fail closed and preserve original files', () => {
    const invalidPayloads = [
      '{}',
      'null',
      '"not-an-array"',
      JSON.stringify([{ seq: 1, event_type: 'CONTRACT_COMPILED' }]), // missing required hashes & snapshot
      JSON.stringify([
        {
          seq: 'not-a-number',
          timestamp: '2026-11-28T00:00:00.000Z',
          event_type: 'CONTRACT_COMPILED',
          contract_id: 'C1',
          actor: 'a',
          summary: 's',
          payload_hash: 'a'.repeat(64),
          prev_hash: '0'.repeat(64),
          entry_hash: 'b'.repeat(64),
          snapshot: {},
        },
      ]),
    ];

    for (let i = 0; i < invalidPayloads.length; i++) {
      const dir = makeTempDir();
      const ledgerFile = path.join(dir, `invalid_structure_${i}.json`);
      fs.writeFileSync(ledgerFile, invalidPayloads[i], 'utf-8');
      const originalHash = sha256File(ledgerFile);
      try {
        runWithLedgerFile(ledgerFile, () => {
          assert.throws(
            () => getLedgerEntries(),
            (err: unknown) => err instanceof AuditLedgerCorruptionError && err.code === 'AUDIT_LEDGER_CORRUPTED',
            `Expected AuditLedgerCorruptionError for payload #${i}`
          );

          const verification = verifyLedgerChain();
          assert.equal(verification.valid, false, `Expected invalid verification for payload #${i}`);

          assert.throws(
            () =>
              appendLedgerEntry({
                event_type: 'CONTRACT_COMPILED',
                contract_id: 'SAFE-STRUCT',
                actor: 'tester',
                summary: 'Must not overwrite invalid structure',
                snapshot: { ok: false },
              }),
            (err: unknown) => err instanceof AuditLedgerCorruptionError
          );
        });
        assert.equal(sha256File(ledgerFile), originalHash, `Original file #${i} must not be overwritten`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // 5. Hash-chain verification failure is detected and blocks subsequent writes & backups
  await runTest('5. Hash-chain verification failure blocks subsequent writes and preserves tampered file', () => {
    const dir = makeTempDir();
    const ledgerFile = path.join(dir, 'tampered_chain.json');
    try {
      runWithLedgerFile(ledgerFile, () => {
        appendLedgerEntry({
          event_type: 'CONTRACT_COMPILED',
          contract_id: 'SAFE-CHAIN-01',
          actor: 'demo.admin@northstar-demo.example',
          summary: 'Original entry 1',
          snapshot: { amount: '1000.00' },
        });
        appendLedgerEntry({
          event_type: 'PAYOUT_CALCULATED',
          contract_id: 'SAFE-CHAIN-01',
          actor: 'Python Decimal',
          summary: 'Original entry 2',
          snapshot: { creator: '700.00', studio: '300.00' },
        });

        // Tamper with entry 2 snapshot directly on disk
        const parsed = JSON.parse(fs.readFileSync(ledgerFile, 'utf-8'));
        parsed[1].snapshot.creator = '999.00';
        fs.writeFileSync(ledgerFile, JSON.stringify(parsed, null, 2), 'utf-8');
        const tamperedHash = sha256File(ledgerFile);

        const verification = verifyLedgerChain();
        assert.equal(verification.valid, false);
        assert.equal(verification.broken_at_seq, 2);
        assert.match(verification.reason, /Payload hash tamper/i);

        // Attempted write after corruption detection must fail closed
        assert.throws(
          () =>
            appendLedgerEntry({
              event_type: 'WEBHOOK_AUDITED',
              contract_id: 'SAFE-CHAIN-01',
              actor: 'Auditor',
              summary: 'Should fail on broken chain',
              snapshot: { status: 'DISCREPANCY' },
            }),
          (err: unknown) =>
            err instanceof AuditLedgerCorruptionError &&
            /Refusing to append to corrupted audit ledger/i.test(err.message)
        );

        // Attempted backup must also be refused
        assert.throws(() => createLedgerBackup(), /Refusing backup/i);

        // Tampered file must remain preserved byte-for-byte
        assert.equal(sha256File(ledgerFile), tamperedHash);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 6. Attempted write after empty-file corruption (0-byte existing file) fails closed
  await runTest('6. Existing 0-byte corrupted ledger fails closed without silent re-initialization', () => {
    const dir = makeTempDir();
    const ledgerFile = path.join(dir, 'empty_corrupt.json');
    fs.writeFileSync(ledgerFile, '', 'utf-8');
    const originalHash = sha256File(ledgerFile);
    try {
      runWithLedgerFile(ledgerFile, () => {
        const verification = verifyLedgerChain();
        assert.equal(verification.valid, false);

        assert.throws(
          () =>
            appendLedgerEntry({
              event_type: 'CONTRACT_COMPILED',
              contract_id: 'SAFE-ZERO-01',
              actor: 'tester',
              summary: 'Must not silently overwrite 0-byte existing ledger',
              snapshot: {},
            }),
          (err: unknown) => err instanceof AuditLedgerCorruptionError
        );
      });
      assert.equal(sha256File(ledgerFile), originalHash);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\nAudit Ledger Corruption Safety Summary: ${passed}/${passed + failed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Unexpected test runner error:', err);
  process.exit(1);
});
