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
    'workspace-job': ['workspace-job.yaml.hb'],
    'big-job': ['big-job.yaml.hb'],
  }),
  '.devops/manifests/workspace-job.yaml.hb': jobTemplate('job_name', ['{{workspace_name}}', '{{script_name}}']),
  '.devops/manifests/big-job.yaml.hb': jobTemplate('job_name', ['{{workspace_name}}', '{{script_name}}', 'big']),
};

// A repo that has not yet deleted the deprecated db-migrate entry. Its template differs from workspace-job so that
// the tests can tell which one was rendered.
const legacyFiles: Record<string, string> = {
  ...files,
  '.devops/manifests/_index.yaml': yaml.stringify({
    'db-migrate': ['db-migrate-job.yaml.hb'],
    'workspace-job': ['workspace-job.yaml.hb'],
    'big-job': ['big-job.yaml.hb'],
  }),
  '.devops/manifests/db-migrate-job.yaml.hb': jobTemplate('db_migrate_job_name', ['db', 'migrate-deploy', 'legacy']),
  // The deprecated entry is rendered as before, without checking that the script exists
  'db/package.json': JSON.stringify({ name: 'db' }),
};

class ProcessExit extends Error {
  constructor(public code?: number) {
    super(`process.exit(${code})`);
  }
}

type Subject = typeof import('./k8s-generate');
const fixtureDirs: string[] = [];

/** Imports a fresh copy of the module that sees a monorepo made of the given files */
async function loadSubject(repoFiles: Record<string, string>): Promise<Subject> {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-k8s-generate-'));
  fixtureDirs.push(fixtureDir);
  for (const [relPath, content] of Object.entries(repoFiles)) {
    fs.mkdirSync(path.dirname(path.join(fixtureDir, relPath)), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, relPath), content);
  }
  // The config and discovery modules resolve the monorepo from the working directory when they are first imported
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(fixtureDir);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('MONOREPO_ROOT', fixtureDir);
  vi.resetModules();
  const loaded = await import('./k8s-generate');
  // Workspace discovery is lazy, so trigger it while the working directory is the fixture
  loaded.generateDbMigrateJob('staging', 'main-image', sha);
  cwdSpy.mockRestore();
  warnSpy.mockRestore();
  vi.unstubAllEnvs();
  return loaded;
}

let subject: Subject;
let legacySubject: Subject;

beforeAll(async () => {
  subject = await loadSubject(files);
  legacySubject = await loadSubject(legacyFiles);
});

afterAll(() => {
  fixtureDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ProcessExit(code as number | undefined);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('generateDbMigrateJob', () => {
  const image = 'registry.example.com/fixture-staging-main-image:' + sha;

  it('renders the workspace-job template for db:migrate-deploy, with the name the job always had', () => {
    const manifest = yaml.parse(subject.generateDbMigrateJob('staging', 'main-image', sha));
    expect(manifest.metadata).toEqual({ name: 'db-migrate-job-01234567', namespace: 'fixture-staging' });
    const podSpec = manifest.spec.template.spec;
    expect(podSpec.initContainers[0].args).toEqual(['db']);
    expect(podSpec.containers[0]).toEqual({ name: 'job', image, args: ['db', 'migrate-deploy'] });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('renders the same manifest as a workspace job with the same name', () => {
    expect(subject.generateDbMigrateJob('staging', 'main-image', sha)).toEqual(
      subject.generateWorkspaceJob('staging', 'main-image', sha, {
        jobName: 'db-migrate-job-01234567',
        workspace: 'db',
        script: 'migrate-deploy',
      }),
    );
  });

  it('renders another template when one is given', () => {
    const manifest = yaml.parse(subject.generateDbMigrateJob('staging', 'main-image', sha, { template: 'big-job' }));
    expect(manifest.spec.template.spec.containers[0].args).toEqual(['db', 'migrate-deploy', 'big']);
  });

  it('exits when the image does not contain the db workspace', () => {
    expect(() => subject.generateDbMigrateJob('staging', 'other-image', sha)).toThrow(ProcessExit);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('The workspace db is not part of the image other-image'));
  });

  describe('when the repo still has the deprecated db-migrate entry', () => {
    it('renders that entry, with a deprecation notice', () => {
      const manifest = yaml.parse(legacySubject.generateDbMigrateJob('staging', 'main-image', sha));
      expect(manifest.metadata).toEqual({ name: 'db-migrate-job-01234567', namespace: 'fixture-staging' });
      expect(manifest.spec.template.spec.containers[0]).toEqual({ name: 'job', image, args: ['db', 'migrate-deploy', 'legacy'] });
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('DEPRECATED: rendering the db-migrate entry'));
    });

    it('renders the given template instead, without a notice', () => {
      const repoFiles = { ...legacyFiles, 'db/package.json': files['db/package.json'] };
      return loadSubject(repoFiles).then((loaded) => {
        vi.mocked(console.warn).mockClear();
        const manifest = yaml.parse(loaded.generateDbMigrateJob('staging', 'main-image', sha, { template: 'workspace-job' }));
        expect(manifest.spec.template.spec.containers[0].args).toEqual(['db', 'migrate-deploy']);
        expect(console.warn).not.toHaveBeenCalled();
      });
    });

    it('does not affect workspace jobs', () => {
      const manifest = yaml.parse(
        legacySubject.generateWorkspaceJob('staging', 'main-image', sha, { jobName: 'my-app-deploy-01234567', workspace: 'my-app', script: 'deploy' }),
      );
      expect(manifest.spec.template.spec.containers[0].args).toEqual(['my-app', 'deploy']);
      expect(console.warn).not.toHaveBeenCalled();
    });
  });

  it('exposes the job variables and the deprecated name variable in its context', () => {
    const context = new subject.ImageContextGenerator('staging', 'main-image', sha).getDbMigrate();
    expect(context).toMatchObject({
      job_name: 'db-migrate-job-01234567',
      db_migrate_job_name: 'db-migrate-job-01234567',
      workspace_name: 'db',
      script_name: 'migrate-deploy',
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
