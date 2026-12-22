const fs = require('fs');
let lines = fs.readFileSync('README.md','utf8').split(/\r?\n/);
const out = lines.filter((l,i) => {
  const low = l.toLowerCase();
  return !(low.includes('hermes') || low.includes('materialidad') || low.includes('arkangel-hermes-snapshots') || low.includes('hermessandboxdo') || low.includes('firecracker'));
});
fs.writeFileSync('README.md', out.join('\n'));
console.log('done');
