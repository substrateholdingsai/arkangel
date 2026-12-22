const fs = require('fs');
let s = fs.readFileSync('wrangler.jsonc', 'utf8');
// remove sandbox r2 hermes bucket
s = s.replace('        { "binding": "HERMES_MEMORY_BUCKET", "bucket_name": "placeholder-sandbox-hermes-bucket" }\n', '');
// remove top-level r2 hermes bucket block
s = s.replace('    {\n      "binding": "HERMES_MEMORY_BUCKET",\n      "bucket_name": "arkangel-hermes-snapshots",\n    },\n', '');
// remove sandbox durable binding hermes
s = s.replace('          { "name": "HERMES_SANDBOX", "class_name": "HermesSandboxDO" },\n', '');
// remove top-level durable binding hermes
s = s.replace('      { "name": "HERMES_SANDBOX", "class_name": "HermesSandboxDO" },\n', '');
// add v8 migration after v7 line
s = s.replace('    { "tag": "v7", "new_sqlite_classes": ["TrunkGovernorDO"] },\n', '    { "tag": "v7", "new_sqlite_classes": ["TrunkGovernorDO"] },\n    { "tag": "v8", "deleted_classes": ["HermesSandboxDO"] },\n');
fs.writeFileSync('wrangler.jsonc', s);
console.log('done');
