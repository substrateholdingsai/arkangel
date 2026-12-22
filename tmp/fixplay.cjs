const fs = require('fs');
// tools.json
let t = fs.readFileSync('arkangel-operacion-diaria/tools.json','utf8');
const lines = t.split(/\r?\n/);
const out = lines.filter(l => !l.toLowerCase().includes('hermes') && !l.toLowerCase().includes('request_hermes'));
fs.writeFileSync('arkangel-operacion-diaria/tools.json', out.join('\n'));
// SKILL.md
let s = fs.readFileSync('arkangel-operacion-diaria/SKILL.md','utf8');
const sl = s.split(/\r?\n/);
const sout = sl.filter(l => !l.toLowerCase().includes('hermes'));
fs.writeFileSync('arkangel-operacion-diaria/SKILL.md', sout.join('\n'));
console.log('done');
