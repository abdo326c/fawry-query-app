// Same rule as rules.js isIdValidationExempt(): the label contains the WORD dip / diploma /
// workshop / workshops (JS /\b(dip|diploma|workshops?)\b/). SQLite has no regex, so the word
// boundary is expressed with GLOB character classes: the token must be preceded and followed by
// the string edge or a non-word character ([^a-z0-9_], which -- like JS \b -- also treats
// non-ASCII characters as non-word). Kept in sync with app-utils.js SUPABASE_EXEMPT_OR_FILTER
// by tests/money-erp-dashboard.test.js.
const EXEMPT_LABEL_TOKENS = ['dip', 'diploma', 'workshop', 'workshops'];
function exemptWordMatchSql(col) {
  const v = `LOWER(COALESCE(${col}, ''))`;
  const nw = '[^a-z0-9_]';
  return EXEMPT_LABEL_TOKENS.map(t =>
    `${v} = '${t}' OR ${v} GLOB '${t}${nw}*' OR ${v} GLOB '*${nw}${t}' OR ${v} GLOB '*${nw}${t}${nw}*'`
  ).join('\n  OR ');
}
export const EXEMPT_MAPPING_SQL = `(
  ${exemptWordMatchSql('mapping')}
  OR ${exemptWordMatchSql('second_mapping')}
)`;

/** True for a payment whose student ID is missing or wrong. Used by the API and scripts/database_hygiene.js. */
export const INVALID_ID_SQL = `(COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${EXEMPT_MAPPING_SQL})`;
