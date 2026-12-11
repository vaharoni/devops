# Upgrading

`bunx devops init` copies templates (Dockerfiles, entry scripts, manifests, github actions) into your repo. Those copies
are yours, so a new devops version does not change them. This page lists the changes to apply when upgrading.

## Scoped env injection and build secrets

Starting with this version:
- devops loads `.env` files itself. `@dotenvx/dotenvx` is no longer used, so you can remove it from your root
  `package.json`.
- `devops prep-build` no longer creates `config/` inside the build folder. The build env goes to
  `<build-folder>.build-env`, which docker must receive as a build secret.
- `devops run <workspace>:<script>` and `devops exec --in <workspace>` inject only the variables declared in the
  `env.yaml` files of the workspace and its dependencies, plus `MONOREPO_*`. Declare any variable your code reads.
- `devops cloudrun deploy` forwards the variables declared in the image's `env.yaml` files automatically.

Apply the following to your copies. Compare with the files under `src/target-templates/lang-variants-common` in this
package for the full versions.

1. **`.devops/docker-images/common/docker-common.sh`**: replace with the new version. `setup_config` now writes values
   single-quoted, which keeps them literal, and the new `materialize_env` function filters the secret for a workspace.
2. **`.devops/docker-images/common/materialize-env.sh`**: add this file. It is the init container's entrypoint, and it
   must be executable (`chmod +x`).
3. **Dockerfiles** (`node-services`, `cloudrun`, `python-services`): add `# syntax=docker/dockerfile:1` at the top.
   Then add the secret mount to every `RUN` step that needs env variables, typically `generate` and `build`:
   ```dockerfile
   RUN --mount=type=secret,id=env,target=/app/config/.env.global,required=true ./devops run-many build
   ```
   Keep `RUN rm -rf config/` at the end.
4. **`.github/actions/common/build-image@v1/action.yaml`**: after `mv $folder /home/runner/build`, add
   `mv $folder.build-env /home/runner/build.env`. Then pass it to `docker/build-push-action`:
   ```yaml
   secret-files: |
     env=/home/runner/build.env
   ```
   Finally, add an `if: always()` step that runs `rm -f /home/runner/build.env`.
5. **Manifests** (`deployment-web`, `deployment-process`, `cron-jobs`, `db-migrate-job`, `prefect`, and any custom
   ones), for each pod spec:
   - Add `automountServiceAccountToken: false`, unless your application talks to the Kubernetes API.
   - Add an `emptyDir` volume named `materialized-env` with `medium: Memory`.
   - Add the `materialize-env` init container. It runs `./materialize-env.sh <workspace>` and mounts both the secret (at
     `/etc/kubernetes/secrets`) and `materialized-env` (at `/app/config`). In `db-migrate-job`, the workspace is `db`.
   - In the application container, replace the secret mount with `materialized-env` mounted read-only at `/app/config`.

   Leave `deployment-debug` as is, so `devops console` keeps getting every variable.

Steps 1-4 must go together, because a build without the secret mount runs without env variables. Step 5 can follow
later: pods that still mount the secret keep receiving every variable through `setup_config`. Images built before
this version have no `.devops/env-keys.json`, so if one is deployed with the new manifests (e.g. on rollback), the init
container falls back to injecting every variable.


## Workspace jobs (`devops job run`) and the DB migration job

`devops job run create <image> <sha> --workspace <workspace> --script <script> --timeout <seconds>` runs a script of
a workspace as a Kubernetes Job and waits for it. The DB migration is now one of these jobs:
`devops job db-migrate <gen|create> <image> <sha>` is `devops job run` with `--workspace db --script migrate-deploy`
and the job name it always had, `db-migrate-job-<first 8 characters of sha>`. Both render the `workspace-job` entry of
`.devops/manifests/_index.yaml`, so a repo needs one job template instead of two.

Nothing changes until you edit your copies. While `_index.yaml` still has the `db-migrate` entry,
`devops job db-migrate` renders it exactly as before and prints a deprecation notice to stderr. `devops job run` needs
the `workspace-job` entry. Apply the following:

1. **`.devops/manifests/workspace-job.yaml.hb`**: add this file. It is `db-migrate-job.yaml.hb` with the job name
   taken from `job_name` instead of `db_migrate_job_name`, and with `workspace_name` and `script_name` instead of the
   hard-coded `db` and `migrate-deploy`. If you changed your `db-migrate-job.yaml.hb` (e.g. its resources), carry
   those changes over.
2. **`.devops/manifests/_index.yaml`**: add the entry
   ```yaml
   workspace-job:
     - workspace-job.yaml.hb
   ```
3. Compare `devops job db-migrate gen <image> <sha> --env staging --template workspace-job` with the same command
   without `--template`. Apart from the container name, the two should be the same.
4. **`.devops/manifests/_index.yaml`** and **`.devops/manifests/db-migrate-job.yaml.hb`**: delete the `db-migrate`
   entry and the file. From then on the DB migration renders `workspace-job`. Deleting the entry is what switches the
   DB migration over, so adding `workspace-job` in step 2 alone does not affect it.
5. **`.github/actions/common/run-job@v1/action.yaml`**: add this file if you want to run other jobs from github
   actions. The `db-migrate@v1` action stays as is.

If the DB migration and your other jobs need different templates (e.g. different resources), add another entry to
`_index.yaml` and pass it with `--template`, which both commands accept.

Once the `db-migrate` entry is gone, the image that runs the DB migration must contain the `db` workspace with a
`migrate-deploy` script for the image's language. `devops job db-migrate` checks this before creating the job.
`devops affected find-migrator` already picks such an image, as long as `can-db-migrate` is set only on images whose
language has that script (in the default setup, node images).

The workspace given to `devops job run` must be part of the image, because its env variables are scoped with the
image's `.devops/env-keys.json`. `devops job run` exits with 1 when the job fails and with 124 when it does not finish
in time. `devops job db-migrate` still exits with 1 in both cases. A job that does not finish in time keeps running,
and running the command again for the same commit waits for it instead of starting another one.
