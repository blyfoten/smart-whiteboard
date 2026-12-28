// Runs the real deploy script against throwaway git repositories.
// Run: node test/watch-branch.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'watch-branch.sh');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-deploy-'));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
};
delete env.DEPLOY_BRANCH;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const live = path.join(tmp, 'live');
const dev = path.join(tmp, 'dev');
const deploy = () => execFileSync('bash', [SCRIPT, '--once'], { cwd: live, env, encoding: 'utf8' });
const commit = (text, message) => {
  fs.writeFileSync(path.join(dev, 'app.txt'), text);
  git(dev, 'add', '-A');
  git(dev, 'commit', '-m', message);
};
const served = () => fs.readFileSync(path.join(live, 'app.txt'), 'utf8');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

try {
  git(tmp, 'init', '--bare', '-b', 'main', 'origin.git');
  git(tmp, 'clone', '-q', 'origin.git', 'dev');
  git(dev, 'checkout', '-q', '-B', 'main');
  commit('v1', 'v1');
  git(dev, 'push', '-q', '-u', 'origin', 'main');
  git(tmp, 'clone', '-q', 'origin.git', 'live');

  check('a newer feature branch is never deployed', () => {
    git(dev, 'checkout', '-q', '-b', 'unfinished');
    commit('broken', 'wip');
    git(dev, 'push', '-q', '-u', 'origin', 'unfinished');
    deploy();
    assert.equal(served(), 'v1');
    assert.equal(git(live, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });

  check('a push to main is deployed', () => {
    git(dev, 'checkout', '-q', 'main');
    commit('v2', 'v2');
    git(dev, 'push', '-q', 'origin', 'main');
    assert.match(deploy(), /deployed .* v2/);
    assert.equal(served(), 'v2');
  });

  check('a live checkout left on another branch returns to main', () => {
    git(live, 'fetch', '-q', 'origin');
    git(live, 'checkout', '-q', 'unfinished');
    assert.equal(served(), 'broken');
    deploy();
    assert.equal(served(), 'v2');
  });

  check('uncommitted changes in the live checkout are left alone', () => {
    commit('v3', 'v3');
    git(dev, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(live, 'app.txt'), 'hand edit');
    assert.match(deploy(), /local changes/);
    assert.equal(served(), 'hand edit');
    git(live, 'checkout', '-q', '--', 'app.txt');
    deploy();
    assert.equal(served(), 'v3');
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
