const fs = require('fs');
let lines = fs.readFileSync('docs/map.md','utf8').split(/\r?\n/);
const out = lines.filter((l) => {
  const low = l.toLowerCase();
  return !(low.includes('hermes') || low.includes('materialidad') || low.includes('firecracker') || low.includes('hermes_forensic_jobs'));
});
fs.writeFileSync('docs/map.md', out.join('\n'));
console.log('done');
