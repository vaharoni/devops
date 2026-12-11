import { describe, expect, it } from 'vitest';
import { dbMigrateJobName, workspaceJobName } from './k8s-constants';

const sha = '0123456789abcdef0123456789abcdef01234567';

describe('dbMigrateJobName', () => {
  it('uses the first 8 characters of the sha', () => {
    expect(dbMigrateJobName(sha)).toEqual('db-migrate-job-01234567');
  });
});

describe('workspaceJobName', () => {
  it('derives the name from the workspace, the script and the sha', () => {
    expect(workspaceJobName(sha, { workspace: 'olympus-worker', script: 'deploy' })).toEqual(
      'olympus-worker-deploy-01234567',
    );
  });

  it('is the same for the same commit and differs between commits, workspaces and scripts', () => {
    const params = { workspace: 'my-app', script: 'deploy' };
    expect(workspaceJobName(sha, params)).toEqual(workspaceJobName(sha, params));
    expect(workspaceJobName(sha, params)).not.toEqual(workspaceJobName('f' + sha, params));
    expect(workspaceJobName(sha, params)).not.toEqual(workspaceJobName(sha, { ...params, workspace: 'other-app' }));
    expect(workspaceJobName(sha, params)).not.toEqual(workspaceJobName(sha, { ...params, script: 'seed' }));
  });

  it('turns characters that k8s names do not allow into dashes', () => {
    expect(workspaceJobName(sha, { workspace: '@local/My_Lib', script: 'build:index' })).toEqual(
      'local-my-lib-build-index-01234567',
    );
  });

  it('keeps derived names within 63 characters without a dangling dash', () => {
    const name = workspaceJobName(sha, { workspace: 'a'.repeat(53), script: 'deploy' });
    expect(name).toEqual(`${'a'.repeat(53)}-01234567`);
    expect(name.length).toBeLessThanOrEqual(63);
  });

  it('uses an explicit name as is', () => {
    expect(workspaceJobName(sha, { workspace: 'my-app', script: 'deploy', name: 'build-index' })).toEqual(
      'build-index-01234567',
    );
  });

  it('rejects an explicit name that is not a valid k8s name', () => {
    const params = { workspace: 'my-app', script: 'deploy' };
    expect(() => workspaceJobName(sha, { ...params, name: 'Build_Index' })).toThrow('Invalid job name');
    expect(() => workspaceJobName(sha, { ...params, name: '-build' })).toThrow('Invalid job name');
    expect(() => workspaceJobName(sha, { ...params, name: 'a'.repeat(55) })).toThrow('Invalid job name');
  });

  it('fails when no name can be derived', () => {
    expect(() => workspaceJobName(sha, { workspace: '@', script: ':' })).toThrow('Cannot derive a job name');
  });
});
