const fs = require('fs');
let lines = fs.readFileSync('frontend/src/api.ts','utf8').split(/\r?\n/);
const idx = lines.findIndex(l => l.includes('export interface DebtorPortalFinancials'));
if (idx > 0 && lines[idx-1].trim() !== '};') {
  lines.splice(idx, 0, '};', '');
}
fs.writeFileSync('frontend/src/api.ts', lines.join('\n'));
console.log('done');
