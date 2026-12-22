const fs = require('fs');
let s = fs.readFileSync('frontend/src/landing/TechnicalWhitepaperModal.tsx','utf8');
s = s.replace(/                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">\r?\n                  <span className="font-bold text-emerald-400">\r?\n                    CFF Arts\. 29-A, 69-B y LISR Art\. 27 Fracc\. XV:\r?\n                  <\/span>\r?\n                  <div className="text-xs text-slate-300 mt-1">\r?\n                    GeneraciÃ³n de la carpeta de materialidad y fecha cierta para desvirtuar\r?\n                    presunciÃ³n de operaciones inexistentes y deducir crÃ©ditos incobrables por\r?\n                    imposibilidad prÃ¡ctica de cobro\.\r?\n                  <\/div>\r?\n                <\/div>\r?\n/, '');
fs.writeFileSync('frontend/src/landing/TechnicalWhitepaperModal.tsx', s);
console.log('done');
