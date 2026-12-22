const fs = require('fs');
let s = fs.readFileSync('src/services/judicialDocket.ts','utf8');
s = s.replace('CUADERNO DE PRUEBAS ELECTRÓNICAS Y MATERIALIDAD FISCAL', 'CUADERNO DE PRUEBAS ELECTRÓNICAS');
s = s.replace('Cuaderno Judicial y Materialidad Fiscal ·', 'Cuaderno Judicial ·');
fs.writeFileSync('src/services/judicialDocket.ts', s);
console.log('done');
