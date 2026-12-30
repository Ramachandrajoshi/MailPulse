'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

let errors = 0;

function fail(msg) {
  console.error(`[FAIL] ${msg}`);
  errors += 1;
}

function pass(msg) {
  console.log(`[OK] ${msg}`);
}

function collectJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function checkPng(relPath) {
  const full = path.join(EXT_DIR, relPath);
  if (!fs.existsSync(full)) {
    fail(`Missing PNG: extension/${relPath}`);
    return;
  }
  const buf = fs.readFileSync(full);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    fail(`Invalid PNG signature: extension/${relPath}`);
    return;
  }
  pass(`Valid PNG: extension/${relPath} (${buf.length} bytes)`);
}

function checkFile(relPath) {
  const full = path.join(EXT_DIR, relPath);
  if (!fs.existsSync(full)) {
    fail(`Missing file referenced by manifest: extension/${relPath}`);
    return false;
  }
  return true;
}

function checkManifest() {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    fail('Missing extension/manifest.json');
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`Invalid JSON in manifest.json: ${err.message}`);
    return;
  }
  if (manifest.manifest_version !== 3) {
    fail(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  } else {
    pass('manifest.json is valid MV3');
  }

  for (const iconPath of Object.values(manifest.icons || {})) {
    checkPng(iconPath);
  }
  if (manifest.action?.default_popup) {
    checkFile(manifest.action.default_popup);
  }
  for (const iconPath of Object.values(manifest.action?.default_icon || {})) {
    checkPng(iconPath);
  }
  if (manifest.background?.service_worker) {
    checkFile(manifest.background.service_worker);
  }
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) checkFile(js);
    for (const css of cs.css || []) checkFile(css);
  }
}

function checkSyntax() {
  const dirs = ['bridge', 'extension', 'scripts', 'tests'];
  const files = dirs.flatMap((d) => collectJsFiles(path.join(ROOT, d)));
  for (const file of files) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
      pass(`Syntax OK: ${path.relative(ROOT, file)}`);
    } catch (err) {
      fail(`Syntax error in ${path.relative(ROOT, file)}:\n${err.stderr?.toString() || err.message}`);
    }
  }
}

function main() {
  checkManifest();
  checkSyntax();
  if (errors > 0) {
    console.error(`\nVerification failed with ${errors} error(s).`);
    process.exit(1);
  }
  console.log('\nAll project checks passed.');
}

main();
