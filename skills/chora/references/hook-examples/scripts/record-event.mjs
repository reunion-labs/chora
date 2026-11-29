import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));
if (context.schemaVersion !== 1) throw new Error('Unsupported Hook context version');
// A local consumer can deduplicate eventId + repo identity and use the actual archiveRoot.
process.stdout.write(JSON.stringify(context) + '\n');
