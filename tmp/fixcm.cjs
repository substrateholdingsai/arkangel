const fs = require('fs');
let lines = fs.readFileSync('frontend/src/landing/ComplianceMatrix.tsx','utf8').split(/\r?\n/);
// remove lines 66..79 (1-based) -> indices 65..78
const out = lines.slice(0,65).concat(lines.slice(79));
fs.writeFileSync('frontend/src/landing/ComplianceMatrix.tsx', out.join('\n'));
console.log('done');
