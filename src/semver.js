/**
 * SemVer 2.0.0 parsing, comparison and range matching.
 *
 * Zero dependencies. Implements the subset of npm's range grammar that
 * registries actually need: exact versions, caret/tilde ranges, x-ranges,
 * comparator sets, hyphen ranges and `||` unions.
 */

const VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Parse a version string into its components. Returns null when invalid. */
export function parseVersion(input) {
  if (typeof input !== 'string') return null;
  const m = VERSION_RE.exec(input.trim());
  if (!m) return null;
  return {
    raw: input.trim(),
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
    build: m[5] || null,
  };
}

export function isValidVersion(input) {
  return parseVersion(input) !== null;
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1; // numeric identifiers sort before alphanumeric
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compare two versions (strings or parsed objects).
 * Returns negative when a < b, 0 when equal, positive when a > b.
 * Build metadata is ignored, per the SemVer spec.
 */
export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (!va || !vb) throw new Error('compareVersions: invalid version');
  for (const key of ['major', 'minor', 'patch']) {
    if (va[key] !== vb[key]) return va[key] - vb[key];
  }
  // A version without a prerelease outranks one with it.
  if (va.prerelease.length === 0 && vb.prerelease.length === 0) return 0;
  if (va.prerelease.length === 0) return 1;
  if (vb.prerelease.length === 0) return -1;
  const len = Math.max(va.prerelease.length, vb.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= va.prerelease.length) return -1; // shorter prerelease is lower
    if (i >= vb.prerelease.length) return 1;
    const c = compareIdentifiers(va.prerelease[i], vb.prerelease[i]);
    if (c !== 0) return c;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

function isX(id) {
  return id === undefined || id === '' || id === 'x' || id === 'X' || id === '*';
}

/** Expand a single comparator token (no spaces, no ||) into {op, version}. */
function parseComparator(token) {
  const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  if (!m) throw new Error(`Invalid range token: ${token}`);
  const op = m[1] || '=';
  const raw = m[2];
  // Partial versions: "1", "1.2", "1.2.x", "1.x"
  const parts = raw.split('.');
  if (parts.some(isX)) {
    return { op, partial: parts.map((p) => (isX(p) ? null : Number(p))) };
  }
  const v = parseVersion(raw);
  if (!v) throw new Error(`Invalid version in range: ${raw}`);
  return { op, version: v };
}

function comparatorSatisfies(version, comp) {
  if (comp.partial) {
    const [maj, min, pat] = comp.partial;
    if (maj === null) return true; // "*", "x"
    if (version.major !== maj) return false;
    if (min === null) return true;
    if (version.minor !== min) return false;
    if (pat === null) return true;
    if (comp.op === '=') return version.patch === pat;
    return compareVersions(version, {
      major: maj, minor: min, patch: pat, prerelease: [], build: null,
    }) >= 0;
  }
  const c = compareVersions(version, comp.version);
  switch (comp.op) {
    case '=': return c === 0;
    case '>': return c > 0;
    case '>=': return c >= 0;
    case '<': return c < 0;
    case '<=': return c <= 0;
    default: return false;
  }
}

function expandCaret(v) {
  // ^1.2.3 := >=1.2.3 <2.0.0 ; ^0.2.3 := >=0.2.3 <0.3.0 ; ^0.0.3 := >=0.0.3 <0.0.4
  const upper = v.major > 0
    ? { major: v.major + 1, minor: 0, patch: 0 }
    : v.minor > 0
      ? { major: 0, minor: v.minor + 1, patch: 0 }
      : { major: 0, minor: 0, patch: v.patch + 1 };
  return [
    { op: '>=', version: v },
    { op: '<', version: { ...upper, prerelease: [], build: null } },
  ];
}

function expandTilde(v, bumpMajor) {
  // ~1.2.3 := >=1.2.3 <1.3.0 ; ~1.2 := >=1.2.0 <1.3.0 ; ~1 := >=1.0.0 <2.0.0
  const upper = bumpMajor
    ? { major: v.major + 1, minor: 0, patch: 0 }
    : { major: v.major, minor: v.minor + 1, patch: 0 };
  return [
    { op: '>=', version: v },
    { op: '<', version: { ...upper, prerelease: [], build: null } },
  ];
}

/** Parse one `||`-free range alternative into a list of comparators (ANDed). */
function parseRangeSet(text) {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'latest') return [];

  // Hyphen range: "1.2.3 - 2.3.4"
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphen) {
    const lo = parseVersion(hyphen[1]);
    const hi = parseVersion(hyphen[2]);
    if (!lo || !hi) throw new Error(`Invalid hyphen range: ${text}`);
    return [{ op: '>=', version: lo }, { op: '<=', version: hi }];
  }

  const comparators = [];
  for (const token of trimmed.split(/\s+/)) {
    if (token.startsWith('^')) {
      const v = parseVersion(token.slice(1));
      if (!v) throw new Error(`Invalid caret range: ${token}`);
      comparators.push(...expandCaret(v));
    } else if (token.startsWith('~')) {
      const raw = token.slice(1);
      const parts = raw.split('.');
      const filled = [...parts];
      while (filled.length < 3) filled.push('0');
      const v = parseVersion(filled.join('.'));
      if (!v) throw new Error(`Invalid tilde range: ${token}`);
      comparators.push(...expandTilde(v, parts.length < 2));
    } else {
      comparators.push(parseComparator(token));
    }
  }
  return comparators;
}

/**
 * Does `version` satisfy `range`?
 * Throws on a malformed range; returns false for a malformed version.
 */
export function satisfies(versionInput, rangeInput) {
  const version = typeof versionInput === 'string' ? parseVersion(versionInput) : versionInput;
  if (!version) return false;
  const range = String(rangeInput ?? '').trim();
  if (range === '' || range === '*' || range.toLowerCase() === 'latest') {
    // A bare wildcard never matches a prerelease (npm rule).
    return version.prerelease.length === 0;
  }
  return range.split('||').some((alt) => {
    const comps = parseRangeSet(alt);
    // npm rule: a prerelease version only satisfies a range that mentions a
    // prerelease of the same major.minor.patch (e.g. ^1.0.0 never matches
    // 2.0.0-beta.1, even though it sorts below 2.0.0).
    if (version.prerelease.length > 0) {
      const allowed = comps.some((c) => c.version
        && c.version.prerelease.length > 0
        && c.version.major === version.major
        && c.version.minor === version.minor
        && c.version.patch === version.patch);
      if (!allowed) return false;
    }
    return comps.every((c) => comparatorSatisfies(version, c));
  });
}

/** Highest version in `versions` satisfying `range`, or null. */
export function maxSatisfying(versions, range) {
  let best = null;
  for (const v of versions) {
    const parsed = typeof v === 'string' ? parseVersion(v) : v;
    if (!parsed) continue;
    if (!satisfies(parsed, range)) continue;
    if (!best || compareVersions(parsed, best) > 0) best = parsed;
  }
  return best ? best.raw : null;
}

/** Sort version strings ascending (invalid entries are dropped). */
export function sortVersions(versions) {
  return versions
    .map((v) => (typeof v === 'string' ? parseVersion(v) : v))
    .filter(Boolean)
    .sort(compareVersions)
    .map((v) => v.raw);
}
