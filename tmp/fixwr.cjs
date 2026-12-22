const fs = require('fs');
let s = fs.readFileSync('wrangler.jsonc', 'utf8');
// remove sandbox r2 hermes bucket line
s = s.replace(/^\s*\{ "binding": "HERMES_MEMORY_BUCKET", "bucket_name": "placeholder-sandbox-hermes-bucket" \}\r?\n/m, '');
// remove top-level r2 hermes block (multi-line)
s = s.replace(/\s*\{\r?\n\s*"binding": "HERMES_MEMORY_BUCKET",\r?\n\s*"bucket_name": "arkangel-hermes-snapshots",\r?\n\s*\},\r?\n/, '\n');
// remove durable binding hermes lines (both indentations)
s = s.replace(/^\s*\{ "name": "HERMES_SANDBOX", "class_name": "HermesSandboxDO" \},?\r?\n/mg, '');
// add v8 migration
s = s.replace('    { "tag": "v7", "new_sqlite_classes": ["TrunkGovernorDO"] },\n', '    { "tag": "v7", "new_sqlite_classes": ["TrunkGovernorDO"] },\n    { "tag": "v8", "deleted_classes": ["HermesSandboxDO"] },\n');
fs.writeFileSync('wrangler.jsonc', s);
console.log('done');
