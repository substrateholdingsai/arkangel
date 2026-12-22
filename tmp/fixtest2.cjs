const fs = require('fs');
let s = fs.readFileSync('tests/atebPscAndDocket.test.ts','utf8');
s = s.replace("expect(html).toContain('CUADERNO DE PRUEBAS ELECTRÓNICAS Y MATERIALIDAD \nFISCAL');", "expect(html).toContain('CUADERNO DE PRUEBAS ELECTRÓNICAS');\n    expect(html).not.toContain('MATERIALIDAD');");
fs.writeFileSync('tests/atebPscAndDocket.test.ts', s);
console.log('done');
