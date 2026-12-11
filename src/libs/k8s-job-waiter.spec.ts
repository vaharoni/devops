import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What `kubectl get job -o jsonpath='{.status.failed},{.status.succeeded}'` prints, per job
const jobStatusOutput: Record<string, string> = {};
const executedCommands: string[] = [];

vi.mock('./k8s-constants', () => ({
  envToNamespace: (monorepoEnv: string) => `project-${monorepoEnv}`,
}));

vi.mock('../cli/common', () => ({
  CommandExecutor: class {
    constructor(public commandStr: string) {}
    exec() {
      executedCommands.push(this.commandStr);
      const getJob = this.commandStr.match(/get job (\S+)/);
      if (getJob) return jobStatusOutput[getJob[1]];
      if (this.commandStr.includes('get pod')) return 'pod/some-pod';
      if (this.commandStr.includes('logs')) return 'some logs';
      throw new Error(`Unexpected command: ${this.commandStr}`);
    }
  },
}));

import { k8sJobWaiter, printJobStatuses, type JobStatuses } from './k8s-job-waiter';

class ProcessExit extends Error {
  constructor(public code?: number) {
    super(`process.exit(${code})`);
  }
}

function exitCodeOf(fn: () => void) {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProcessExit) return e.code;
    throw e;
  }
  return undefined;
}

beforeEach(() => {
  executedCommands.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ProcessExit(code as number | undefined);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('k8sJobWaiter', () => {
  it('reports success when the job has a succeeded pod', async () => {
    jobStatusOutput['good-job'] = ',1';
    const statuses = await k8sJobWaiter('staging', 10, ['good-job']);
    expect(statuses['good-job'].status).toEqual('success');
    expect(executedCommands[0]).toContain('kubectl -n project-staging get job good-job');
  });

  it('reports failure with the logs of the pod when the job has a failed pod', async () => {
    jobStatusOutput['bad-job'] = '1,';
    const statuses = await k8sJobWaiter('staging', 10, ['bad-job']);
    expect(statuses['bad-job']).toMatchObject({ status: 'failure', error: 'some logs' });
    expect(executedCommands).toContain('kubectl -n project-staging get pod -l job-name=bad-job -o name');
  });

  it('reports timeout when the job neither succeeds nor fails in time', async () => {
    jobStatusOutput['slow-job'] = ',';
    const statuses = await k8sJobWaiter('staging', 0.01, ['slow-job']);
    expect(statuses['slow-job'].status).toEqual('timeout');
  });
});

describe('printJobStatuses', () => {
  const success: JobStatuses[string] = { status: 'success', elapsed: 1000 };
  const failure: JobStatuses[string] = { status: 'failure', elapsed: 1000, error: 'boom' };
  const timeout: JobStatuses[string] = { status: 'timeout', elapsed: 1000 };

  it('does not exit when all jobs succeeded', () => {
    expect(exitCodeOf(() => printJobStatuses({ job: success }))).toBeUndefined();
  });

  it('exits with 1 on failure and prints the error', () => {
    expect(exitCodeOf(() => printJobStatuses({ job: failure }))).toEqual(1);
    expect(console.error).toHaveBeenCalledWith('boom');
  });

  it('exits with 1 on timeout by default', () => {
    expect(exitCodeOf(() => printJobStatuses({ job: timeout }))).toEqual(1);
  });

  it('exits with the given code on timeout', () => {
    expect(exitCodeOf(() => printJobStatuses({ job: timeout }, { timeoutExitCode: 124 }))).toEqual(124);
  });

  it('exits with 1 on failure even when a timeout exit code is given', () => {
    expect(exitCodeOf(() => printJobStatuses({ job: failure }, { timeoutExitCode: 124 }))).toEqual(1);
    expect(exitCodeOf(() => printJobStatuses({ a: failure, b: timeout }, { timeoutExitCode: 124 }))).toEqual(1);
  });
});
