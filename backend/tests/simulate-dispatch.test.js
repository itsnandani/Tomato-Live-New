/**
 * Security & target-validation tests for backend/scripts/simulate-dispatch.js.
 * Pure unit tests + safe CLI guard tests (zero DB connections, zero network calls).
 */
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertSafeTarget,
  assertSafeDatabaseUrl,
} = require('../scripts/simulate-dispatch');

const SIM_SCRIPT = path.resolve(__dirname, '../scripts/simulate-dispatch.js');

describe('simulate-dispatch safety guards', () => {
  const originalAllowNonLocal = process.env.SIM_ALLOW_NON_LOCAL;

  afterEach(() => {
    if (originalAllowNonLocal === undefined) {
      delete process.env.SIM_ALLOW_NON_LOCAL;
    } else {
      process.env.SIM_ALLOW_NON_LOCAL = originalAllowNonLocal;
    }
  });

  describe('assertSafeDatabaseUrl (--in-process mode)', () => {
    test.each([
      'postgresql://postgres:postgres@localhost:5432/tomato_live_new',
      'postgres://postgres:postgres@127.0.0.1:5432/tomato_live_new',
      'postgresql://postgres:postgres@[::1]:5432/tomato_live_new',
      '  "postgresql://postgres:postgres@localhost:5432/tomato_live_new"  ',
      "'postgresql://postgres:postgres@127.0.0.1:5432/tomato_live_new'",
    ])('permits recognized local DATABASE_URL: %s', (url) => {
      expect(() => assertSafeDatabaseUrl(url)).not.toThrow();
    });

    test.each([
      'postgresql://user:supersecret@ep-cool-host.us-east-2.aws.neon.tech/neondb?sslmode=require',
      'postgresql://user:supersecret@neon.tech/neondb',
      'postgresql://user:supersecret@tomato-live-backend.onrender.com/db',
      'postgresql://user:supersecret@tomato-live-new.vercel.app/db',
      'postgresql://postgres:pass@localhost:5432/db?host=ep-cool-host.neon.tech',
    ])('rejects production host %s even when SIM_ALLOW_NON_LOCAL=true', (url) => {
      process.env.SIM_ALLOW_NON_LOCAL = 'true';
      let caught = null;
      try {
        assertSafeDatabaseUrl(url);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toMatch(/SAFETY ABORT.*production/i);
      // Must never leak credentials or raw URL into error messages
      expect(caught.message).not.toContain('supersecret');
      expect(caught.message).not.toContain('postgresql://');
    });

    test.each([
      'postgresql://user:secret@db.internal.example.com:5432/app',
      'postgresql://user:secret@10.0.0.5:5432/app',
      'postgresql://postgres:pass@localhost:5432/db?host=remote.example.com',
      'postgresql://postgres:pass@localhost:5432/db?hostaddr=203.0.113.10',
    ])('rejects non-local remote database host %s by default', (url) => {
      delete process.env.SIM_ALLOW_NON_LOCAL;
      expect(() => assertSafeDatabaseUrl(url)).toThrow(/SAFETY ABORT.*Non-local database host/i);
    });

    test('permits non-production remote host only when SIM_ALLOW_NON_LOCAL=true', () => {
      process.env.SIM_ALLOW_NON_LOCAL = 'true';
      expect(() =>
        assertSafeDatabaseUrl('postgresql://user:pass@staging-db.example.com:5432/app')
      ).not.toThrow();
    });

    test.each([
      'not-a-url',
      'psql postgresql://user:pass@localhost:5432/db',
      'DATABASE_URL=postgresql://user:pass@localhost:5432/db',
      'http://localhost:5432/db',
      'postgresql://postgres:pass@base:5432/db',
      'postgresql://postgres:pass@localhost:5432/db?host=',
    ])('fails safely on malformed or invalid DATABASE_URL: %s', (url) => {
      expect(() => assertSafeDatabaseUrl(url)).toThrow(/SAFETY ABORT/i);
    });

    test.each([undefined, null, '', '   ', '""'])(
      'fails safely when DATABASE_URL is missing or empty (%p)',
      (value) => {
        expect(() => assertSafeDatabaseUrl(value)).toThrow(
          /SAFETY ABORT.*missing or empty/i
        );
      }
    );

    test('CLI --in-process aborts before booting server or printing credentials on Neon URL', () => {
      const neonUrl = 'postgresql://fakeuser:FakePass999@ep-test.us-east-2.aws.neon.tech/neondb';
      const result = spawnSync(process.execPath, [SIM_SCRIPT, '--in-process'], {
        env: {
          ...process.env,
          DATABASE_URL: neonUrl,
          SIM_ALLOW_NON_LOCAL: 'true',
        },
        encoding: 'utf8',
        timeout: 5000,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/SAFETY ABORT.*production database host/i);
      expect(result.stderr).not.toContain('FakePass999');
      expect(result.stdout).not.toContain('=== Tomato Live Dispatch Simulator Report ===');
    });

    test('CLI --in-process aborts before booting server on remote host by default', () => {
      const result = spawnSync(process.execPath, [SIM_SCRIPT, '--in-process'], {
        env: {
          ...process.env,
          DATABASE_URL: 'postgresql://fakeuser:FakePass@db.remote.example.org:5432/app',
          SIM_ALLOW_NON_LOCAL: 'false',
        },
        encoding: 'utf8',
        timeout: 5000,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/SAFETY ABORT.*Non-local database host/i);
      expect(result.stderr).not.toContain('FakePass');
    });
  });

  describe('assertSafeTarget (HTTP mode preservation)', () => {
    test.each([
      'http://localhost:5001',
      'http://127.0.0.1:5001',
      'http://[::1]:5001',
    ])('permits local HTTP target %s', (target) => {
      expect(() => assertSafeTarget(target)).not.toThrow();
    });

    test.each([
      'https://tomato-live-backend-p141.onrender.com',
      'https://tomato-live-new.vercel.app',
      'https://ep-test.neon.tech',
    ])('rejects production HTTP target %s even when SIM_ALLOW_NON_LOCAL=true', (target) => {
      process.env.SIM_ALLOW_NON_LOCAL = 'true';
      expect(() => assertSafeTarget(target)).toThrow(/SAFETY ABORT.*production host/i);
    });

    test('rejects non-local HTTP target by default', () => {
      delete process.env.SIM_ALLOW_NON_LOCAL;
      expect(() => assertSafeTarget('https://staging.example.com')).toThrow(
        /SAFETY ABORT.*Non-local host/i
      );
    });
  });
});

describe('load-test-50k concurrent dispatch & chunked replay flags', () => {
  const { parseArgs, buildPhases } = require('../scripts/load-test-50k');

  test('parses --concurrent-dispatch, --recycle-riders, --chunks, and --min-free-disk-mb safely', () => {
    const parsed = parseArgs([
      '--orders=500',
      '--riders=120',
      '--chunks=10',
      '--recycle-riders',
      '--min-free-disk-mb=2048',
      '--include-mixed-traffic',
    ]);
    expect(parsed.orders).toBe(500);
    expect(parsed.riders).toBe(120);
    expect(parsed.chunks).toBe(10);
    expect(parsed.recycleRiders).toBe(true);
    // --recycle-riders must imply --concurrent-dispatch
    expect(parsed.concurrentDispatch).toBe(true);
    expect(parsed.minFreeDiskMb).toBe(2048);
    expect(parsed.includeMixedTraffic).toBe(true);
  });

  test('buildPhases supports paced burst and staged ramp-peak-burst profile', () => {
    expect(buildPhases(100, 'burst', 2.78)).toEqual([
      { name: 'burst', count: 100, rps: 2.78 },
    ]);
    expect(buildPhases(100, 'profile', 0)).toEqual([
      { name: 'ramp-up', count: 20, rps: 1.5 },
      { name: 'peak-hour', count: 50, rps: 2.78 },
      { name: 'burst-2x', count: 30, rps: 5.56 },
    ]);
  });
});
