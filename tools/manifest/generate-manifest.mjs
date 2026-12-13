import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateManifestV2, loadPrivateKeyPem } from './manifest-lib.mjs';

export function parseGenerateArgs(argv) {
  const args = {
    gameId: 'gta-vi',
    dataVersion: '2026.12.1',
    minClientVersion: '1.0.0',
    out: 'data-manifest.json',
    primaryBaseUrl: 'https://cdn.dukkangames.com/data',
    fallbackBaseUrls: [],
    optionalPrefixes: [],
    excludeNames: [],
    hashCache: null,
    progress: false,
    flatUrls: false
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--dir' && next) { args.dir = next; i++; }
    else if (flag === '--out' && next) { args.out = next; i++; }
    else if (flag === '--game-id' && next) { args.gameId = next; i++; }
    else if (flag === '--data-version' && next) { args.dataVersion = next; i++; }
    else if (flag === '--min-client-version' && next) { args.minClientVersion = next; i++; }
    else if (flag === '--primary-base-url' && next) { args.primaryBaseUrl = next; i++; }
    else if (flag === '--fallback-base-url' && next) { args.fallbackBaseUrls.push(next); i++; }
    else if (flag === '--optional-prefix' && next) { args.optionalPrefixes.push(next); i++; }
    else if (flag === '--exclude' && next) { args.excludeNames.push(next); i++; }
    else if (flag === '--hash-cache' && next) { args.hashCache = next; i++; }
    else if (flag === '--progress') { args.progress = true; }
    else if (flag === '--key' && next) { args.key = next; i++; }
    else if (flag === '--flat-urls') { args.flatUrls = true; }
    else if (flag === '--dry-run') { args.dryRun = true; }
    else if (flag === '--help' || flag === '-h') { args.help = true; }
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  return args;
}

export async function runGenerateManifest(argv = process.argv.slice(2)) {
  const args = parseGenerateArgs(argv);
  if (args.help) {
    console.log(
      'Usage: node tools/manifest/generate-manifest.mjs --dir <game-data-dir> [--out data-manifest.json] [--game-id gta-vi] [--data-version 2026.12.1] [--min-client-version 1.0.0] [--primary-base-url URL] [--fallback-base-url URL]... [--optional-prefix path]... [--exclude name]... [--hash-cache path] [--progress] [--key path.pem] [--dry-run]'
    );
    return null;
  }
  if (!args.dir) {
    throw new Error('--dir <game-data-dir> is required');
  }

  const mirrors = [
    { baseUrl: args.primaryBaseUrl, priority: 1, appendVersion: !args.flatUrls },
    ...args.fallbackBaseUrls.map((url, idx) => ({
      baseUrl: url,
      priority: idx + 2,
      appendVersion: !args.flatUrls
    }))
  ];

  const onProgress = args.progress
    ? (ev) => {
        const pct = ev.totalBytes > 0 ? ((ev.bytesDone / ev.totalBytes) * 100).toFixed(1) : '100.0';
        const doneGiB = (ev.bytesDone / 1073741824).toFixed(2);
        const totalGiB = (ev.totalBytes / 1073741824).toFixed(2);
        if (ev.stage === 'file_done') {
          const mode = ev.cached ? 'CACHED' : 'HASHED';
          process.stderr.write(`[${ev.index}/${ev.totalFiles}] ${mode} ${ev.path} (${doneGiB}/${totalGiB} GiB, ${pct}%)\n`);
        } else {
          process.stderr.write(`[${ev.index}/${ev.totalFiles}] HASHING ${ev.path} (${doneGiB}/${totalGiB} GiB, ${pct}%)\n`);
        }
      }
    : null;

  const privateKeyPem = await loadPrivateKeyPem(args.key);
  const manifest = await generateManifestV2({
    dir: args.dir,
    gameId: args.gameId,
    dataVersion: args.dataVersion,
    minClientVersion: args.minClientVersion,
    mirrors,
    optionalPrefixes: args.optionalPrefixes,
    excludeNames: args.excludeNames,
    hashCachePath: args.hashCache,
    onProgress,
    privateKeyPem
  });

  const outPath = resolve(args.out);
  const sigPath = `${outPath}.sig`;
  if (!args.dryRun) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await writeFile(sigPath, manifest.signature + '\n', 'utf8');
  }

  console.log(
    JSON.stringify({
      ok: true,
      dryRun: Boolean(args.dryRun),
      outPath: args.dryRun ? null : outPath,
      sigPath: args.dryRun ? null : sigPath,
      gameId: manifest.gameId,
      dataVersion: manifest.dataVersion,
      fileCount: manifest.files.length,
      totalBytes: manifest.totalBytes,
      rootsHash: manifest.rootsHash
    })
  );
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runGenerateManifest().catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
