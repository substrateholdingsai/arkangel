const fs = require('fs');
let s = fs.readFileSync('tests/atebPscAndDocket.test.ts','utf8');
s = s.replace("    expect(html).toContain('Artículo 29-A CFF');", "    expect(html).not.toContain('MATERIALIDAD');\n    expect(html).not.toContain('Artículo 29-A CFF');\n    expect(html).not.toContain('69-B');\n    expect(html).not.toContain('PERITAJE');");
fs.writeFileSync('tests/atebPscAndDocket.test.ts', s);
console.log('done');
