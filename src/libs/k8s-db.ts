import chalk from "chalk";
import { CommandExecutor } from "../cli/common";
import { kubectlCommand, establishResilientPortForward } from "./k8s-helpers";

export function getDbList() {
  const cmd = kubectlCommand(`get sgcluster -A`);
  const res = new CommandExecutor(cmd, { quiet: true }).exec();
  if (!res) return null;
  return res;
}

export function getDbBackups() {
  const cmd = kubectlCommand(`get sgbkp -A`);
  const res = new CommandExecutor(cmd, { quiet: true }).exec();
  if (!res) return null;
  return res;
}

export function getDbAdminPassword() {
  const cmd = kubectlCommand(
    `get secrets/stackgres-restapi-admin -o jsonpath="{.data}"`,
    { namespace: "stackgres" }
  );
  const res = new CommandExecutor(cmd, { quiet: true }).exec();
  if (!res) return null;
  try {
    const resJson = JSON.parse(res);
    const password = atob(resJson["clearPassword"]);
    const user = atob(resJson["k8sUsername"]);
    return { user, password };
  } catch {
    return null;
  }
}

export function getDbPasswords(namespace: string) {
  const cmd = kubectlCommand(`get secrets/${namespace} -o jsonpath="{.data}"`, {
    namespace,
  });
  const res = new CommandExecutor(cmd, { quiet: true }).exec();
  if (!res) return null;
  try {
    const resJson = JSON.parse(res);
    const superUser = atob(resJson["superuser-username"]);
    const superPassword = atob(resJson["superuser-password"]);
    const authenticatorUser = atob(resJson["authenticator-username"]);
    const authenticatorPassword = atob(resJson["authenticator-password"]);
    const replicationUser = atob(resJson["replication-username"]);
    const replicationPassword = atob(resJson["replication-password"]);
    return {
      superUser,
      superPassword,
      authenticatorUser,
      authenticatorPassword,
      replicationUser,
      replicationPassword,
    };
  } catch {
    return null;
  }
}

export function connectToPatroni(namespace: string) {
  const cmd = kubectlCommand(
    `exec -it ${primaryPodOrExit(namespace)} -c patroni -- /bin/bash`,
    { namespace }
  );
  new CommandExecutor(cmd).spawn();
}

export function connectToPsql(namespace: string) {
  const cmd = kubectlCommand(
    `exec -it ${primaryPodOrExit(namespace)} -c postgres-util -- psql`,
    { namespace }
  );
  new CommandExecutor(cmd).spawn();
}

export function establishTunnel(namespace: string, port: string) {
  // Resolved on every (re)connect, so the tunnel follows the primary after a failover.
  establishResilientPortForward(() =>
    kubectlCommand(
      `port-forward ${findPrimaryPod(namespace)} ${port}:5432`,
      { namespace }
    )
  );
}

/**
 * The cluster's current primary, as `pod/<name>`. It is not always pod 0: after
 * a failover another pod holds the role, and pod 0 is a read-only replica.
 * Throws when there is none, rather than silently connecting to a replica.
 */
export function findPrimaryPod(namespace: string): string {
  // Older Patroni versions label the primary `master`.
  const selector = `app=StackGresCluster,stackgres.io/cluster-name=${namespace},role in (primary,master)`;
  const cmd = kubectlCommand(`get pods -l "${selector}" -o name`, { namespace });
  const { statusCode, stdout, stderr } = new CommandExecutor(cmd, {
    quiet: true,
  }).exec({ asObject: true });
  const pods = (stdout ?? "").trim().split("\n").filter(Boolean);
  if (statusCode === 0 && pods.length === 1) return pods[0]!;

  const reason =
    statusCode !== 0
      ? stderr
      : pods.length === 0
        ? "no pod has the primary role; a failover may be in progress"
        : `more than one pod has the primary role: ${pods.join(", ")}`;
  throw new Error(`Could not find the primary of ${namespace}: ${reason}`);
}

function primaryPodOrExit(namespace: string): string {
  try {
    return findPrimaryPod(namespace);
  } catch (error) {
    console.error(chalk.red(error instanceof Error ? error.message : error));
    process.exit(1);
  }
}
