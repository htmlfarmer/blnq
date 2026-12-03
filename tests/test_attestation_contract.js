// tests/test_attestation_contract.js — cross-site contract parity.
//
// Protects the HIVV <-> BLNQ boundary from accidental drift. The two sites keep
// independent copies so one deployment cannot take the other down, but these
// tests make the copies behave identically.

const path = require('path');
const assert = require('assert');
const fs = require('fs');

const BLNQ = path.join(__dirname, '..', 'api');
const HIVV = process.env.HIVV_ROOT || '/var/www/vhosts/hivv.org/api';

// The hivv sibling checkout lives on the server that runs BOTH sites. On any
// other machine (a laptop, CI, another host) there is nothing to compare
// against — say so and pass, instead of dying at require() with
// MODULE_NOT_FOUND. Set HIVV_ROOT to point at a checkout anywhere.
if (!fs.existsSync(path.join(HIVV, 'lib', 'attestation-contract.json'))) {
  console.log(`  SKIP  no hivv checkout at ${HIVV} — set HIVV_ROOT to run this parity test`);
  process.exit(0);
}

const blnqContract = require(path.join(BLNQ, 'lib', 'attestation-contract.json'));
const hivvContract = require(path.join(HIVV, 'lib', 'attestation-contract.json'));
const blnqAttest = require(path.join(BLNQ, 'lib', 'attest'));
const hivvAttest = require(path.join(HIVV, 'lib', 'attest'));
const blnqAnalysis = require(path.join(BLNQ, 'lib', 'attestation-analysis'));
const hivvAnalysis = require(path.join(HIVV, 'lib', 'code-analysis'));

let pass = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('\n== contract files agree ==');
check('contract JSON is identical', () => {
  assert.deepStrictEqual(blnqContract, hivvContract);
});

console.log('\n== principal namespace and derivation agree ==');
for (const name of ['BLNQ', 'HIVV']) {
  const mod = name === 'BLNQ' ? blnqAttest : hivvAttest;
  check(`${name} derives hivv_ principal`, () => {
    const raw = Buffer.alloc(32, 7);
    const id = mod.principalIdFromRaw(raw);
    assert.match(id, /^hivv_[0-9a-f]{32}$/);
  });
}

console.log('\n== source analysis agrees ==');
const SOURCES = [
  'print("hello")\n',
  'import os\nos.system("echo hi")\n',
  'import requests\nrequests.get("https://example.com/data")\n',
  'open("out.txt", "w").write("x")\n',
  'import subprocess\nsubprocess.run(["ls", "-l"], shell=False)\n',
  'eval(input())\n',
];
for (const [i, source] of SOURCES.entries()) {
  check(`source ${i} classification identical`, () => {
    assert.deepStrictEqual(
      blnqAnalysis.analyzeCode(source, 'python'),
      hivvAnalysis.analyzeCode(source, 'python')
    );
  });
}

console.log(`\n${pass} checks passed`);
