import { exampleImageName } from "../../libs/config";
import { CLICommandParser, printUsageAndExit, StrongParams } from "../common";
import { DEFAULT_WORKSPACE_JOB_TEMPLATE_NAME, generateDbMigrateJob, generateWorkspaceJob } from "../../libs/k8s-generate";
import { applyHandler } from "../../libs/k8s-helpers";
import { k8sJobWaiter, printJobStatuses } from "../../libs/k8s-job-waiter";
import { dbMigrateJobName, workspaceJobName } from "../../libs/k8s-constants";

const DEFAULT_TIMEOUT_IN_S = "240";
/** Same as the timeout(1) command, so that CI can tell a job that is still running from one that failed */
const RUN_TIMEOUT_EXIT_CODE = 124;

const oneLiner = "Creates a k8s job and waits for it to run";
const exampleImage = exampleImageName();
const keyExamples = `
    $ devops job db-migrate gen    ${exampleImage} <sha> --env staging
    $ devops job db-migrate create ${exampleImage} <sha> --env staging --timeout 120
    $ devops job run        create ${exampleImage} <sha> --env staging --workspace my-app --script deploy --timeout 1800
`.trim();

const usage = `
${oneLiner}

GENERAL USAGE
    devops job run gen    <image> <sha> --workspace <workspace> --script <script>
    devops job run create <image> <sha> --workspace <workspace> --script <script> --timeout <timeout>

    devops job db-migrate gen    <image> <sha>
    devops job db-migrate create <image> <sha> --timeout <timeout>

    'gen' prints the manifest of the job. 'create' applies it and waits until the job succeeds, fails, or <timeout>
    seconds pass (${DEFAULT_TIMEOUT_IN_S} by default).

    'run' runs the script <script> of <workspace> using <image>, which must contain the workspace. It renders the
    '${DEFAULT_WORKSPACE_JOB_TEMPLATE_NAME}' entry of .devops/manifests/_index.yaml with the variables job_name, workspace_name and
    script_name on top of the usual ones (see: devops template context debug).

    'db-migrate' runs the DB migration. It is the same as 'run' with --workspace db --script migrate-deploy
    --name db-migrate-job, except for its exit code when it does not finish in time (see below).
    If _index.yaml still has the deprecated 'db-migrate' entry, that entry is rendered instead, unless --template
    is given.

  Options
    --template   The entry of _index.yaml to render instead of '${DEFAULT_WORKSPACE_JOB_TEMPLATE_NAME}'.
    --name       For 'run'. The job is named <name>-<first 8 characters of sha>. Defaults to <workspace>-<script>.

  Reruns
    The job name is the same for the same commit, so running 'create' again does not start a second job: it waits
    for the existing one, or reports its result if it already finished and was not yet removed.

  Exit codes of 'create'
    0     The job succeeded.
    1     The job failed. Its logs are printed.
    1     'db-migrate' did not finish in time.
    ${RUN_TIMEOUT_EXIT_CODE}   'run' did not finish in time.
    A job that did not finish in time is not deleted, and keeps running in the cluster.

EXAMPLES
    ${keyExamples}
`;

type JobSpec = {
  jobName: string;
  generate: () => string;
  /** The exit code to use when the job does not finish in time */
  timeoutExitCode: number;
};

const jobTypes = {
  "db-migrate": (opts: StrongParams): JobSpec => {
    const env = opts.required("env");
    const image = opts.requiredImage();
    const sha = opts.required("sha");
    return {
      jobName: dbMigrateJobName(sha),
      generate: () => generateDbMigrateJob(env, image, sha, { template: opts.optional("template") }),
      timeoutExitCode: 1,
    };
  },
  run: (opts: StrongParams): JobSpec => {
    const env = opts.required("env");
    const image = opts.requiredImage();
    const sha = opts.required("sha");
    const workspace = opts.required("workspace");
    const script = opts.required("script");
    const template = opts.optional("template");
    let jobName: string;
    try {
      jobName = workspaceJobName(sha, { workspace, script, name: opts.optional("name") });
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    }
    return {
      jobName,
      generate: () => generateWorkspaceJob(env, image, sha, { jobName, workspace, script, template }),
      timeoutExitCode: RUN_TIMEOUT_EXIT_CODE,
    };
  },
};

function parseTimeout(timeout: string) {
  const timeoutInS = Number(timeout);
  if (!Number.isFinite(timeoutInS) || timeoutInS <= 0) {
    console.error(`Invalid --timeout: ${timeout}. It must be a positive number of seconds.`);
    process.exit(1);
  }
  return timeoutInS;
}

const handlers = {
  gen: (_opts: StrongParams, jobSpec: JobSpec) => {
    console.log(jobSpec.generate());
  },
  create: async (opts: StrongParams, { jobName, generate, timeoutExitCode }: JobSpec) => {
    const env = opts.required("env");
    const timeoutInS = parseTimeout(opts.optional("timeout") ?? DEFAULT_TIMEOUT_IN_S);
    const manifest = generate();

    applyHandler(`apply-${jobName}`, 'apply', manifest);
    const statuses = await k8sJobWaiter(env, timeoutInS, [jobName]);
    if (statuses && Object.keys(statuses).length > 0) {
      printJobStatuses(statuses, { timeoutExitCode });
    }
  },
};

function run(cmdObj: CLICommandParser) {
  if (cmdObj.help || cmdObj.args.length < 1) printUsageAndExit(usage);

  const parsedArgs = cmdObj.parseOptions({
    params: ["--timeout", "--workspace", "--script", "--name", "--template"]
  });

  const [jobType, command, image, sha] = parsedArgs.args;

  const jobSpecFn = jobTypes[jobType as keyof typeof jobTypes];
  if (!jobSpecFn) {
    console.error(`Unknown job: ${jobType}. Supported jobs: ${Object.keys(jobTypes).join(", ")}.`);
    process.exit(1)
  }

  const handler = handlers[command as keyof typeof handlers];
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    printUsageAndExit(usage);
  }

  const params = new StrongParams(usage, {
    env: cmdObj.env,
    image,
    sha,
    timeout: parsedArgs.options["--timeout"],
    workspace: parsedArgs.options["--workspace"],
    script: parsedArgs.options["--script"],
    name: parsedArgs.options["--name"],
    template: parsedArgs.options["--template"],
  });
  return handler(params, jobSpecFn(params));
}

export const job = { oneLiner, keyExamples, run };
