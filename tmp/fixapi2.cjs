const fs = require('fs');
let lines = fs.readFileSync('frontend/src/api.ts','utf8').split(/\r?\n/);
// remove from HermesJob interface to EOF? It's at end? Check if trailing blank lines.
const idx = lines.findIndex(l => l.includes('export interface HermesJob'));
// remove from idx to end, but keep any trailing? file ends there.
const out = lines.slice(0, idx);
fs.writeFileSync('frontend/src/api.ts', out.join('\n')+'\n');
console.log('done');
