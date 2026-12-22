const fs = require('fs');
let s = fs.readFileSync('frontend/src/api.ts','utf8');
const start = s.indexOf('  // Agente Autónomo Hermes en Cloudflare Sandboxes (Hermes-flare)');
const end = s.indexOf('};', start) + 2;
// remove from comment to the closing of that object block? Need careful: the block is inside api object.
// Instead remove lines 933-967
const lines = s.split(/\r?\n/);
const out = lines.filter((_,i) => !(i>=932 && i<=966)); // 0-based: lines 933..967
fs.writeFileSync('frontend/src/api.ts', out.join('\n'));
console.log('done');
