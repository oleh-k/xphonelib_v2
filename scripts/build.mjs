import { readFile, writeFile, mkdir } from 'node:fs/promises';

const source = await readFile(new URL('../src/xphone.js', import.meta.url), 'utf8');
const declaration = 'export default class XPhone';
if (!source.includes(declaration)) throw new Error('XPhone export declaration not found');
const bundle = `(() => {\n'use strict';\n${source.replace(declaration, 'class XPhone')}\nglobalThis.XPhone = XPhone;\n})();\n`;
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/xphone.js', import.meta.url), bundle);
console.log('Built dist/xphone.js');
