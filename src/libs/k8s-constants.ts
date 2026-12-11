import { getConst, getImageData } from "./config";

export const MISSING_DOMAIN_KEY_ERROR = "$$$MISSING_DOMAIN_KEY$$$"
const DEFAULT_REMOTE_ENVS = ["staging", "production"];
const DEFAULT_LOCAL_ENVS = ["development", "test"];

let _remoteSupportedEnvs: string[];
function remoteSupportedEnvs() {
  if (_remoteSupportedEnvs) return _remoteSupportedEnvs;
  const extra = getConst("extra-remote-environments", { ignoreIfInvalid: true }) ?? [];
  _remoteSupportedEnvs = [...DEFAULT_REMOTE_ENVS, ...extra];
  return _remoteSupportedEnvs;
}

let _localSupportedEnvs: string[];
function localSupportedEnvs() {
  if (_localSupportedEnvs) return _localSupportedEnvs;
  const extra = getConst("extra-local-environments", { ignoreIfInvalid: true }) ?? [];
  _localSupportedEnvs = [...DEFAULT_LOCAL_ENVS, ...extra];
  return _localSupportedEnvs
}

export function allSupportedEnvs() {
  return [...remoteSupportedEnvs(), ...localSupportedEnvs()];
}

export function isLocalOrRemoteEnv(monorepoEnv: string): "local" | "remote" {
  if (remoteSupportedEnvs().includes(monorepoEnv)) return "remote";
  if (localSupportedEnvs().includes(monorepoEnv)) return "local";
  throw new Error(`Unsupported environment: ${monorepoEnv}`);
}

function validateEnv(monorepoEnv?: string, { allowLocal = false }: { allowLocal?: boolean } = {}) {
  if (!monorepoEnv) throw new Error("MONOREPO_ENV cannot be empty");
  if (allowLocal) {
    if (!allSupportedEnvs().includes(monorepoEnv)) {
      console.error(
        `MONOREPO_ENV must be one of: ${allSupportedEnvs().join(", ")}. Can be set using --env flag.`
      );
      process.exit(1);
    }
  } else {
    if (!remoteSupportedEnvs().includes(monorepoEnv)) {
      console.error(
        `MONOREPO_ENV must be one of: ${remoteSupportedEnvs().join(", ")}. Can be set using --env flag.`
      );
      process.exit(1);
    }
  }
}

export function envToNamespace(monorepoEnv?: string) {
  validateEnv(monorepoEnv);
  return `${getConst("project-name")}-${monorepoEnv}`;
}

export function secretName() {
  return `${getConst("project-name")}-secret`;
}

export function imageDebugName(image: string) {
  return `${image}-debug`;
}

export function imageConfigMap(image: string) {
  return `image-config-${image}`;
}

export function containerRegistryImageName(image: string, monorepoEnv: string) {
  validateEnv(monorepoEnv, { allowLocal: true });
  return `${getConst("project-name")}-${monorepoEnv}-${image}`;
}

export function containerRegistryPath() {
  return [getConst("registry-base-url"), getConst("registry-image-path-prefix", { ignoreIfInvalid: true })].filter(Boolean).join("/");
}

export function containerRegistryRepoPath(
  image: string,
  monorepoEnv: string,
  gitSha: string
) {
  const imageNameAndTag = [containerRegistryImageName(image, monorepoEnv), gitSha].join(":");
  const imageData = getImageData(image);
  if (imageData["cloudrun"]) {
    return [
      getConst("cloudrun-artifact-registry-repo-path"),
      imageNameAndTag,
    ].join("/");
  } else {
    return [
      getConst("registry-base-url"),
      getConst("registry-image-path-prefix", { ignoreIfInvalid: true }),
      imageNameAndTag,
    ].filter(Boolean).join("/");
  }
}

export function domainNameForEnv(image: string, monorepoEnv: string) {
  const imageData = getImageData(image); 
  const value = imageData["domains"]?.[monorepoEnv] ?? MISSING_DOMAIN_KEY_ERROR;
  return value;
}

const JOB_NAME_MAX_LENGTH = 63;
const JOB_SHA_LENGTH = 8;
const JOB_BASE_NAME_MAX_LENGTH = JOB_NAME_MAX_LENGTH - JOB_SHA_LENGTH - 1;

/**
 * The name of the k8s job that runs a workspace script for a commit. Like the db-migrate job, the name is the same
 * across reruns for the same commit, so a rerun tracks the job that already exists instead of starting another one.
 *
 * When `name` is omitted, it is derived from the workspace and the script. An explicit `name` must already be a
 * valid k8s name. Throws when no valid name can be made.
 */
export function workspaceJobName(
  gitSha: string,
  { workspace, script, name }: { workspace: string; script: string; name?: string }
) {
  let baseName: string;
  if (name) {
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name) || name.length > JOB_BASE_NAME_MAX_LENGTH) {
      throw new Error(
        `Invalid job name "${name}": use lowercase letters, digits and dashes, start and end with a letter or a digit, and stay within ${JOB_BASE_NAME_MAX_LENGTH} characters`
      );
    }
    baseName = name;
  } else {
    baseName = `${workspace}-${script}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, JOB_BASE_NAME_MAX_LENGTH)
      .replace(/-+$/, "");
    if (!baseName) {
      throw new Error(`Cannot derive a job name from workspace "${workspace}" and script "${script}". Pass --name.`);
    }
  }
  return `${baseName}-${gitSha.slice(0, JOB_SHA_LENGTH)}`;
}

/** The DB migration is a workspace job with a fixed name, which predates workspace jobs and is kept as is */
export function dbMigrateJobName(gitSha: string) {
  return workspaceJobName(gitSha, { workspace: "db", script: "migrate-deploy", name: "db-migrate-job" });
}
