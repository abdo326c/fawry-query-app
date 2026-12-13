// The (UG)/(PG) tag on student_master.program is the shared source of a student's
// level for this app and Finance A/R, so saving must never flip or invent it.
import { describe, expect, it } from 'vitest';
import { ensureProgramHasLevelPrefix } from '../rules.js';

describe('ensureProgramHasLevelPrefix', () => {
  it('keeps the tag a program already has', () => {
    expect(ensureProgramHasLevelPrefix('(UG) Business Administration')).toBe('(UG) Business Administration');
    // Used to become "(PG) Business": the tag was stripped and the default was PG.
    expect(ensureProgramHasLevelPrefix('(UG) Business', '261003401')).toBe('(UG) Business');
  });

  it('leaves an empty program empty instead of saving a bare "(PG)"', () => {
    expect(ensureProgramHasLevelPrefix('')).toBe('');
    expect(ensureProgramHasLevelPrefix(null)).toBe('');
    expect(ensureProgramHasLevelPrefix('(PG)')).toBe('');
  });

  it('tags an untagged program from keywords, then the student ID pattern', () => {
    expect(ensureProgramHasLevelPrefix('Master of Science')).toBe('(PG) Master of Science');
    expect(ensureProgramHasLevelPrefix('Bachelor of Arts')).toBe('(UG) Bachelor of Arts');
    expect(ensureProgramHasLevelPrefix('Business', '261003401')).toBe('(UG) Business');
    expect(ensureProgramHasLevelPrefix('Business', '9123456')).toBe('(PG) Business');
  });

  it('lets an explicit level replace the tag', () => {
    expect(ensureProgramHasLevelPrefix('(PG) Business', 'UG')).toBe('(UG) Business');
  });
});
