// Protocol demonstration only. It never queries, launches or modifies any App.
import { readFileSync } from 'node:fs';

const request = JSON.parse(readFileSync(0, 'utf8'));
if (request.protocolVersion !== 1 || request.operation !== 'open-workspace') {
  throw new Error('Expected a Chora exec-json-v1 open-workspace request.');
}
const response = {
  protocolVersion: 1,
  requestId: request.requestId,
  status: request.dryRun ? 'planned' : 'needs-user-action',
  binding: {
    workspaceHandle: null,
    targetId: request.target.id,
    sshHost: request.target.sshHost,
    taskId: request.task.id,
    remoteTaskRoot: request.task.remoteTaskRoot
  },
  matchedWorkspaceCount: 0,
  capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
  steps: [
    { id: 'read-request', kind: 'read', ran: true, status: 0 },
    { id: 'open-workspace', kind: 'launch', ran: false, status: null }
  ],
  evidence: [],
  reason: request.dryRun ? null : 'demo-only-install-a-trusted-app-driver',
  warnings: ['Protocol demo only: no App lookup, registration, focus, launch or terminal probe was performed.']
};
process.stdout.write(JSON.stringify(response) + '\n');
