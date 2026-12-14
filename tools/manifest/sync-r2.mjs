import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectPruneTargets, validateVersionToken } from './manifest-lib.mjs';

function parsePositiveIntOption(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return String(n);
}

export function parseSyncR2Args(argv) {
  const args = {
    remoteRoot: 'r2:dukkan-data/data',
    dataVersion: '2026.12.1',
    prune: false,
    dryRun: false,
    excludes: [],
    transfers: '8',
    s3ChunkSize: null,
    s3UploadConcurrency: null,
    stats: null,
    retries: null
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--dir' && next) { args.dir = next; i++; }
    else if (flag === '--manifest' && next) { args.manifest = next; i++; }
    else if (flag === '--data-version' && next) { args.dataVersion = next; i++; }
    else if (flag === '--remote-root' && next) { args.remoteRoot = next; i++; }
    else if (flag === '--exclude' && next) { args.excludes.push(next); i++; }
    else if (flag === '--transfers' && next) { args.transfers = parsePositiveIntOption(next, 'transfers'); i++; }
    else if (flag === '--s3-chunk-size' && next) { args.s3ChunkSize = String(next).trim(); i++; }
    else if (flag === '--s3-upload-concurrency' && next) { args.s3UploadConcurrency = parsePositiveIntOption(next, 's3UploadConcurrency'); i++; }
    else if (flag === '--stats' && next) { args.stats = String(next).trim(); i++; }
    else if (flag === '--retries' && next) { args.retries = parsePositiveIntOption(next, 'retries'); i++; }
    else if (flag === '--prune') { args.prune = true; }
    else if (flag === '--no-prune') { args.prune = false; }
    else if (flag === '--dry-run') { args.dryRun = true; }
    else if (flag === '--help' || flag === '-h') { args.help = true; }
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  return args;
}

export function buildR2SyncPlan({
  dir,
  manifest,
  dataVersion,
  remoteRoot = 'r2:dukkan-data/data',
  prune = false,
  excludes = [],
  transfers = '8',
  s3ChunkSize = null,
  s3UploadConcurrency = null,
  stats = null,
  retries = null
}) {
  const version = validateVersionToken(dataVersion, 'dataVersion');
  const cleanRemote = String(remoteRoot || 'r2:dukkan-data/data').replace(/\/+$/, '');
  const versionDest = `${cleanRemote}/${version}`;
  const copyArgs = [
    'copy',
    resolve(dir),
    versionDest,
    '--checksum',
    '--transfers',
    parsePositiveIntOption(transfers || '8', 'transfers')
  ];
  if (s3ChunkSize) {
    copyArgs.push('--s3-chunk-size', String(s3ChunkSize).trim());
  }
  if (s3UploadConcurrency) {
    copyArgs.push('--s3-upload-concurrency', parsePositiveIntOption(s3UploadConcurrency, 's3UploadConcurrency'));
  }
  if (retries) {
    copyArgs.push('--retries', parsePositiveIntOption(retries, 'retries'), '--low-level-retries', '20', '--retries-sleep', '10s');
  }
  if (stats) {
    copyArgs.push('--stats', String(stats).trim(), '--stats-one-line', '--stats-log-level', 'NOTICE');
  }
  copyArgs.push(
    '--exclude',
    '*.part',
    '--exclude',
    'download-state.json',
    '--exclude',
    'data-manifest.json',
    '--exclude',
    'data-manifest.json.sig',
    '--exclude',
    '.quarantine/**'
  );
  for (const pattern of excludes || []) {
    const clean = String(pattern || '').trim();
    if (clean) {
      copyArgs.push('--exclude', clean);
    }
  }
  const commands = [['rclone', copyArgs]];
  if (manifest) {
    const manifestPath = resolve(manifest);
    const sigPath = `${manifestPath}.sig`;
    commands.push(['rclone', ['copyto', manifestPath, `${cleanRemote}/data-manifest.json`, '--checksum']]);
    if (existsSync(sigPath)) {
      commands.push(['rclone', ['copyto', sigPath, `${cleanRemote}/data-manifest.json.sig`, '--checksum']]);
    }
  }
  return { version, cleanRemote, versionDest, prune, commands };
}

function listRcloneRemotes(execFn) {
  try {
    const out = execFn('rclone', ['listremotes'], { encoding: 'utf8' });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    throw new Error(`rclone is required for R2 upload/sync: ${error.message}`);
  }
}

export function runSyncR2(argv = process.argv.slice(2), { execFn = execFileSync } = {}) {
  const args = parseSyncR2Args(argv);
  if (args.help) {
    console.log(
      'Usage: node tools/manifest/sync-r2.mjs --dir <game-data-dir> [--manifest data-manifest.json] [--data-version 2026.12.1] [--remote-root r2:dukkan-data/data] [--exclude pattern]... [--transfers 8] [--s3-chunk-size 32M] [--s3-upload-concurrency 2] [--retries 10] [--stats 60s] [--prune] [--dry-run]'
    );
    return { ok: true, help: true };
  }
  if (!args.dir) {
    throw new Error('--dir <game-data-dir> is required');
  }
  const absDir = resolve(args.dir);
  if (!existsSync(absDir)) {
    throw new Error(`Source directory does not exist: ${absDir}`);
  }

  const plan = buildR2SyncPlan(args);
  const remotePrefix = plan.cleanRemote.split(':')[0] + ':';

  if (args.dryRun) {
    const summary = {
      ok: true,
      dryRun: true,
      version: plan.version,
      destination: plan.versionDest,
      pruneOlderVersions: plan.prune,
      commands: plan.commands.map(([cmd, cArgs]) => `${cmd} ${cArgs.join(' ')}`)
    };
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  }

  const remotes = listRcloneRemotes(execFn);
  if (!remotes.includes(remotePrefix)) {
    throw new Error(
      `Configured rclone remote "${remotePrefix}" was not found (found: ${remotes.join(', ') || 'none'}). Enable R2 in Cloudflare Dashboard and run "rclone config" before syncing.`
    );
  }

  for (const [cmd, cmdArgs] of plan.commands) {
    execFn(cmd, cmdArgs, { stdio: 'inherit' });
  }

  const pruned = [];
  if (plan.prune) {
    const lsOut = execFn('rclone', ['lsf', '--dirs-only', plan.cleanRemote], { encoding: 'utf8' });
    const existing = lsOut
      .split(/\r?\n/)
      .map((line) => line.replace(/\/+$/, '').trim())
      .filter(Boolean);
    const toDelete = selectPruneTargets(existing, plan.version);
    for (const oldVersion of toDelete) {
      execFn('rclone', ['purge', `${plan.cleanRemote}/${oldVersion}`], { stdio: 'inherit' });
      pruned.push(oldVersion);
    }
  }

  const result = { ok: true, dryRun: false, version: plan.version, destination: plan.versionDest, pruned };
  console.log(JSON.stringify(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runSyncR2();
  } catch (error) {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  }
}
