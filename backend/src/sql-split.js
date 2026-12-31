/**
 * Split SQL into statements on top-level semicolons, respecting dollar-quoted
 * blocks ($$ … $$, $f$ … $f$), single quotes and line comments — schema.sql has
 * do-blocks whose bodies contain semicolons. Used by scripts/migrate.mjs and by
 * the demo API when it rebuilds its own database (demo-db.js).
 */
export function splitStatements(sql) {
  const out = [];
  let buf = '';
  let i = 0;
  let quote = null; // "'" or a dollar tag like "$f$"

  while (i < sql.length) {
    const rest = sql.slice(i);

    if (!quote && rest.startsWith('--')) {
      const nl = sql.indexOf('\n', i);
      const end = nl === -1 ? sql.length : nl;
      buf += sql.slice(i, end);
      i = end;
      continue;
    }
    if (!quote) {
      const tag = /^\$[A-Za-z_]*\$/.exec(rest);
      if (tag) { quote = tag[0]; buf += quote; i += quote.length; continue; }
      if (rest[0] === "'") { quote = "'"; buf += "'"; i++; continue; }
      if (rest[0] === ';') { out.push(buf.trim()); buf = ''; i++; continue; }
    } else if (quote === "'") {
      if (rest[0] === "'") { quote = null; buf += "'"; i++; continue; }
    } else if (rest.startsWith(quote)) {
      buf += quote; i += quote.length; quote = null; continue;
    }
    buf += sql[i];
    i++;
  }
  if (buf.trim()) out.push(buf.trim());

  // A statement carries the comment lines that preceded it. Strip those only to
  // decide whether anything real is left — dropping any chunk that merely *starts*
  // with "--" would silently discard the DDL sitting underneath the comment.
  return out.filter((s) => s.replace(/^[ \t]*--.*$/gm, '').trim().length > 0);
}
