// Exercises the real chooseSaveRoute from src/pdfviewer/fileSave.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '../../src/pdfviewer/fileSave.ts'), 'utf8');
const js = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { chooseSaveRoute } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);

const cases = [
  // [label, opts, expected]
  ['local file, Save, already pointed at it', { mode: 'save',   hasHandle: true,  isLocalFile: true,  canPick: true }, 'reuse'],
  ['local file, Save, first time',            { mode: 'save',   hasHandle: false, isLocalFile: true,  canPick: true }, 'pick'],
  ['local file, Save as, handle known',       { mode: 'saveAs', hasHandle: true,  isLocalFile: true,  canPick: true }, 'pick'],
  ['local file, Save as, first time',         { mode: 'saveAs', hasHandle: false, isLocalFile: true,  canPick: true }, 'pick'],
  ['remote PDF, Save',                        { mode: 'save',   hasHandle: false, isLocalFile: false, canPick: true }, 'download'],
  ['remote PDF, Save as -> same as Save',     { mode: 'saveAs', hasHandle: false, isLocalFile: false, canPick: true }, 'download'],
  ['no file picker support, Save',            { mode: 'save',   hasHandle: false, isLocalFile: true,  canPick: false }, 'download'],
  ['no file picker support, Save as',         { mode: 'saveAs', hasHandle: false, isLocalFile: true,  canPick: false }, 'download'],
  // A handle can only exist where the user already picked a file, so Save
  // must honour it even if the URL itself is remote.
  ['handle held, Save, remote URL',           { mode: 'save',   hasHandle: true,  isLocalFile: false, canPick: true }, 'reuse'],
];

let failed = 0;
for (const [label, opts, expected] of cases) {
  const got = chooseSaveRoute(opts);
  const ok = got === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(40)} -> ${got}${ok ? '' : ` (expected ${expected})`}`);
}
console.log(failed ? `\n${failed} failing` : '\nAll save routes behave as specified.');
process.exit(failed ? 1 : 0);
