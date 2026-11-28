import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureSet } from './generateFixtures.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const fixtures = createFixtureSet();
const manifest = fixtures.map(({ bytes, ...meta }) => {
  writeFileSync(join(dir, meta.fileName), bytes);
  return { ...meta, byteLength: bytes.length };
});
writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Generated ${fixtures.length} synthetic fixtures in ${dir}`);
