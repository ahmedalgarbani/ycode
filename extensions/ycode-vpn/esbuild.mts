import * as path from 'node:path';
import { run } from '../esbuild-extension-common.mts';

const srcDir = path.join(import.meta.dirname, 'src');

run({
	platform: 'node',
	entryPoints: { extension: path.join(srcDir, 'extension.ts') },
	srcDir,
	outdir: path.join(import.meta.dirname, 'dist'),
}, process.argv);
