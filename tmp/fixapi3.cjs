const fs = require('fs');
let lines = fs.readFileSync('frontend/src/api.ts','utf8').split(/\r?\n/);
// remove lines 1128-1132 (1-based) -> indices 1127..1131
const out = lines.filter((_,i) => !(i>=1127 && i<=1131));
fs.writeFileSync('frontend/src/api.ts', out.join('\n'));
console.log('done');
