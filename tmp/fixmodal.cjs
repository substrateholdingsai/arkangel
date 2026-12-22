const fs = require('fs');
let lines = fs.readFileSync('frontend/src/JudicialDocketModal.tsx','utf8').split(/\r?\n/);
// Remove import HermesJob
lines = lines.map(l => l.replace(", HermesJob", ""));
// Remove state/handler block lines 32-46 (1-based) -> indices 31..45
let out = lines.filter((_,i) => !(i>=31 && i<=45));
// Remove loadHermesJobs(); call (now somewhere)
out = out.filter(l => l.trim() !== 'loadHermesJobs();');
// Remove handleTriggerHermes function + latestHermesJob. Find by markers.
let s = out.join('\n');
// remove from "  const handleTriggerHermes" to "  const latestHermesJob = hermesJobs[0];"
s = s.replace(/  const handleTriggerHermes = async \([\s\S]*?const latestHermesJob = hermesJobs\[0\];\n/, '');
fs.writeFileSync('frontend/src/JudicialDocketModal.tsx', s);
console.log('done');
