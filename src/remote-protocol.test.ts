import { describe, expect, it } from 'vitest';
import { validateDriverRequest, validateDriverResponse, type RemoteDriverRequest, type RemoteDriverResponse } from './remote-protocol.js';

const request: RemoteDriverRequest = {
  protocolVersion: 1, requestId: 'request-1', operation: 'open-workspace', dryRun: false,
  app: { id: 'driver', driverOptions: { nested: { literal: '{{remoteTaskRoot}}' } } },
  target: { id: 'dev', sshHost: 'dev-main' },
  task: { id: 'deadbeef', slug: 'demo', displayName: '任务', remoteTaskRoot: "/canonical/Task Spaces/任务 it's fine" },
  requiredBinding: { host: 'same', cwd: 'task-root', nativeNewTerminal: true }
};

function response(): RemoteDriverResponse {
  return {
    protocolVersion: 1, requestId: request.requestId, status: 'accepted-unverified',
    binding: { workspaceHandle: 'workspace:1', targetId: 'dev', sshHost: 'dev-main', taskId: 'deadbeef', remoteTaskRoot: request.task.remoteTaskRoot },
    matchedWorkspaceCount: 1,
    capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
    steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'focus', kind: 'launch', ran: true, status: 0 }],
    evidence: [], reason: null, warnings: []
  };
}

function validate(value: unknown, req = request) { return validateDriverResponse(JSON.stringify(value), req); }
function evidence(capability: 'firstOpen' | 'nativeNewTerminal' | 'reconnect', source: 'app-readback' | 'native-terminal-probe') {
  return { capability, source, sshHost: request.target.sshHost, remoteTaskRoot: request.task.remoteTaskRoot };
}

describe('exec-json-v1 response validation', () => {
  it('validates a complete outgoing request without transforming IDs or literal driver options', () => {
    expect(validateDriverRequest(request)).toEqual(request);
    const spaced = { ...request, app: { ...request.app, id: ' 自定义 App ' }, target: { ...request.target, id: ' dev target ' } };
    expect(validateDriverRequest(spaced)).toEqual(spaced);
  });

  it.each([
    null, {}, { ...request, protocolVersion: 2 }, { ...request, requestId: '' }, { ...request, operation: 'open-terminal' },
    { ...request, dryRun: 'false' }, { ...request, app: { ...request.app, id: '' } }, { ...request, app: { ...request.app, id: ' \t ' } },
    { ...request, app: { ...request.app, driverOptions: { invalid: undefined } } },
    { ...request, target: { ...request.target, id: '' } }, { ...request, target: { ...request.target, id: 'dev\nother' } },
    { ...request, target: { ...request.target, sshHost: '-oProxyCommand=bad' } },
    { ...request, task: { ...request.task, id: '' } }, { ...request, task: { ...request.task, displayName: '' } },
    { ...request, task: { ...request.task, remoteTaskRoot: '/root/../task' } },
    { ...request, requiredBinding: { ...request.requiredBinding, nativeNewTerminal: false } }
  ])('rejects an incomplete or unsafe outgoing request %#', (value) => {
    expect(() => validateDriverRequest(value)).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('keeps process acceptance distinct from native Terminal and reconnect verification', () => {
    const result = response();
    expect(validate(result)).toEqual(result);
    expect(validate({ ...result, extra: 'future', binding: { ...result.binding, extra: 1 } })).toEqual(result);
    expect(validate({ ...result, binding: { ...result.binding, workspaceHandle: null }, matchedWorkspaceCount: 0 })).toMatchObject({ status: 'accepted-unverified' });
  });

  it.each([
    { name: 'no steps', steps: [] },
    { name: 'read-only steps', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }] },
    { name: 'unperformed steps', steps: [{ id: 'inspect', kind: 'read', ran: false, status: null }, { id: 'open', kind: 'launch', ran: false, status: null }] },
    { name: 'inspection and a deferred launch', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'open', kind: 'launch', ran: false, status: null }] }
  ])('does not accept a real open with $name', ({ steps }) => {
    expect(() => validate({ ...response(), steps })).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('accepts an already-open exact workspace through readback without launching it again', () => {
    const existing = { ...response(), status: 'verified', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }], evidence: [evidence('firstOpen', 'app-readback')] };
    expect(validate(existing)).toMatchObject({ status: 'verified', matchedWorkspaceCount: 1, steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }] });
  });

  it('accepts read-only dry-run steps and explicitly unexecuted mutations', () => {
    const result = response();
    result.status = 'planned';
    result.steps[1] = { id: 'focus', kind: 'launch', ran: false, status: null };
    expect(validate(result, { ...request, dryRun: true })).toEqual(result);
    expect(() => validate(result)).toThrowError('Remote App driver returned only a plan for a real open.');
  });

  it.each(['needs-user-action', 'unsupported'] as const)('preserves actionable %s outcomes without requiring a GUI handle', (status) => {
    const result = { ...response(), status, reason: 'needs-user-registration', matchedWorkspaceCount: 0, binding: { ...response().binding, workspaceHandle: null }, steps: [{ id: 'inspect', kind: 'read' as const, ran: true, status: 0 }] };
    expect(validate(result)).toEqual(result);
    expect(validate(result, { ...request, dryRun: true })).toEqual(result);
    expect(() => validate({ ...result, reason: null })).toThrowError('An unsupported or needs-user-action response must explain its reason.');
  });

  it.each(['', '{}\n{}', 'text before {}', '{', 'undefined'])('rejects invalid stdout JSON %s', (stdout) => {
    expect(() => validateDriverResponse(stdout, request)).toThrowError('Remote App driver returned invalid JSON.');
  });

  it.each([
    null, {}, [], { ...response(), protocolVersion: 2 }, { ...response(), status: 'launched' },
    { ...response(), requestId: '' }, { ...response(), matchedWorkspaceCount: -1 }, { ...response(), matchedWorkspaceCount: 0.5 },
    { ...response(), binding: { ...response().binding, remoteTaskRoot: 'relative' } },
    { ...response(), capabilities: { nativeNewTerminal: 'yes', reconnect: 'unverified' } },
    { ...response(), evidence: [{ ...evidence('firstOpen', 'app-readback'), source: 'exit-zero' }] },
    { ...response(), steps: [{ id: 'x', kind: 'read', ran: true }] },
    { ...response(), warnings: Array(33).fill('warning') }
  ])('rejects an incompatible protocol document %#', (value) => {
    expect(() => validate(value)).toThrowError('Remote App driver response is incompatible.');
  });

  it.each([
    { ...response(), requestId: 'other-request' },
    { ...response(), binding: { ...response().binding, targetId: 'other-target' } },
    { ...response(), binding: { ...response().binding, sshHost: 'other-host' } },
    { ...response(), binding: { ...response().binding, taskId: 'other-task' } },
    { ...response(), binding: { ...response().binding, remoteTaskRoot: '/other/task' } },
    { ...response(), matchedWorkspaceCount: 2 }
  ])('fails closed on wrong request/binding or duplicate workspace %#', (value) => {
    expect(() => validate(value)).toThrowError('Remote App driver binding mismatch or ambiguous workspace.');
  });

  it.each([
    { id: 'step', kind: 'read', ran: false, status: 0 },
    { id: 'step', kind: 'read', ran: true, status: null },
    { id: 'step', kind: 'launch', ran: true, status: 2 }
  ])('rejects inconsistent or failed operation status %#', (step) => {
    expect(() => validate({ ...response(), steps: [step] })).toThrowError('Remote App driver reported an unsuccessful or inconsistent step.');
  });

  it.each([
    { ...response(), status: 'planned' },
    { ...response(), steps: [] },
    { ...response(), status: 'verified', steps: [] }
  ])('rejects execution or completion claims in dry-run %#', (value) => {
    expect(() => validate(value, { ...request, dryRun: true })).toThrowError('Remote App driver violated dry-run.');
  });

  it('requires exact-binding first-open readback and separate evidence for native terminal and reconnect', () => {
    const result = response();
    result.status = 'verified';
    result.evidence = [evidence('firstOpen', 'app-readback')];
    expect(validate(result).capabilities).toEqual({ nativeNewTerminal: 'unverified', reconnect: 'unverified' });
    result.capabilities = { nativeNewTerminal: 'verified', reconnect: 'verified' };
    result.evidence.push(evidence('nativeNewTerminal', 'native-terminal-probe'), evidence('reconnect', 'app-readback'));
    expect(validate(result)).toEqual(result);
    expect(() => validate({ ...result, binding: { ...result.binding, workspaceHandle: null } })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, matchedWorkspaceCount: 0 })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, evidence: [] })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, evidence: [evidence('firstOpen', 'native-terminal-probe')] })).toThrowError('Verified open requires an exact App workspace readback.');
  });

  it('rejects another host or directory as evidence for the requested workspace', () => {
    for (const item of [
      { ...evidence('firstOpen', 'app-readback'), sshHost: 'wrong-host' },
      { ...evidence('firstOpen', 'app-readback'), remoteTaskRoot: '/tmp' }
    ]) expect(() => validate({ ...response(), evidence: [item] })).toThrowError('Remote App driver evidence does not match the requested binding.');
  });

  it('does not infer native fixed task-root behavior from an initial cd or ordinary readback', () => {
    const result = response();
    result.capabilities.nativeNewTerminal = 'verified';
    for (const items of [[], [evidence('firstOpen', 'app-readback')], [evidence('nativeNewTerminal', 'app-readback')]]) {
      expect(() => validate({ ...result, evidence: items })).toThrowError('Verified native new Terminal requires an independent native-terminal probe.');
    }
    result.capabilities.nativeNewTerminal = 'unsupported';
    result.capabilities.reconnect = 'verified';
    expect(() => validate(result)).toThrowError('Verified reconnect requires an App readback.');
    expect(() => validate({ ...result, evidence: [evidence('reconnect', 'native-terminal-probe')] })).toThrowError('Verified reconnect requires an App readback.');
    result.evidence = [evidence('reconnect', 'app-readback')];
    expect(validate(result).capabilities).toEqual({ nativeNewTerminal: 'unsupported', reconnect: 'verified' });
  });
});
