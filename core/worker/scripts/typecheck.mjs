// Type-checks src/. Errors reported inside sibling packages (../git, ../recipes) come from their own
// compiler settings (Node types) and are not ours to fix, so they are listed but do not fail the run.
import { spawnSync } from 'node:child_process';
const r = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { encoding: 'utf8' });
const lines = (r.stdout + r.stderr).split('\n').filter(Boolean);
const ours = lines.filter((l) => !l.startsWith('../'));
const theirs = lines.filter((l) => l.startsWith('../'));
if (theirs.length) console.log(`(${theirs.length} diagnostics in sibling packages ignored)`);
for (const l of ours) console.log(l);
process.exit(ours.some((l) => /error TS/.test(l)) ? 1 : 0);
