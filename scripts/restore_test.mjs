// Proves that the newest backup can really be restored: downloads it from Google Drive, checks its
// checksums, restores it into a throw-away local database file and verifies the result.
// It never connects to the live database (TURSO_DATABASE_URL is not used) and deletes everything it
// downloaded or created. Only row counts are printed.
//
//   node scripts/restore_test.mjs                                      newest backup on Drive
//   node scripts/restore_test.mjs --file <zip> --manifest <json>       a local backup
//
// Env: GDRIVE_TOKEN_JSON, BACKUP_ENCRYPTION_KEY, optional MAX_BACKUP_AGE_DAYS (default 9).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { BACKUP_MANIFEST_NAME_RE, BACKUP_ZIP_NAME_RE, getDriveAccessToken, getGoogleCredentials } from './backup_to_drive.js';
import { restoreBackup } from './restore_from_backup.mjs';

const DRIVE = 'https://www.googleapis.com/drive/v3/files';

/** Age in days of a backup, from the timestamp in its name (UTC on the backup runner). */
export function backupAgeDays(name, now = new Date()) {
  const stamp = BACKUP_ZIP_NAME_RE.exec(name)?.[1];
  if (!stamp) return Infinity;
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  return (now.getTime() - Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)) / 86400000;
}

/** The newest backup zip that has its manifest next to it. */
export function pickNewestBackup(files) {
  const manifests = new Map();
  const zips = [];
  for (const f of files) {
    const zip = BACKUP_ZIP_NAME_RE.exec(f.name || '');
    const manifest = BACKUP_MANIFEST_NAME_RE.exec(f.name || '');
    if (zip) zips.push({ ...f, stamp: zip[1] });
    else if (manifest) manifests.set(manifest[1], f);
  }
  zips.sort((a, b) => b.stamp.localeCompare(a.stamp));
  if (zips.length === 0) throw new Error('No backup was found on Google Drive.');
  const manifest = manifests.get(zips[0].stamp);
  if (!manifest) throw new Error(`The newest backup ${zips[0].name} has no manifest file.`);
  return { zip: zips[0], manifest };
}

export async function downloadNewestBackup(accessToken, dir, { fetchImpl = fetch } = {}) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const files = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: "name contains 'fawry_backup_' and trashed = false",
      fields: 'nextPageToken,files(id,name)',
      pageSize: '1000',
      ...(pageToken ? { pageToken } : {})
    });
    const res = await fetchImpl(`${DRIVE}?${params}`, { headers });
    if (!res.ok) throw new Error(`Google Drive listing failed: HTTP ${res.status}`);
    const json = await res.json();
    files.push(...(json.files || []));
    pageToken = json.nextPageToken || '';
  } while (pageToken);

  const { zip, manifest } = pickNewestBackup(files);
  const download = async (file) => {
    const res = await fetchImpl(`${DRIVE}/${encodeURIComponent(file.id)}?alt=media`, { headers });
    if (!res.ok || !res.body) throw new Error(`Download of ${file.name} failed: HTTP ${res.status}`);
    const target = path.join(dir, path.basename(file.name));
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(target));
    return target;
  };
  return { name: zip.name, zipPath: await download(zip), manifestPath: await download(manifest) };
}

/** Restores a backup into a new local database file inside `dir` and checks the result. */
export async function testRestore({ zipPath, manifestPath, dir, decryptionKey = process.env.BACKUP_ENCRYPTION_KEY || '', log = console.log }) {
  const db = createClient({ url: pathToFileURL(path.join(dir, 'restore-test.db')).href });
  try {
    await db.executeMultiple(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8'));
    const result = await restoreBackup({
      zipPath, externalManifestPath: manifestPath, decryptionKey, db, confirm: true, actor: 'restore test', log
    });
    const integrity = await db.execute('PRAGMA integrity_check');
    const verdict = String(Object.values(integrity.rows[0] || {})[0]);
    if (verdict !== 'ok') throw new Error(`The restored database failed its integrity check: ${verdict}`);
    for (const table of ['app_users', 'transactions', 'student_master']) {
      if (!(result.counts[table] > 0)) throw new Error(`The restored database has no rows in ${table}.`);
    }
    return result;
  } finally {
    db.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const option = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fawry-restore-test-'));
  try {
    let backup;
    if (option('--file')) {
      backup = { name: path.basename(option('--file')), zipPath: path.resolve(option('--file')), manifestPath: option('--manifest') ? path.resolve(option('--manifest')) : null };
    } else {
      const creds = getGoogleCredentials();
      if (!creds?.refreshToken) throw new Error('Google Drive credentials are missing (GDRIVE_TOKEN_JSON).');
      backup = await downloadNewestBackup(await getDriveAccessToken(creds), dir);
      const maxAge = Number(process.env.MAX_BACKUP_AGE_DAYS || 9);
      const age = backupAgeDays(backup.name);
      if (age > maxAge) throw new Error(`The newest backup ${backup.name} is ${Math.floor(age)} days old (limit ${maxAge}). The weekly backup has stopped working.`);
    }
    console.log(`Testing ${backup.name}`);
    const { counts } = await testRestore({ ...backup, dir });
    const summary = `Restore test passed: ${backup.name}, ${Object.values(counts).reduce((a, b) => a + b, 0).toLocaleString('en-US')} rows in ${Object.keys(counts).length} tables.`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (err) {
      console.error(`Could not delete ${dir} (${err.code}). It holds a copy of the database: delete it yourself.`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch(err => {
    console.error(`Restore test FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}
