import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The scale of an image is read from the cluster
vi.mock('./k8s-image-config', () => ({ getWorkspaceScale: () => ({}) }));

const sha = '0123456789abcdef0123456789abcdef01234567';

const jobTemplate = (nameVariable: string, args: string[]) => `
apiVersion: batch/v1
kind: Job
metadata:
  name: {{${nameVariable}}}
  namespace: {{namespace}}
spec:
  template:
    spec:
      initContainers:
        - name: materialize-env
          image: {{image_path}}
          args: ["${args[0]}"]
      containers:
        - name: job
          image: {{image_path}}
          args: [${args.map((arg) => `"${arg}"`).join(', ')}]
      restartPolicy: Never
  backoffLimit: 0
`;

const files: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fixture', workspaces: ['applications/*', 'libs/*', 'db'] }),
  'db/package.json': JSON.stringify({ name: 'db', scripts: { 'migrate-deploy': 'true' } }),
  'libs/my-lib/package.json': JSON.stringify({ name: 'my-lib', scripts: { index: 'true' } }),
  'applications/my-app/package.json': JSON.stringify({
    name: 'my-app',
    scripts: { start: 'true', deploy: 'true' },
    dependencies: { db: 'workspace:*', 'my-lib': 'workspace:*' },
  }),
  'applications/other-app/package.json': JSON.stringify({ name: 'other-app', scripts: { deploy: 'true' } }),
  '.devops/config/constants.yaml': yaml.stringify({
    'project-name': 'fixture',
    'registry-infra': 'gcp',
    'registry-base-url': 'registry.example.com',
    'extra-remote-environments': [],
    'extra-local-environments': [],
  }),
  '.devops/config/images.yaml': yaml.stringify({
    templates: { 'node-services': {} },
    images: {
      'main-image': { 'image-template': 'node-services', language: 'node', 'can-db-migrate': true, applications: ['my-app'] },
      'other-image': { 'image-template': 'node-services', language: 'node', applications: ['other-app'] },
    },
  }),
  '.devops/manifests/_index.yaml': yaml.stringify({
    'db-migrate': ['db-migrate-job.yaml.hb'],
    'workspace-job': ['workspace-job.yaml.hb'],
    'big-job': ['big-job.yaml.hb'],
  }),
  '.devops/manifests/db-migrate-job.yaml.hb': jobTemplate('db_migrate_job_name', ['db', 'migrate-deploy']),
  '.devops/manifests/workspace-job.yaml.hb': jobTemplate('job_name', ['{{workspace_name}}', '{{script_name}}']),
  '.devops/manifests/big-job.yaml.hb': jobTemplate('job_name', ['{{workspace_name}}', '{{script_name}}', 'big']),
};

class ProcessExit extends Error {
  constructor(public code?: number) {
    super(`process.exit(${code})`);
  }
}

let fixtureDir: string;
let subject: typeof import('./k8s-generate');

beforeAll(async () => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-k8s-generate-'));
  for (const [relPath, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(fixtureDir, relPath)), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, relPath), content);
  }
  // The config and discovery modules resolve the monorepo from the working directory when they are first imported
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(fixtureDir);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('MONOREPO_ROOT', fixtureDir);
  vi.resetModules();
  subject = await import('./k8s-generate');
  // Workspace discovery is lazy, so trigger it while the working directory is the fixture
  subject.generateDbMigrateJob('staging', 'main-image', sha);
  cwdSpy.mockRestore();
  warnSpy.mockRestore();
  vi.unstubAllEnvs();
});

afterAll(() => {
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ProcessExit(code as number | undefined);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('generateDbMigrateJob', () => {
  it('renders the db-migrate template', () => {
    const manifest = yaml.parse(subject.generateDbMigrateJob('staging', 'main-image', sha));
    expect(manifest.metadata).toEqual({ name: 'db-migrate-job-01234567', namespace: 'fixture-staging' });
    expect(manifest.spec.template.spec.containers[0]).toEqual({
      name: 'job',
      image: 'registry.example.com/fixture-staging-main-image:' + sha,
      args: ['db', 'migrate-deploy'],
    });
  });
});

describe('generateWorkspaceJob', () => {
  const params = { jobName: 'my-app-deploy-01234567', workspace: 'my-app', script: 'deploy' };

  it('renders the workspace-job template with the job name, the workspace and the script', () => {
    const manifest = yaml.parse(subject.generateWorkspaceJob('staging', 'main-image', sha, params));
    expect(manifest.kind).toEqual('Job');
    expect(manifest.metadata).toEqual({ name: 'my-app-deploy-01234567', namespace: 'fixture-staging' });
    const podSpec = manifest.spec.template.spec;
    expect(podSpec.initContainers[0].args).toEqual(['my-app']);
    expect(podSpec.containers[0]).toEqual({
      name: 'job',
      image: 'registry.example.com/fixture-staging-main-image:' + sha,
      args: ['my-app', 'deploy'],
    });
  });

  it('runs a script of a workspace the image depends on', () => {
    const manifest = yaml.parse(
      subject.generateWorkspaceJob('staging', 'main-image', sha, { jobName: 'index-01234567', workspace: 'my-lib', script: 'index' }),
    );
    expect(manifest.spec.template.spec.initContainers[0].args).toEqual(['my-lib']);
    expect(manifest.spec.template.spec.containers[0].args).toEqual(['my-lib', 'index']);
  });

  it('renders another template when one is given', () => {
    const manifest = yaml.parse(subject.generateWorkspaceJob('staging', 'main-image', sha, { ...params, template: 'big-job' }));
    expect(manifest.spec.template.spec.containers[0].args).toEqual(['my-app', 'deploy', 'big']);
  });

  it('exits when the template is not in the index', () => {
    expect(() => subject.generateWorkspaceJob('staging', 'main-image', sha, { ...params, template: 'missing' })).toThrow(ProcessExit);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No entries found for missing'));
  });

  it('exits when the workspace is not part of the image', () => {
    expect(() => subject.generateWorkspaceJob('staging', 'other-image', sha, params)).toThrow(ProcessExit);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('The workspace my-app is not part of the image other-image'));
  });

  it('exits when the workspace does not have the script', () => {
    expect(() => subject.generateWorkspaceJob('staging', 'main-image', sha, { ...params, script: 'missing' })).toThrow(ProcessExit);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('The workspace my-app has no script named missing'));
  });
});
