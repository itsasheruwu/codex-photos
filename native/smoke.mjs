// Run with node native/smoke.mjs on macOS. Never requests access or reads a library.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const app = resolve(import.meta.dirname, '../plugins/photos/bin/Photos Reader.app');
const binary = join(app, 'Contents/MacOS/PhotosReader');
const scratch = mkdtempSync(join(tmpdir(), 'photos-smoke-'));
const run = (file, ...args) => execFileSync(file, args, { timeout: 15000, encoding: 'utf8' });

try {
  const result = join(scratch, 'status.json');
  writeFileSync(result, '', { mode: 0o600 });
  run('/usr/bin/open', '-g', '-n', '-W', '--stdout', result, app, '--args', 'status');
  const { status } = JSON.parse(readFileSync(result, 'utf8'));
  assert.ok(['notDetermined', 'restricted', 'denied', 'authorized', 'limited'].includes(status));

  // Synthetic 4 × 2 TIFF with orientation 6 (rotate 90°) and a private description.
  const source = join(scratch, 'test.tiff');
  const output = join(scratch, 'preview.jpg');
  writeFileSync(source, Buffer.from(
    'SUkqAAgAAAAMAAABBAABAAAABAAAAAEBBAABAAAAAgAAAAIBAwADAAAAngAAAAMBAwABAAAAAQAAAAYBAwABAAAAAgAAAA4BAgAVAAAAvAAAABEBBAABAAAApAAAABIBAwABAAAABgAAABUBAwABAAAAAwAAABYBBAABAAAAAgAAABcBBAABAAAAGAAAABwBAwABAAAAAQAAAAAAAAAIAAgACADIZGTIZGTIZGTIZGTIZGTIZGTIZGTIZGRQaG90b3MgdGVzdCBtZXRhZGF0YQA=',
    'base64'));
  const bytes = Buffer.from(JSON.parse(run(binary, 'thumbnail', source, '2')).jpeg, 'base64');
  assert.ok(!bytes.includes('Photos test metadata'));
  writeFileSync(output, bytes);
  const dimensions = run('/usr/bin/sips', '-g', 'format', '-g', 'pixelWidth', '-g', 'pixelHeight', output);
  assert.match(dimensions, /format: jpeg/);
  assert.match(dimensions, /pixelWidth: 1\b/);
  assert.match(dimensions, /pixelHeight: 2\b/);
  assert.ok(JSON.parse(run(binary, 'thumbnail', source, '0')).error);
  console.log('Photos Reader status:', status, '• Synthetic thumbnail passed.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
