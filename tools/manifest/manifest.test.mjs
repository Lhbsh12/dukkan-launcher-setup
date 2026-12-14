import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildSigningPayload,
  computeRootsHash,
  generateManifestV2,
  scanDataDirectory,
  selectPruneTargets,
  signManifest,
  validateRelativePath,
  verifyManifest
} from './manifest-lib.mjs';
import { runGenerateManifest } from './generate-manifest.mjs';
import { runSyncR2 } from './sync-r2.mjs';
import { runUploadArchive } from './upload-archive.mjs';

const PRIVATE_KEY_FILE = 'C:/DUKKAN/Private-Data/launcher-keys/manifest-signing.key';
const PUBLIC_KEY_HEX_FILE = 'C:/DUKKAN/Private-Data/launcher-keys/manifest-signing.pub.hex';

function getManifestKeys() {
  if (existsSync(PRIVATE_KEY_FILE) && existsSync(PUBLIC_KEY_HEX_FILE)) {
    return {
      privateKeyPem: readFileSync(PRIVATE_KEY_FILE, 'utf8'),
      publicKeyHex: readFileSync(PUBLIC_KEY_HEX_FILE, 'utf8').trim(),
      persistent: true
    };
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = spki.subarray(spki.length - 32);
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyHex: rawPub.toString('hex'),
    persistent: false
  };
}

function makeSampleDataTree(rootDir) {
  mkdirSync(join(rootDir, 'bin'), { recursive: true });
  mkdirSync(join(rootDir, 'assets', 'dlc'), { recursive: true });
  writeFileSync(join(rootDir, 'bin', 'core.bin'), Buffer.from('DUKKAN-CORE-BINARY-0123456789ABCDEF'));
  writeFileSync(join(rootDir, 'assets', 'pack01.pak'), Buffer.from('CRITICAL-ASSET-PACK-PAYLOAD-AAAABBBB'));
  writeFileSync(join(rootDir, 'assets', 'dlc', 'extras.pak'), Buffer.from('OPTIONAL-EXTRAS-PAYLOAD-CCCCDDDD'));
  writeFileSync(join(rootDir, 'stale.part'), Buffer.from('SHOULD-BE-IGNORED-BY-SCAN'));
}

test('scans directory, ignores .part files, measures exact totalBytes, signs and verifies manifest v2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dukkan-manifest-scan-'));
  try {
    makeSampleDataTree(dir);
    const { privateKeyPem, publicKeyHex } = getManifestKeys();
    const manifest = await generateManifestV2({
      dir,
      gameId: 'dukkan-game-data',
      dataVersion: '2026.12.1',
      minClientVersion: '1.0.0',
      mirrors: [
        { baseUrl: 'https://cdn.dukkangames.com/data', priority: 1 },
        { baseUrl: 'https://archive.org/download/dukkan-game-data', priority: 2 }
      ],
      optionalPrefixes: ['assets/dlc'],
      privateKeyPem
    });

    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.files.length, 3);
    assert.deepEqual(
      manifest.files.map((f) => f.path),
      ['assets/dlc/extras.pak', 'assets/pack01.pak', 'bin/core.bin']
    );
    assert.equal(manifest.files[0].critical, false);
    assert.equal(manifest.files[1].critical, true);
    assert.equal(manifest.files[2].critical, true);

    const measured = manifest.files.reduce((sum, f) => sum + f.size, 0);
    assert.equal(manifest.totalBytes, measured);
    assert.equal(manifest.files[1].mirrors[0].url, 'https://cdn.dukkangames.com/data/2026.12.1/assets/pack01.pak');
    assert.equal(manifest.files[1].mirrors[1].url, 'https://archive.org/download/dukkan-game-data/2026.12.1/assets/pack01.pak');

    const verification = verifyManifest(manifest, publicKeyHex);
    assert.equal(verification.ok, true);
    assert.equal(verification.totalBytes, measured);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rootsHash is deterministic regardless of input file order', () => {
  const a = { path: 'a/one.bin', size: 12, sha256: 'a'.repeat(64) };
  const b = { path: 'z/two.bin', size: 34, sha256: 'b'.repeat(64) };
  assert.equal(computeRootsHash([a, b]), computeRootsHash([b, a]));
});

test('rejects tampered file sha256, totalBytes, minClientVersion, mirror url, and signature', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dukkan-manifest-tamper-'));
  try {
    makeSampleDataTree(dir);
    const { privateKeyPem, publicKeyHex } = getManifestKeys();
    const manifest = await generateManifestV2({
      dir,
      dataVersion: '2026.12.1',
      minClientVersion: '1.0.0',
      mirrors: [{ baseUrl: 'https://cdn.dukkangames.com/data', priority: 1 }],
      privateKeyPem
    });

    // 1. Tamper file sha256
    const badHash = structuredClone(manifest);
    badHash.files[0].sha256 = '0'.repeat(64);
    assert.throws(() => verifyManifest(badHash, publicKeyHex), /rootsHash mismatch/);

    // 2. Tamper totalBytes + re-sign only? Test raw tamper without re-sign
    const badTotal = structuredClone(manifest);
    badTotal.totalBytes += 1;
    assert.throws(() => verifyManifest(badTotal, publicKeyHex), /totalBytes mismatch/);

    // 3. Tamper minClientVersion without re-signing
    const badMinVer = structuredClone(manifest);
    badMinVer.minClientVersion = '0.0.1';
    assert.throws(() => verifyManifest(badMinVer, publicKeyHex), /Ed25519 signature verification failed/);

    // 4. Tamper mirror URL without re-signing
    const badMirror = structuredClone(manifest);
    badMirror.files[0].mirrors[0].url = 'https://evil.example/payload.bin';
    assert.throws(() => verifyManifest(badMirror, publicKeyHex), /Ed25519 signature verification failed/);

    // 5. Flip one nibble in signature
    const badSig = structuredClone(manifest);
    badSig.signature = (badSig.signature[0] === 'a' ? 'b' : 'a') + badSig.signature.slice(1);
    assert.throws(() => verifyManifest(badSig, publicKeyHex), /Ed25519 signature verification failed/);

    // 6. Wrong public key rejected
    const { publicKey } = generateKeyPairSync('ed25519');
    const otherDer = publicKey.export({ type: 'spki', format: 'der' });
    const otherHex = otherDer.subarray(otherDer.length - 32).toString('hex');
    assert.throws(() => verifyManifest(manifest, otherHex), /Ed25519 signature verification failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects unsafe relative paths and duplicate entries', () => {
  for (const bad of ['', '../secret.txt', '/etc/passwd', 'dir\\file.bin', 'C:file.bin', 'a/./b', 'a//b']) {
    assert.throws(() => validateRelativePath(bad));
  }
  assert.equal(validateRelativePath('assets/sub/file 01.pak'), 'assets/sub/file 01.pak');
  assert.throws(
    () =>
      computeRootsHash([
        { path: 'dup.bin', size: 1, sha256: 'a'.repeat(64) },
        { path: 'dup.bin', size: 1, sha256: 'a'.repeat(64) }
      ]),
    /Duplicate manifest file path/
  );
});

test('selectPruneTargets keeps only latest data version and rejects unsafe version names', () => {
  const prune = selectPruneTargets(['2026.10.1/', '2026.11.0', '2026.12.1'], '2026.12.1');
  assert.deepEqual(prune, ['2026.10.1', '2026.11.0']);
  assert.throws(() => selectPruneTargets(['../bad'], '2026.12.1'));
});

test('CLI helpers generate-manifest, sync-r2, and upload-archive execute dry-run and real write paths cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dukkan-manifest-cli-'));
  const dataDir = join(dir, 'data');
  const outFile = join(dir, 'dist', 'data-manifest.json');
  try {
    makeSampleDataTree(dataDir);
    const { privateKeyPem, publicKeyHex } = getManifestKeys();
    const keyFile = join(dir, 'signing.key');
    writeFileSync(keyFile, privateKeyPem, 'utf8');

    const generated = await runGenerateManifest([
      '--dir', dataDir,
      '--out', outFile,
      '--data-version', '2026.12.2',
      '--fallback-base-url', 'https://archive.org/download/dukkan-game-data',
      '--optional-prefix', 'assets/dlc',
      '--key', keyFile
    ]);
    assert.ok(generated);
    assert.equal(existsSync(outFile), true);
    assert.equal(existsSync(`${outFile}.sig`), true);
    assert.equal(verifyManifest(JSON.parse(readFileSync(outFile, 'utf8')), publicKeyHex).ok, true);

    const r2Dry = runSyncR2(['--dir', dataDir, '--manifest', outFile, '--data-version', '2026.12.2', '--dry-run']);
    assert.equal(r2Dry.ok, true);
    assert.equal(r2Dry.dryRun, true);
    assert.match(r2Dry.commands[0], /rclone copy .*r2:dukkan-data\/data\/2026\.12\.2 --checksum/);

    const r2NoPrune = runSyncR2(
      ['--dir', dataDir, '--manifest', outFile, '--data-version', '2026.12.2'],
      {
        execFn: (cmd, args) => {
          if (args[0] === 'listremotes') return 'r2:\ngdrive:\n';
          if (args[0] === 'copy' || args[0] === 'copyto') return '';
          throw new Error(`Unexpected purge/lsf when --prune is off: ${cmd} ${args.join(' ')}`);
        }
      }
    );
    assert.deepEqual(r2NoPrune.pruned, []);

    const r2PruneLog = [];
    const r2Mock = runSyncR2(
      ['--dir', dataDir, '--manifest', outFile, '--data-version', '2026.12.2', '--prune'],
      {
        execFn: (cmd, args) => {
          r2PruneLog.push([cmd, args]);
          if (args[0] === 'listremotes') return 'r2:\ngdrive:\n';
          if (args[0] === 'lsf') return '2026.11.0/\n2026.12.2/\n';
          return '';
        }
      }
    );
    assert.deepEqual(r2Mock.pruned, ['2026.11.0']);
    assert.ok(r2PruneLog.some(([c, a]) => c === 'rclone' && a[0] === 'purge' && a[1].endsWith('/2026.11.0')));

    writeFileSync(join(dataDir, 'debug.log'), Buffer.from('LOG-SKIP'));
    const iaDry = runUploadArchive(['--dir', dataDir, '--identifier', 'dukkan-game-data-2026-12-2', '--data-version', '2026.12.2', '--exclude', '*.log', '--dry-run']);
    assert.equal(iaDry.ok, true);
    assert.equal(iaDry.fileCount, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('emits canonical cross-language test-vector.json signed with persistent manifest key', () => {
  const { privateKeyPem, publicKeyHex, persistent } = getManifestKeys();
  const vectorFiles = [
    {
      path: 'assets/intro.pak',
      size: 1048576,
      sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      critical: true,
      mirrors: [
        { url: 'https://cdn.dukkangames.com/data/2026.12.1/assets/intro.pak', priority: 1 },
        { url: 'https://archive.org/download/dukkan-game-data/2026.12.1/assets/intro.pak', priority: 2 }
      ]
    },
    {
      path: 'extras/soundtrack.ogg',
      size: 524288,
      sha256: '486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
      critical: false,
      mirrors: [
        { url: 'https://cdn.dukkangames.com/data/2026.12.1/extras/soundtrack.ogg', priority: 1 },
        { url: 'https://archive.org/download/dukkan-game-data/2026.12.1/extras/soundtrack.ogg', priority: 2 }
      ]
    }
  ];
  const rootsHash = computeRootsHash(vectorFiles);
  const unsigned = {
    schemaVersion: 2,
    gameId: 'dukkan-game-data',
    dataVersion: '2026.12.1',
    totalBytes: 1572864,
    minClientVersion: '1.0.0',
    files: vectorFiles,
    rootsHash
  };
  const signature = signManifest(unsigned, privateKeyPem);
  const manifest = { ...unsigned, signature };
  const verified = verifyManifest(manifest, publicKeyHex);
  assert.equal(verified.ok, true);

  const vectorPath = resolve('tools/manifest/test-vector.json');
  assert.equal(existsSync(vectorPath), true);
  const existingVector = JSON.parse(readFileSync(vectorPath, 'utf8'));
  const expectedPayload = buildSigningPayload(manifest);
  assert.equal(expectedPayload, existingVector.signingPayload);
  if (persistent && publicKeyHex === existingVector.publicKeyHex) {
    assert.equal(verifyManifest(existingVector.manifest, publicKeyHex).ok, true);
  }
});

test('supports --exclude, resumable --hash-cache reuse, and sync-r2 S3/exclude flags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dukkan-manifest-cache-'));
  const dataDir = join(dir, 'data');
  const cacheFile = join(dir, 'cache', 'hash-cache.json');
  const outFile = join(dir, 'dist', 'data-manifest.json');
  try {
    makeSampleDataTree(dataDir);
    writeFileSync(join(dataDir, 'unins000.dat'), Buffer.from('SKIP-UNINSTALLER-DAT'));
    writeFileSync(join(dataDir, 'unins000.exe'), Buffer.from('SKIP-UNINSTALLER-EXE'));
    writeFileSync(join(dataDir, 'trace.log'), Buffer.from('SKIP-GLOB-LOG'));

    const { privateKeyPem, publicKeyHex } = getManifestKeys();
    const keyFile = join(dir, 'signing.key');
    writeFileSync(keyFile, privateKeyPem, 'utf8');

    const first = await runGenerateManifest([
      '--dir', dataDir,
      '--game-id', 'gta-vi',
      '--data-version', '2026.12.13',
      '--min-client-version', '1.1.4',
      '--exclude', 'unins000.dat',
      '--exclude', 'unins000.exe',
      '--exclude', '*.log',
      '--hash-cache', cacheFile,
      '--key', keyFile,
      '--dry-run'
    ]);
    assert.equal(first.files.length, 3);
    assert.equal(first.files.some((f) => f.path.startsWith('unins000.')), false);
    assert.equal(existsSync(cacheFile), true);

    const events = [];
    const scanReuse = await scanDataDirectory(dataDir, {
      excludeNames: ['unins000.dat', 'unins000.exe', '*.log'],
      hashCachePath: cacheFile,
      onProgress: (ev) => events.push(ev)
    });
    assert.equal(scanReuse.files.length, 3);
    assert.equal(events.length, 3);
    assert.equal(events.every((ev) => ev.stage === 'file_done' && ev.cached === true), true);

    const second = await runGenerateManifest([
      '--dir', dataDir,
      '--out', outFile,
      '--game-id', 'gta-vi',
      '--data-version', '2026.12.13',
      '--min-client-version', '1.1.4',
      '--exclude', 'unins000.dat',
      '--exclude', 'unins000.exe',
      '--exclude', '*.log',
      '--hash-cache', cacheFile,
      '--key', keyFile
    ]);
    assert.equal(second.totalBytes, first.totalBytes);
    assert.equal(verifyManifest(JSON.parse(readFileSync(outFile, 'utf8')), publicKeyHex).ok, true);

    const r2Dry = runSyncR2([
      '--dir', dataDir,
      '--manifest', outFile,
      '--data-version', '2026.12.13',
      '--exclude', 'unins000.dat',
      '--exclude', 'unins000.exe',
      '--transfers', '4',
      '--s3-chunk-size', '32M',
      '--s3-upload-concurrency', '2',
      '--retries', '10',
      '--stats', '60s',
      '--dry-run'
    ]);
    assert.equal(r2Dry.ok, true);
    assert.match(r2Dry.commands[0], /--transfers 4/);
    assert.match(r2Dry.commands[0], /--s3-chunk-size 32M/);
    assert.match(r2Dry.commands[0], /--s3-upload-concurrency 2/);
    assert.match(r2Dry.commands[0], /--retries 10/);
    assert.match(r2Dry.commands[0], /--stats 60s --stats-one-line --stats-log-level NOTICE/);
    assert.match(r2Dry.commands[0], /--exclude unins000\.dat --exclude unins000\.exe/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
