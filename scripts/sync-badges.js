#!/usr/bin/env node
/**
 * Refresh the README test-count and coverage badges from a full Jest run.
 * Release-time only (`npm run badges`); never part of the commit hooks.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const run = spawnSync('npx', ['jest', '--coverage', '--coverageReporters=text-summary'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
const output = `${run.stdout}\n${run.stderr}`;
const tests = output.match(/Tests:\s+(\d+) passed,\s+(\d+) total/);
const coverage = output.match(/Statements\s*:\s*([\d.]+)%/);

const readmeFile = path.join(root, 'README.md');
let readme = fs.readFileSync(readmeFile, 'utf8');
if (tests) {
  readme = readme.replace(/tests-\d+%2F\d+%20passed/, `tests-${tests[1]}%2F${tests[2]}%20passed`);
}
if (coverage) {
  const pct = Math.round(Number(coverage[1]));
  const color = pct >= 90 ? 'brightgreen' : pct >= 70 ? 'yellow' : 'red';
  readme = readme.replace(/coverage-\d+%25-[a-z]+/, `coverage-${pct}%25-${color}`);
}
fs.writeFileSync(readmeFile, readme);
console.log(
  `badges: tests ${tests ? `${tests[1]}/${tests[2]}` : 'unchanged'}, coverage ${coverage ? `${coverage[1]}%` : 'unchanged'}`,
);
process.exit(run.status ?? 1);
