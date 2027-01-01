import { describe, expect, test, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('../supabase.js', () => ({
  supabase: {}
}));

import {
  readIndexedDbCache,
  writeIndexedDbCache,
  clearIndexedDbCache
} from '../app-utils.js';

const rootDir = path.resolve(__dirname, '..');

describe('Stage 1 Multi-User Performance Optimizations & DB Storage Meter', () => {
  test('rules.js caps parallel bursts via a bounded sliding worker pool', () => {
    const rulesSrc = fs.readFileSync(path.join(rootDir, 'rules.js'), 'utf8');
    expect(rulesSrc).toContain('const CONCURRENCY = Math.min(6, bounds.length);');
    expect(rulesSrc).toContain('concurrency = 4) {');
    expect(rulesSrc).toContain('idChunkSize = 300, concurrency = 4');
    expect(rulesSrc).not.toContain('const PARALLEL_CHUNKS = 12;');
  });

  test('IndexedDB cache helpers degrade gracefully when indexedDB is unavailable', async () => {
    expect(await readIndexedDbCache('student_master_v1')).toBeNull();
    expect(await writeIndexedDbCache('student_master_v1', { rows: [] })).toBe(false);
    expect(await clearIndexedDbCache('student_master_v1')).toBe(false);
  });
});
