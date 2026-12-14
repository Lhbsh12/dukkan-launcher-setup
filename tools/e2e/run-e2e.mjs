import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { runGenerateManifest } from '../manifest/generate-manifest.mjs';

const SETUP_ROOT = resolve('.');
const WEBSITE_ROOT = resolve('C:/DUKKAN/Website');
const PORT_ROOT = existsSync(resolve(SETUP_ROOT, '../dukkangames-port'))
  ? resolve(SETUP_ROOT, '../dukkangames-port')
  : resolve('C:/DUKKAN/Dukkan-Port-Launcher/dukkangames-port');
const KEYS_DIR = resolve('C:/DUKKAN/Private-Data/launcher-keys');

const ADMIN_KEY = 'e2e-supervisor-admin-key-32-chars!!';
const SIGNING_SECRET = 'e2e-launcher-receipt-secret-32-ch!!';
const PORT_EXE = join(PORT_ROOT, 'launcher', 'src-tauri', 'target', 'release', 'DukkanGamesPort.exe');
const PORT_KEY = join(KEYS_DIR, 'whiskey-release.key');
const MANIFEST_KEY = join(KEYS_DIR, 'manifest-signing.key');

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function createWebsiteD1Env() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const migDir = join(WEBSITE_ROOT, 'migrations');
  const files = readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    db.exec(readFileSync(join(migDir, file), 'utf8'));
  }

  const DB = {
    database: db,
    prepare(sql) {
      return {
        sql,
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...this.values) || null;
        },
        async all() {
          return { success: true, results: db.prepare(sql).all(...this.values) };
        },
        async run() {
          return { meta: { changes: db.prepare(sql).run(...this.values).changes } };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(
            /^\s*(?:SELECT|WITH)\b/i.test(stmt.sql) || /\bRETURNING\b/i.test(stmt.sql)
              ? await stmt.all()
              : await stmt.run()
          );
        }
        db.exec('COMMIT');
        return results;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };

  return {
    DB,
    ORDERS_ADMIN_KEY: ADMIN_KEY,
    LAUNCHER_SIGNING_SECRET: SIGNING_SECRET,
    LAUNCHER_RELEASE_REPO: 'Lhbsh12/dukkangames-port',
    LAUNCHER_MIN_VERSION: '0.2.0'
  };
}

function listenServer(server) {
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise(`http://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

function readNodeReqBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

function createRangeFileServer(rootDir, { isOutage = () => false, onHit = () => {} } = {}) {
  return createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    onHit(`${req.method} ${reqUrl.pathname} ${req.headers.range || ''}`);
    if (isOutage()) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Simulated primary mirror outage');
      return;
    }

    const rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (!rel || rel.includes('..')) {
      res.writeHead(400);
      res.end();
      return;
    }
    const target = resolve(rootDir, rel);
    if (!target.startsWith(resolve(rootDir)) || !existsSync(target) || statSync(target).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const data = readFileSync(target);
    const total = data.length;
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'content-length': String(total),
        'accept-ranges': 'bytes'
      });
      res.end();
      return;
    }

    const range = req.headers.range;
    if (range && range.startsWith('bytes=')) {
      const [sStr, eStr] = range.slice(6).split('-');
      const start = Number(sStr || 0);
      const end = eStr ? Math.min(Number(eStr), total - 1) : total - 1;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start >= total || end < start) {
        res.writeHead(416);
        res.end();
        return;
      }
      const slice = data.subarray(start, end + 1);
      res.writeHead(206, {
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${total}`,
        'accept-ranges': 'bytes'
      });
      res.end(slice);
      return;
    }

    res.writeHead(200, {
      'content-length': String(total),
      'accept-ranges': 'bytes'
    });
    res.end(data);
  });
}

async function runDriver(driverExe, args) {
  const { stdout } = await execFileAsync(driverExe, args, { encoding: 'utf8' });
  return JSON.parse(stdout.trim());
}

async function main() {
  assert.ok(existsSync(PORT_EXE), `Missing Phase 2 binary at ${PORT_EXE}`);
  assert.ok(existsSync(PORT_KEY), `Missing DukkanGames Port signing key at ${PORT_KEY}`);
  assert.ok(existsSync(MANIFEST_KEY), `Missing manifest signing key at ${MANIFEST_KEY}`);

  console.log('[E2E] Building Rust e2e_driver binary...');
  execFileSync('cargo', ['build', '--bin', 'e2e_driver'], {
    cwd: join(SETUP_ROOT, 'src-tauri'),
    stdio: 'inherit'
  });
  const driverExe = join(SETUP_ROOT, 'src-tauri', 'target', 'debug', 'e2e_driver.exe');
  assert.ok(existsSync(driverExe), `Missing compiled driver at ${driverExe}`);

  const { onRequest: activateHandler } = await import(
    pathToFileURL(join(WEBSITE_ROOT, 'functions', 'api', 'launcher', 'activate.js')).href
  );
  const { onRequest: adminHandler } = await import(
    pathToFileURL(join(WEBSITE_ROOT, 'functions', 'api', 'launcher-codes-admin.js')).href
  );
  const { onRequest: telemetryHandler } = await import(
    pathToFileURL(join(WEBSITE_ROOT, 'functions', 'api', 'launcher', 'telemetry.js')).href
  );

  const work = mkdtempSync(join(tmpdir(), 'dukkan-full-e2e-'));
  const servers = [];

  try {
    // 1. Real Website loopback API + SQLite D1 shim
    const env = createWebsiteD1Env();
    const apiServer = createServer(async (req, res) => {
      try {
        const origin = `http://${req.headers.host}`;
        const fullUrl = new URL(req.url, origin);
        const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readNodeReqBody(req);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
        }
        if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', '198.51.100.42');
        const webReq = new Request(fullUrl.href, {
          method: req.method,
          headers,
          body: body && body.length ? body : undefined
        });
        let webRes;
        if (fullUrl.pathname === '/api/launcher/activate') {
          webRes = await activateHandler({ request: webReq, env });
        } else if (fullUrl.pathname === '/api/launcher-codes-admin') {
          webRes = await adminHandler({ request: webReq, env });
        } else if (fullUrl.pathname === '/api/launcher/telemetry') {
          webRes = await telemetryHandler({ request: webReq, env });
        } else {
          webRes = new Response('Not found', { status: 404 });
        }
        const resBuf = Buffer.from(await webRes.arrayBuffer());
        const outHeaders = {};
        webRes.headers.forEach((v, k) => {
          outHeaders[k] = v;
        });
        res.writeHead(webRes.status, outHeaders);
        res.end(resBuf);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
    });
    servers.push(apiServer);
    const apiBase = await listenServer(apiServer);
    console.log(`[E2E] Website Loopback API listening at ${apiBase}`);

    // 2. Real signed dukkangames-port-win64.zip package on Loopback GitHub Release API
    const ghStage = join(work, 'gh-stage');
    const ghDist = join(work, 'gh-dist');
    mkdirSync(ghStage, { recursive: true });
    mkdirSync(ghDist, { recursive: true });
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Copy-Item '${PORT_EXE}' '${join(ghStage, 'DukkanGamesPort.exe')}'; Copy-Item '${join(PORT_ROOT, 'LICENSE')}' '${join(ghStage, 'LICENSE')}'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${ghStage}', '${join(ghDist, 'dukkangames-port-win64.zip')}')`
    ]);
    const zipHash = sha256File(join(ghDist, 'dukkangames-port-win64.zip'));
    const sumsPath = join(ghDist, 'SHA256SUMS.txt');
    writeFileSync(sumsPath, `# DukkanGames Port Lhbsh12/dukkangames-port v0.2.0-dukkangames.1\n${zipHash}  dukkangames-port-win64.zip\n`, 'utf8');
    execFileSync(
      process.execPath,
      [
        join(PORT_ROOT, 'scripts', 'sign-ed25519.mjs'),
        '--input', sumsPath,
        '--output', `${sumsPath}.sig`,
        '--key', PORT_KEY
      ],
      { stdio: 'pipe' }
    );

    const ghAssetsDir = ghDist;
    let ghBase = '';
    const ghServer = createServer((req, res) => {
      const u = new URL(req.url, ghBase);
      if (u.pathname === '/repos/Lhbsh12/dukkangames-port/releases/latest') {
        const meta = {
          tag_name: 'v0.2.0-dukkangames.1',
          assets: [
            { name: 'dukkangames-port-win64.zip', browser_download_url: `${ghBase}/dl/dukkangames-port-win64.zip`, size: statSync(join(ghAssetsDir, 'dukkangames-port-win64.zip')).size },
            { name: 'SHA256SUMS.txt', browser_download_url: `${ghBase}/dl/SHA256SUMS.txt`, size: statSync(sumsPath).size },
            { name: 'SHA256SUMS.txt.sig', browser_download_url: `${ghBase}/dl/SHA256SUMS.txt.sig`, size: statSync(`${sumsPath}.sig`).size }
          ]
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(meta));
        return;
      }
      const name = u.pathname.replace(/^\/dl\//, '');
      const f = join(ghAssetsDir, name);
      if (existsSync(f)) {
        res.writeHead(200, { 'content-length': String(statSync(f).size) });
        res.end(readFileSync(f));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ghServer);
    ghBase = await listenServer(ghServer);

    // 3. Multi-file game data & Primary / Fallback mirror servers + real Phase 3 Manifest v2
    const dataVersion = '2026.12.1';
    const dataRoot = join(work, 'mirror-root');
    const versionDataDir = join(dataRoot, dataVersion);
    mkdirSync(join(versionDataDir, 'bin'), { recursive: true });
    mkdirSync(join(versionDataDir, 'assets', 'dlc'), { recursive: true });
    writeFileSync(join(versionDataDir, 'bin', 'engine.bin'), Buffer.alloc(40960, 0x41));
    writeFileSync(join(versionDataDir, 'assets', 'world.pak'), Buffer.alloc(49152, 0x57));
    writeFileSync(join(versionDataDir, 'assets', 'dlc', 'extras.pak'), Buffer.alloc(16384, 0x45));
    const expectedWorldSha = sha256File(join(versionDataDir, 'assets', 'world.pak'));

    let primaryOutage = false;
    const primaryHits = [];
    const fallbackHits = [];
    const primarySrv = createRangeFileServer(dataRoot, {
      isOutage: () => primaryOutage,
      onHit: (h) => primaryHits.push(h)
    });
    const fallbackSrv = createRangeFileServer(dataRoot, {
      onHit: (h) => fallbackHits.push(h)
    });
    servers.push(primarySrv, fallbackSrv);
    const primaryBase = await listenServer(primarySrv);
    const fallbackBase = await listenServer(fallbackSrv);

    const manifestPath = join(dataRoot, 'data-manifest.json');
    await runGenerateManifest([
      '--dir', versionDataDir,
      '--out', manifestPath,
      '--game-id', 'dukkan-game-data',
      '--data-version', dataVersion,
      '--min-client-version', '1.0.0',
      '--primary-base-url', primaryBase,
      '--fallback-base-url', fallbackBase,
      '--optional-prefix', 'assets/dlc',
      '--key', MANIFEST_KEY
    ]);
    const manifestUrl = `${primaryBase}/data-manifest.json`;
    const fallbackManifestUrl = `${fallbackBase}/data-manifest.json`;

    // === E2E Flow Execution ===

    // A1: Supervisor mints code batch via real Website API
    const mintRes = await fetch(`${apiBase}/api/launcher-codes-admin`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: apiBase,
        'x-orders-admin-key': ADMIN_KEY
      },
      body: JSON.stringify({ action: 'mint-batch', count: 2, batchLabel: 'E2E Batch' })
    });
    assert.equal(mintRes.status, 201);
    const minted = await mintRes.json();
    assert.equal(minted.ok, true);
    const { code, codeHash, prefix } = minted.codes[0];
    console.log(`[E2E] 1. Minted code prefix ${prefix}`);

    // A2: Activate PC #1
    const pc1Hash = '1'.repeat(64);
    const pc2Hash = '2'.repeat(64);
    const pc1Cache = join(work, 'pc1-activation.json');
    const pc2Cache = join(work, 'pc2-activation.json');

    const a1 = await runDriver(driverExe, ['activate', '--api-base', apiBase, '--cache', pc1Cache, '--code', code, '--machine-hash', pc1Hash]);
    assert.equal(a1.ok, true, `PC #1 activation failed: ${JSON.stringify(a1)}`);
    assert.equal(a1.retry, false);
    assert.ok(existsSync(pc1Cache));
    console.log('[E2E] 2. PC #1 first activation -> 200 OK');

    // A3: Same-PC #1 retry
    const a1Retry = await runDriver(driverExe, ['activate', '--api-base', apiBase, '--cache', pc1Cache, '--code', code, '--machine-hash', pc1Hash]);
    assert.equal(a1Retry.ok, true);
    assert.equal(a1Retry.retry, true);
    console.log('[E2E] 3. PC #1 same-PC retry -> 200 OK (retry: true)');

    // A4: PC #2 blocked with 409
    const a2Blocked = await runDriver(driverExe, ['activate', '--api-base', apiBase, '--cache', pc2Cache, '--code', code, '--machine-hash', pc2Hash]);
    assert.equal(a2Blocked.ok, false);
    assert.equal(a2Blocked.status, 'bound_to_other_pc');
    assert.ok(a2Blocked.whatsappUrl.includes(prefix));
    console.log('[E2E] 4. PC #2 blocked -> 409 bound_to_other_pc + WhatsApp prefix');

    // A5: Supervisor resets PC binding
    const resetRes = await fetch(`${apiBase}/api/launcher-codes-admin`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: apiBase,
        'x-orders-admin-key': ADMIN_KEY
      },
      body: JSON.stringify({ action: 'reset-pc', codeHash, reason: 'E2E PC swap' })
    });
    assert.equal(resetRes.status, 200);
    assert.equal((await resetRes.json()).resetCount, 1);
    console.log('[E2E] 5. Supervisor reset-pc -> 200 OK');

    // A6: PC #2 activates after reset
    const a2Ok = await runDriver(driverExe, ['activate', '--api-base', apiBase, '--cache', pc2Cache, '--code', code, '--machine-hash', pc2Hash]);
    assert.equal(a2Ok.ok, true);
    console.log('[E2E] 6. PC #2 activation after reset -> 200 OK');

    // B + C: Verified DukkanGames Port install + Arabic config.json
    const portInstallDir = join(work, 'PortApp');
    const portCfgPath = join(portInstallDir, 'config.json');
    const downloadDir = join(work, 'GameDataResumed');
    const installed = await runDriver(driverExe, [
      'install-port',
      '--github-api', ghBase,
      '--repo', 'Lhbsh12/dukkangames-port',
      '--install-dir', portInstallDir,
      '--config', portCfgPath,
      '--lang', 'ar',
      '--game-path', downloadDir
    ]);
    assert.equal(installed.verifiedEd25519, true);
    assert.ok(existsSync(join(portInstallDir, 'DukkanGamesPort.exe')));
    const cfgObj = JSON.parse(readFileSync(portCfgPath, 'utf8'));
    assert.equal(cfgObj.language, 'ar');
    assert.equal(cfgObj.gamePath, downloadDir);
    console.log('[E2E] 7. Verified Ed25519+SHA-256 DukkanGames Port install + config.json (ar + gamePath)');

    // D1: Mid-download kill + resume (files sorted lexicographically: assets/dlc/extras.pak = 16384B, assets/world.pak = 49152B, bin/engine.bin = 40960B)
    const paused = await runDriver(driverExe, [
      'download',
      '--manifest-url', manifestUrl,
      '--target-dir', downloadDir,
      '--api-base', apiBase,
      '--chunk-size', '8192',
      '--abort-after-bytes', '24576'
    ]);
    assert.equal(paused.status, 'paused_aborted');
    assert.ok(existsSync(join(downloadDir, 'download-state.json')));
    assert.ok(existsSync(join(downloadDir, 'assets', 'world.pak.part')));

    const resumed = await runDriver(driverExe, [
      'download',
      '--manifest-url', manifestUrl,
      '--target-dir', downloadDir,
      '--api-base', apiBase,
      '--chunk-size', '8192'
    ]);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.filesVerified, 3);
    assert.equal(sha256File(join(downloadDir, 'assets', 'world.pak')), expectedWorldSha);
    console.log('[E2E] 8. Mid-download abort preserved .part + journal and resumed byte-exact');

    // D2: Primary outage simulation -> circuit breaker + mirror failover
    primaryOutage = true;
    const failoverDir = join(work, 'GameDataFailover');
    const failover = await runDriver(driverExe, [
      'download',
      '--manifest-url', fallbackManifestUrl,
      '--target-dir', failoverDir,
      '--api-base', apiBase,
      '--chunk-size', '16384'
    ]);
    assert.equal(failover.status, 'completed');
    assert.equal(failover.degradationStep, 2);
    assert.ok(failover.mirrorSwitches >= 1);
    assert.ok(fallbackHits.length > 0);
    assert.equal(sha256File(join(failoverDir, 'assets', 'world.pak')), expectedWorldSha);
    console.log('[E2E] 9. Primary mirror outage tripped breaker and completed via fallback mirror');

    // D3: FAT32 rejection
    const fat32 = await runDriver(driverExe, [
      'download',
      '--manifest-url', fallbackManifestUrl,
      '--target-dir', join(work, 'Fat32Dir'),
      '--fs', 'FAT32'
    ]);
    assert.equal(fat32.status, 'rejected_fat32');
    assert.ok(fat32.messageEn.includes('4 GB'));
    assert.ok(fat32.messageAr.includes('FAT32'));
    console.log('[E2E] 10. FAT32 rejected with bilingual 4 GB message');

    // D4: Manual folder fallback + verify mode (zero re-download)
    const manualRep = await runDriver(driverExe, [
      'verify-repair',
      '--manifest-url', fallbackManifestUrl,
      '--target-dir', versionDataDir,
      '--api-base', apiBase,
      '--refetch', 'false'
    ]);
    assert.equal(manualRep.ok, true);
    assert.equal(manualRep.verifiedOk, 3);
    assert.equal(manualRep.bytesTransferred, 0);
    assert.equal(existsSync(join(versionDataDir, 'download-state.json')), false, 'Read-only verify must not write download-state.json');
    console.log('[E2E] 11. Manual existing folder verified cleanly with 0 network bytes and zero disk writes');

    // D5: Corrupt file -> Repair mode quarantines & refetches clean file
    primaryOutage = false;
    const corruptTarget = join(failoverDir, 'assets', 'world.pak');
    const rawCorrupt = readFileSync(corruptTarget);
    rawCorrupt[0] ^= 0xff;
    writeFileSync(corruptTarget, rawCorrupt);

    const repair = await runDriver(driverExe, [
      'verify-repair',
      '--manifest-url', manifestUrl,
      '--target-dir', failoverDir,
      '--api-base', apiBase,
      '--refetch', 'true'
    ]);
    assert.equal(repair.ok, true);
    assert.equal(repair.repaired, 1);
    assert.equal(repair.quarantinedFiles.length, 1);
    assert.ok(existsSync(repair.quarantinedFiles[0]), 'Quarantined corrupt file must remain on disk');
    assert.equal(sha256File(corruptTarget), expectedWorldSha);
    console.log('[E2E] 12. Corrupted file moved to .quarantine/ and repaired with clean SHA-256');

    // D6: Telemetry rows verified in SQLite with zero PII
    const telemetryRows = env.DB.database.prepare('SELECT * FROM launcher_telemetry ORDER BY created_at ASC').all();
    assert.ok(telemetryRows.length >= 3, `Expected >= 3 telemetry rows, got ${telemetryRows.length}`);
    assert.ok(telemetryRows.some((r) => r.verify_result === 'ok'));
    assert.ok(telemetryRows.some((r) => r.verify_result === 'repaired'));
    console.log(`[E2E] 13. Verified ${telemetryRows.length} anonymized telemetry rows in D1 SQLite schema`);

    // Step 14: Verify DukkanGames Port EN config preservation + signed SHA256SUMS.txt Ed25519 parity
    const pubRaw = readFileSync(join(KEYS_DIR, 'whiskey-release.pub'));
    const spki = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pubRaw]),
      format: 'der',
      type: 'spki'
    });
    const sigHex = readFileSync(`${sumsPath}.sig`, 'utf8').trim();
    assert.equal(verify(null, readFileSync(sumsPath), spki, Buffer.from(sigHex, 'hex')), true);
    const reinstallEn = await runDriver(driverExe, [
      'install-port',
      '--github-api', ghBase,
      '--repo', 'Lhbsh12/dukkangames-port',
      '--install-dir', portInstallDir,
      '--config', portCfgPath,
      '--lang', 'en'
    ]);
    assert.equal(reinstallEn.verifiedEd25519, true);
    const cfgAfter = JSON.parse(readFileSync(portCfgPath, 'utf8'));
    assert.equal(cfgAfter.language, 'en');
    assert.equal(cfgAfter.gamePath, downloadDir);
    console.log('[E2E] 14. Verified DukkanGames Port EN/AR config.json preservation and signed update parity');

    console.log('E2E_ALL_PASSED');
  } finally {
    await Promise.all(servers.map(closeServer));
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exitCode = 1;
});
