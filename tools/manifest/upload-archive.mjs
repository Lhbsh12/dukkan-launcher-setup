import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createExcludeMatcher, validateRelativePath, validateVersionToken } from './manifest-lib.mjs';

export function parseUploadArchiveArgs(argv) {
  const args = {
    identifier: 'gta-vi-2026-12-1',
    dataVersion: '2026.12.1',
    dryRun: false,
    excludes: []
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--dir' && next) { args.dir = next; i++; }
    else if (flag === '--identifier' && next) { args.identifier = next; i++; }
    else if (flag === '--data-version' && next) { args.dataVersion = next; i++; }
    else if (flag === '--exclude' && next) { args.excludes.push(next); i++; }
    else if (flag === '--dry-run') { args.dryRun = true; }
    else if (flag === '--help' || flag === '-h') { args.help = true; }
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  return args;
}

export function buildArchiveUploadPlan({ dir, identifier, dataVersion, excludes = [] }) {
  const version = validateVersionToken(dataVersion, 'dataVersion');
  const item = String(identifier || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,99}$/.test(item)) {
    throw new Error(`Invalid Internet Archive identifier: ${JSON.stringify(identifier)}`);
  }
  const absRoot = resolve(dir);
  const ignored = new Set(['data-manifest.json', 'data-manifest.json.sig', '.quarantine', 'download-state.json']);
  const matchesExclude = createExcludeMatcher(excludes);
  const files = [];
  function walk(cur) {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (ignored.has(entry.name) || entry.name.endsWith('.part') || matchesExclude(entry.name)) continue;
      const full = resolve(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(absRoot, full).split(sep).join('/');
        if (ignored.has(rel) || matchesExclude(entry.name, rel)) continue;
        validateRelativePath(rel);
        const remoteName = `${version}/${rel}`;
        files.push({ localPath: full, remoteName, bytes: statSync(full).size });
      }
    }
  }
  walk(absRoot);
  if (files.length === 0) {
    throw new Error(`No files found to upload in ${absRoot}`);
  }
  return {
    identifier: item,
    version,
    baseMirrorUrl: `https://archive.org/download/${item}`,
    files,
    commands: files.map((file) => [
      'ia',
      ['upload', item, file.localPath, `--remote-name=${file.remoteName}`, '--checksum', '--retries=5']
    ])
  };
}

export function runUploadArchive(argv = process.argv.slice(2), { execFn = execFileSync } = {}) {
  const args = parseUploadArchiveArgs(argv);
  if (args.help) {
    console.log(
      'Usage: node tools/manifest/upload-archive.mjs --dir <game-data-dir> --identifier <ia-item-id> [--data-version 2026.12.1] [--exclude pattern]... [--dry-run]'
    );
    return { ok: true, help: true };
  }
  if (!args.dir) {
    throw new Error('--dir <game-data-dir> is required');
  }
  if (!existsSync(resolve(args.dir))) {
    throw new Error(`Source directory does not exist: ${resolve(args.dir)}`);
  }

  const plan = buildArchiveUploadPlan(args);
  if (args.dryRun) {
    const out = {
      ok: true,
      dryRun: true,
      identifier: plan.identifier,
      version: plan.version,
      baseMirrorUrl: plan.baseMirrorUrl,
      fileCount: plan.files.length,
      totalBytes: plan.files.reduce((s, f) => s + f.bytes, 0),
      commands: plan.commands.map(([cmd, cArgs]) => `${cmd} ${cArgs.join(' ')}`)
    };
    console.log(JSON.stringify(out, null, 2));
    return out;
  }

  try {
    execFn('ia', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error(
      'Internet Archive CLI ("ia") is not installed or configured. Install via "pip install internetarchive" and run "ia configure" before uploading.'
    );
  }

  for (const [cmd, cmdArgs] of plan.commands) {
    execFn(cmd, cmdArgs, { stdio: 'inherit' });
  }
  const res = {
    ok: true,
    dryRun: false,
    identifier: plan.identifier,
    version: plan.version,
    baseMirrorUrl: plan.baseMirrorUrl,
    fileCount: plan.files.length
  };
  console.log(JSON.stringify(res));
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runUploadArchive();
  } catch (error) {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  }
}
