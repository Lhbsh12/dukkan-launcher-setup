import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SIG_HEX_RE = /^[0-9a-f]{128}$/;

export function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

export function validateRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 512) {
    throw new Error(`Invalid manifest file path: ${JSON.stringify(relPath)}`);
  }
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes(':')) {
    throw new Error(`Manifest file path must be a relative POSIX path without drive letters or backslashes: ${relPath}`);
  }
  for (let i = 0; i < relPath.length; i++) {
    const code = relPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Manifest file path contains control characters: ${relPath}`);
    }
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Manifest file path contains unsafe segment: ${relPath}`);
    }
  }
  return relPath;
}

export function validateVersionToken(version, label = 'dataVersion') {
  const v = String(version || '').trim();
  if (!SAFE_VERSION_RE.test(v) || v.includes('..')) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(version)}`);
  }
  return v;
}

export function validateGameId(gameId) {
  const id = String(gameId || '').trim();
  if (!SAFE_ID_RE.test(id) || id.includes('..')) {
    throw new Error(`Invalid gameId: ${JSON.stringify(gameId)}`);
  }
  return id;
}

export function normalizeUrlPathSegments(relPath) {
  return validateRelativePath(relPath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function buildMirrorFileUrl(baseUrl, dataVersion, relPath, { appendVersion = true } = {}) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(cleanBase);
  } catch {
    throw new Error(`Invalid mirror base URL: ${JSON.stringify(baseUrl)}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported mirror URL protocol (${parsed.protocol}): ${baseUrl}`);
  }
  const encodedPath = normalizeUrlPathSegments(relPath);
  if (appendVersion) {
    const ver = encodeURIComponent(validateVersionToken(dataVersion, 'dataVersion'));
    return `${cleanBase}/${ver}/${encodedPath}`;
  }
  return `${cleanBase}/${encodedPath}`;
}

export async function sha256File(filePath, { onBytes } = {}) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => {
      hash.update(chunk);
      if (onBytes) {
        onBytes(chunk.length);
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

async function loadHashCache(absCachePath) {
  try {
    const raw = await readFile(absCachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') {
      return { version: 1, files: { ...parsed.files } };
    }
  } catch {
    // Missing or unreadable cache starts fresh.
  }
  return { version: 1, files: {} };
}

async function saveHashCache(absCachePath, cache) {
  await mkdir(dirname(absCachePath), { recursive: true });
  const tmpPath = `${absCachePath}.tmp.${process.pid}`;
  await writeFile(tmpPath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
  await rename(tmpPath, absCachePath);
}

export function globToRegex(pattern) {
  const escaped = String(pattern || '')
    .replaceAll('\\', '/')
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function createExcludeMatcher(excludeNames = []) {
  const exact = new Set();
  const globs = [];
  for (const raw of excludeNames) {
    const clean = String(raw || '').replaceAll('\\', '/').trim();
    if (!clean) continue;
    if (clean.includes('*') || clean.includes('?')) {
      globs.push(globToRegex(clean));
    } else {
      exact.add(clean);
    }
  }
  return (name, relPosix = null) => {
    if (exact.has(name) || (relPosix && exact.has(relPosix))) return true;
    for (const rx of globs) {
      if (rx.test(name) || (relPosix && rx.test(relPosix))) return true;
    }
    return false;
  };
}

export async function scanDataDirectory(
  rootDir,
  { optionalPrefixes = [], excludeNames = [], hashCachePath = null, onProgress = null } = {}
) {
  const absRoot = resolve(rootDir);
  const rootStats = await stat(absRoot);
  if (!rootStats.isDirectory()) {
    throw new Error(`Data directory does not exist or is not a directory: ${absRoot}`);
  }

  const normalizedOptional = optionalPrefixes
    .map((p) => String(p || '').replaceAll('\\', '/').replace(/^\/+/, ''))
    .filter(Boolean);
  const ignored = new Set(['data-manifest.json', 'data-manifest.json.sig', '.quarantine', 'download-state.json']);
  const matchesExclude = createExcludeMatcher(excludeNames);
  const rawEntries = [];

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name.endsWith('.part') || matchesExclude(entry.name)) {
        continue;
      }
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relNative = relative(absRoot, fullPath);
      const relPosix = relNative.split(sep).join('/');
      if (ignored.has(relPosix) || matchesExclude(entry.name, relPosix)) {
        continue;
      }
      validateRelativePath(relPosix);

      const fileStat = await stat(fullPath);
      if (!Number.isSafeInteger(fileStat.size) || fileStat.size < 0) {
        throw new Error(`Invalid file size for ${relPosix}`);
      }
      rawEntries.push({
        fullPath,
        relPosix,
        size: fileStat.size,
        mtimeMs: Math.trunc(fileStat.mtimeMs)
      });
    }
  }

  await walk(absRoot);
  if (rawEntries.length === 0) {
    throw new Error(`No game data files found in ${absRoot}`);
  }

  rawEntries.sort((a, b) => compareUtf8(a.relPosix, b.relPosix));
  const totalBytes = rawEntries.reduce((sum, item) => sum + item.size, 0);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new Error('Total manifest byte size exceeds safe integer range');
  }

  const absCachePath = hashCachePath ? resolve(hashCachePath) : null;
  const cache = absCachePath ? await loadHashCache(absCachePath) : null;
  const PROGRESS_STEP_BYTES = 2 * 1024 * 1024 * 1024;
  const files = [];
  let bytesDone = 0;

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const item = rawEntries[idx];
    const cachedEntry = cache?.files?.[item.relPosix];
    let sha256 = '';
    let cached = false;

    if (
      cachedEntry &&
      cachedEntry.size === item.size &&
      cachedEntry.mtimeMs === item.mtimeMs &&
      SHA256_HEX_RE.test(String(cachedEntry.sha256 || ''))
    ) {
      sha256 = cachedEntry.sha256;
      cached = true;
      bytesDone += item.size;
    } else {
      let fileBytesSinceReport = 0;
      sha256 = await sha256File(item.fullPath, {
        onBytes: (chunkBytes) => {
          bytesDone += chunkBytes;
          if (onProgress) {
            fileBytesSinceReport += chunkBytes;
            if (fileBytesSinceReport >= PROGRESS_STEP_BYTES) {
              fileBytesSinceReport = 0;
              onProgress({
                stage: 'file_progress',
                index: idx + 1,
                totalFiles: rawEntries.length,
                path: item.relPosix,
                size: item.size,
                bytesDone,
                totalBytes,
                cached: false
              });
            }
          }
        }
      });
      if (absCachePath && cache) {
        cache.files[item.relPosix] = {
          size: item.size,
          mtimeMs: item.mtimeMs,
          sha256
        };
        await saveHashCache(absCachePath, cache);
      }
    }

    const critical = !normalizedOptional.some(
      (prefix) => item.relPosix === prefix || item.relPosix.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
    );
    files.push({
      path: item.relPosix,
      size: item.size,
      sha256,
      critical
    });

    if (onProgress) {
      onProgress({
        stage: 'file_done',
        index: idx + 1,
        totalFiles: rawEntries.length,
        path: item.relPosix,
        size: item.size,
        bytesDone,
        totalBytes,
        cached
      });
    }
  }

  return { rootDir: absRoot, files, totalBytes };
}

export function computeRootsHash(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Manifest files array must not be empty');
  }
  const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  const hash = createHash('sha256');
  const seen = new Set();
  for (const file of sorted) {
    validateRelativePath(file.path);
    if (seen.has(file.path)) {
      throw new Error(`Duplicate manifest file path: ${file.path}`);
    }
    seen.add(file.path);
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      throw new Error(`Invalid size for ${file.path}`);
    }
    if (!SHA256_HEX_RE.test(String(file.sha256 || ''))) {
      throw new Error(`Invalid sha256 for ${file.path}`);
    }
    hash.update(Buffer.from(`${file.path}\t${file.size}\t${file.sha256}\n`, 'utf8'));
  }
  return hash.digest('hex');
}

export function sortMirrors(mirrors) {
  if (!Array.isArray(mirrors) || mirrors.length === 0) {
    throw new Error('Each manifest file must define at least one mirror');
  }
  return [...mirrors]
    .map((mirror) => {
      const priority = Number(mirror?.priority);
      const url = String(mirror?.url || '').trim();
      if (!Number.isSafeInteger(priority) || priority < 0) {
        throw new Error(`Invalid mirror priority: ${JSON.stringify(mirror)}`);
      }
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`Invalid mirror URL: ${JSON.stringify(url)}`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`Unsupported mirror URL protocol: ${url}`);
      }
      return { url, priority };
    })
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : compareUtf8(a.url, b.url)));
}

export function computeMirrorsDigest(files) {
  const sortedFiles = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  const hash = createHash('sha256');
  for (const file of sortedFiles) {
    validateRelativePath(file.path);
    const sortedMirrors = sortMirrors(file.mirrors);
    for (const mirror of sortedMirrors) {
      hash.update(Buffer.from(`${file.path}\t${mirror.priority}\t${mirror.url}\n`, 'utf8'));
    }
  }
  return hash.digest('hex');
}

export function buildSigningPayload(manifest) {
  const gameId = validateGameId(manifest?.gameId);
  const dataVersion = validateVersionToken(manifest?.dataVersion, 'dataVersion');
  const totalBytes = Number(manifest?.totalBytes);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new Error(`Invalid totalBytes: ${manifest?.totalBytes}`);
  }
  const minClientVersion = String(manifest?.minClientVersion || '').trim();
  if (!minClientVersion || /[\r\n\t]/.test(minClientVersion)) {
    throw new Error(`Invalid minClientVersion: ${JSON.stringify(manifest?.minClientVersion)}`);
  }
  const rootsHash = String(manifest?.rootsHash || '').trim();
  if (!SHA256_HEX_RE.test(rootsHash)) {
    throw new Error(`Invalid rootsHash: ${JSON.stringify(manifest?.rootsHash)}`);
  }
  const mirrorsDigest = computeMirrorsDigest(manifest.files || []);
  return `dukkan-manifest-v2\n${gameId}\n${dataVersion}\n${totalBytes}\n${minClientVersion}\n${rootsHash}\n${mirrorsDigest}\n`;
}

function coercePublicKeyObject(publicKey) {
  if (publicKey && typeof publicKey === 'object' && publicKey.type === 'public') {
    return publicKey;
  }
  if (Buffer.isBuffer(publicKey) || publicKey instanceof Uint8Array) {
    const raw = Buffer.from(publicKey);
    if (raw.length === 32) {
      return createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
        format: 'der',
        type: 'spki'
      });
    }
    throw new Error(`Expected 32-byte raw Ed25519 public key, got ${raw.length} bytes`);
  }
  const text = String(publicKey || '').trim();
  if (text.includes('BEGIN PUBLIC KEY')) {
    return createPublicKey({ key: text, format: 'pem' });
  }
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    const raw = Buffer.from(text, 'hex');
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki'
    });
  }
  throw new Error('Unsupported Ed25519 public key format (expected PEM, 32-byte raw Buffer, or 64-char hex)');
}

export function signManifest(manifestWithoutSig, privateKeyPemOrObj) {
  const keyObj =
    privateKeyPemOrObj && typeof privateKeyPemOrObj === 'object' && privateKeyPemOrObj.type === 'private'
      ? privateKeyPemOrObj
      : createPrivateKey({ key: String(privateKeyPemOrObj).replace(/\\n/g, '\n'), format: 'pem' });

  const payload = buildSigningPayload(manifestWithoutSig);
  const sig = sign(null, Buffer.from(payload, 'utf8'), keyObj);
  return sig.toString('hex');
}

export function verifyManifest(manifest, publicKeyRawOrHexOrPem) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('Manifest must be an object');
  }
  if (manifest.schemaVersion !== 2) {
    throw new Error(`Unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Manifest files array must be non-empty');
  }
  const expectedTotal = manifest.files.reduce((sum, f) => {
    if (!Number.isSafeInteger(f?.size) || f.size < 0) {
      throw new Error(`Invalid file size for ${f?.path}`);
    }
    return sum + f.size;
  }, 0);
  if (expectedTotal !== manifest.totalBytes) {
    throw new Error(`Manifest totalBytes mismatch: declared ${manifest.totalBytes}, measured ${expectedTotal}`);
  }
  for (const file of manifest.files) {
    if (typeof file.critical !== 'boolean') {
      throw new Error(`File ${file.path} missing boolean critical flag`);
    }
  }

  const computedRoots = computeRootsHash(manifest.files);
  if (computedRoots !== manifest.rootsHash) {
    throw new Error(`Manifest rootsHash mismatch: expected ${computedRoots}, got ${manifest.rootsHash}`);
  }

  const sigHex = String(manifest.signature || '').trim();
  if (!SIG_HEX_RE.test(sigHex)) {
    throw new Error('Manifest signature must be 128 lowercase hex chars');
  }

  const keyObj = coercePublicKeyObject(publicKeyRawOrHexOrPem);
  const payload = Buffer.from(buildSigningPayload(manifest), 'utf8');
  const verified = verify(null, payload, keyObj, Buffer.from(sigHex, 'hex'));
  if (!verified) {
    throw new Error('Manifest Ed25519 signature verification failed');
  }
  return {
    ok: true,
    rootsHash: computedRoots,
    mirrorsDigest: computeMirrorsDigest(manifest.files),
    totalBytes: expectedTotal,
    fileCount: manifest.files.length
  };
}

export async function loadPrivateKeyPem(keyPath) {
  if (keyPath) {
    const raw = await readFile(resolve(keyPath), 'utf8');
    if (!raw.includes('BEGIN PRIVATE KEY')) {
      throw new Error(`Invalid Ed25519 PKCS#8 private key file: ${keyPath}`);
    }
    return raw;
  }
  const fromEnv = String(process.env.MANIFEST_SIGNING_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (fromEnv.includes('BEGIN PRIVATE KEY')) {
    return fromEnv;
  }
  throw new Error('Manifest signing private key required via --key or MANIFEST_SIGNING_PRIVATE_KEY');
}

export async function generateManifestV2({
  dir,
  gameId = 'dukkan-game-data',
  dataVersion = '2026.12.1',
  minClientVersion = '1.0.0',
  mirrors = [],
  optionalPrefixes = [],
  excludeNames = [],
  hashCachePath = null,
  onProgress = null,
  privateKeyPem
}) {
  const cleanGameId = validateGameId(gameId);
  const cleanVersion = validateVersionToken(dataVersion, 'dataVersion');
  const cleanMinClient = String(minClientVersion || '1.0.0').trim();
  if (!Array.isArray(mirrors) || mirrors.length === 0) {
    throw new Error('At least one mirror must be provided');
  }

  const scan = await scanDataDirectory(dir, { optionalPrefixes, excludeNames, hashCachePath, onProgress });
  const files = scan.files.map((file) => {
    const fileMirrors = sortMirrors(
      mirrors.map((m, idx) => ({
        url: buildMirrorFileUrl(m.baseUrl, cleanVersion, file.path, {
          appendVersion: m.appendVersion !== false
        }),
        priority: Number.isInteger(m.priority) ? m.priority : idx + 1
      }))
    );
    return {
      path: file.path,
      size: file.size,
      sha256: file.sha256,
      critical: file.critical,
      mirrors: fileMirrors
    };
  });

  const rootsHash = computeRootsHash(files);
  const unsigned = {
    schemaVersion: 2,
    gameId: cleanGameId,
    dataVersion: cleanVersion,
    totalBytes: scan.totalBytes,
    minClientVersion: cleanMinClient,
    files,
    rootsHash
  };
  const signature = signManifest(unsigned, privateKeyPem);
  return {
    ...unsigned,
    signature
  };
}

export function selectPruneTargets(existingVersions, latestVersion) {
  const keep = validateVersionToken(latestVersion, 'latestVersion');
  const targets = [];
  for (const raw of existingVersions || []) {
    const clean = String(raw || '').replace(/\/+$/, '').trim();
    if (!clean) continue;
    validateVersionToken(clean, 'existingVersion');
    if (clean !== keep) {
      targets.push(clean);
    }
  }
  return targets.sort(compareUtf8);
}
