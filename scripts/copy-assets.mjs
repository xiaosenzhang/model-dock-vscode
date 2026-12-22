// Copy non-TS runtime assets the vendored lanes need into out/.
// tsc only emits .js/.ts outputs; the QwenWork COSY signer loads wasm.bin and
// its glue .mjs at runtime from out/vendor/qwenwork/research.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pairs = [
  ['src/vendor/qwenwork/research', 'out/vendor/qwenwork/research'],
  ['src/vendor/traecn/LICENSE.dsh-model-dock', 'out/vendor/traecn/LICENSE.dsh-model-dock'],
  ['src/vendor/traecn/vendor/LICENSE.ofm-trae', 'out/vendor/traecn/vendor/LICENSE.ofm-trae'],
  ['src/vendor/traecn/vendor/NOTICE.ofm-trae', 'out/vendor/traecn/vendor/NOTICE.ofm-trae'],
];

for (const [from, to] of pairs) {
  const src = path.join(root, from);
  if (!existsSync(src)) continue;
  const dst = path.join(root, to);
  mkdirSync(path.dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
  console.log(`[copy-assets] ${from} -> ${to}`);
}
