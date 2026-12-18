#!/usr/bin/env node
// Adds an "admin" notification to the shared notification center when a scheduled
// GitHub job fails, so admins see it in both apps (not only as a GitHub issue).
// Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, TITLE, RUN_URL. One notification per job per day.
import { createClient } from '@libsql/client';
import { addNotification } from '../api/_lib/notifications.js';

const url = process.env.TURSO_DATABASE_URL || '';
const title = String(process.env.TITLE || 'Scheduled job failed').trim();
const runUrl = String(process.env.RUN_URL || '').trim();
if (!url) {
    console.log('TURSO_DATABASE_URL is not set; no notification added.');
    process.exit(0);
}
const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
const day = new Date().toISOString().slice(0, 10);
const ok = await addNotification(db, {
    source: 'jobs',
    category: 'job',
    severity: 'error',
    audience: 'admin',
    title,
    body: runUrl ? `See the run log: ${runUrl}` : 'See the GitHub Actions run log.',
    actor: 'GitHub Actions',
    dedupeKey: `job:${title}:${day}`
});
console.log(ok ? 'Notification added.' : 'Could not add the notification.');
