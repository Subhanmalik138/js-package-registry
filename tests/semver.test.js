import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVersion, isValidVersion, compareVersions,
  satisfies, maxSatisfying, sortVersions,
} from '../src/semver.js';

describe('parseVersion', () => {
  it('parses a plain version', () => {
    const v = parseVersion('1.2.3');
    assert.equal(v.major, 1);
    assert.equal(v.minor, 2);
    assert.equal(v.patch, 3);
    assert.deepEqual(v.prerelease, []);
  });

  it('parses prerelease and build metadata', () => {
    const v = parseVersion('1.0.0-alpha.1+build.5');
    assert.deepEqual(v.prerelease, ['alpha', '1']);
    assert.equal(v.build, 'build.5');
  });

  it('rejects malformed versions', () => {
    for (const bad of ['1.2', 'v1.2.3', '01.2.3', '1.2.3.4', '', '1.2.x', null, 42]) {
      assert.equal(parseVersion(bad), null, String(bad));
    }
  });

  it('isValidVersion agrees with parseVersion', () => {
    assert.equal(isValidVersion('0.0.4'), true);
    assert.equal(isValidVersion('1.0'), false);
  });
});

describe('compareVersions', () => {
  it('orders by major/minor/patch', () => {
    assert.ok(compareVersions('1.0.0', '2.0.0') < 0);
    assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  });

  it('ranks a release above its prereleases', () => {
    assert.ok(compareVersions('1.0.0', '1.0.0-alpha') > 0);
    assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
    assert.ok(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta') < 0);
    assert.ok(compareVersions('1.0.0-beta.2', '1.0.0-beta.11') < 0);
  });

  it('ignores build metadata', () => {
    assert.equal(compareVersions('1.0.0+a', '1.0.0+b'), 0);
  });
});

describe('satisfies', () => {
  it('matches exact versions and *', () => {
    assert.equal(satisfies('1.2.3', '1.2.3'), true);
    assert.equal(satisfies('1.2.4', '1.2.3'), false);
    assert.equal(satisfies('9.9.9', '*'), true);
    assert.equal(satisfies('9.9.9', 'latest'), true);
  });

  it('handles caret ranges including 0.x rules', () => {
    assert.equal(satisfies('1.9.9', '^1.2.3'), true);
    assert.equal(satisfies('2.0.0', '^1.2.3'), false);
    assert.equal(satisfies('0.2.9', '^0.2.3'), true);
    assert.equal(satisfies('0.3.0', '^0.2.3'), false);
    assert.equal(satisfies('0.0.3', '^0.0.3'), true);
    assert.equal(satisfies('0.0.4', '^0.0.3'), false);
  });

  it('handles tilde ranges', () => {
    assert.equal(satisfies('1.2.9', '~1.2.3'), true);
    assert.equal(satisfies('1.3.0', '~1.2.3'), false);
    assert.equal(satisfies('1.9.0', '~1'), true);
    assert.equal(satisfies('2.0.0', '~1'), false);
  });

  it('handles x-ranges and comparator sets', () => {
    assert.equal(satisfies('1.2.9', '1.2.x'), true);
    assert.equal(satisfies('1.3.0', '1.2.x'), false);
    assert.equal(satisfies('2.5.0', '2.x'), true);
    assert.equal(satisfies('1.5.0', '>=1.2.3 <2.0.0'), true);
    assert.equal(satisfies('2.0.0', '>=1.2.3 <2.0.0'), false);
  });

  it('handles hyphen ranges and || unions', () => {
    assert.equal(satisfies('1.5.0', '1.2.3 - 2.3.4'), true);
    assert.equal(satisfies('2.3.5', '1.2.3 - 2.3.4'), false);
    assert.equal(satisfies('2.0.0', '^1.0.0 || ^2.0.0'), true);
    assert.equal(satisfies('3.0.0', '^1.0.0 || ^2.0.0'), false);
  });

  it('excludes prereleases unless the range mentions one', () => {
    assert.equal(satisfies('2.0.0-beta.1', '^1.0.0'), false);
    assert.equal(satisfies('2.0.0-beta.1', '>=2.0.0-beta.1'), true);
    assert.equal(satisfies('1.0.0-alpha', '^1.0.0-alpha'), true);
    assert.equal(satisfies('1.0.0-alpha', '*'), false);
  });

  it('returns false for an invalid version, throws for an invalid range', () => {
    assert.equal(satisfies('not-a-version', '^1.0.0'), false);
    assert.throws(() => satisfies('1.0.0', '>=banana'));
  });
});

describe('maxSatisfying / sortVersions', () => {
  it('picks the highest satisfying version', () => {
    assert.equal(maxSatisfying(['1.0.0', '1.2.3', '1.9.0', '2.0.0'], '^1.0.0'), '1.9.0');
    assert.equal(maxSatisfying(['1.0.0', '2.0.0'], '^3.0.0'), null);
  });

  it('sorts versions numerically, not lexicographically', () => {
    assert.deepEqual(sortVersions(['1.10.0', '1.9.0', '1.2.3']), ['1.2.3', '1.9.0', '1.10.0']);
  });
});
