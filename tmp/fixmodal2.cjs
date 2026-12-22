const fs = require('fs');
let s = fs.readFileSync('frontend/src/JudicialDocketModal.tsx','utf8');
s = s.replace("  }, [caseId, loadHermesJobs]);", "  }, [caseId]);");
s = s.replace("                  Cuaderno de Pruebas Judiciales & Materialidad SAT", "                  Cuaderno de Pruebas Judiciales");
// remove button block lines? regex remove from highlighted button comment to its closing
s = s.replace(/            \{\/\* Botón Destacado: Solicitar Peritaje Hermes SAT \/ Skip-Tracing \*\/\}[\s\S]*?<\/button>\n/, '');
// remove hermes action message block
s = s.replace(/        \{\/\* Mensaje de acción de Hermes \*\/\}[\s\S]*?\)\}\n/, '');
// remove hermes-flare section block
s = s.replace(/              \{\/\* Sección Hermes-flare: Alta Inteligencia Forense en MicroVM \nFirecracker \*\/\}[\s\S]*?<\/div>\n/, '');
// remove Materialidad SAT CFF 29-A badge
s = s.replace(/                      Materialidad SAT CFF 29-A\n/, '');
// remove footer hermes
s = s.replace(/            Arkangel LegalTech Engine · Hermes-flare · MicroVMs en Cloudflare \nSandboxes/, '            Arkangel LegalTech Engine');
fs.writeFileSync('frontend/src/JudicialDocketModal.tsx', s);
console.log('done');
