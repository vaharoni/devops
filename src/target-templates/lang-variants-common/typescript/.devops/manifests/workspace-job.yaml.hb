# Runs a script of a workspace once. Rendered by `devops job run`, and by `devops job db-migrate` for the DB migration.
apiVersion: batch/v1
kind: Job
metadata:
  name: {{job_name}}
  namespace: {{namespace}}
  labels:
    env: {{monorepo_env}}
spec:
  template:
    spec:
      # The application does not use the service account token. Leaving it out keeps it from reading secrets via the API.
      automountServiceAccountToken: false
      volumes:
        - name: secret-injection-hook
          secret:
            secretName: {{env_secret_name}}
        - name: materialized-env
          emptyDir:
            medium: Memory
            sizeLimit: 1Mi
      # Only this init container mounts the secret. It writes to materialized-env the env variables declared in the
      # env.yaml files of the workspace and its dependencies, which is all the main container gets.
      initContainers:
        - name: materialize-env
          image: {{image_path}}
          command:
            - ./materialize-env.sh
          args:
            - "{{workspace_name}}"
          volumeMounts:
            - name: secret-injection-hook
              mountPath: /etc/kubernetes/secrets
              readOnly: true
            - name: materialized-env
              mountPath: /app/config
          resources:
            requests:
              memory: 50Mi
              cpu: 50m
      containers:
        - name: workspace-job
          image: {{image_path}}
          args:
            - "{{workspace_name}}"
            - "{{script_name}}"
          env:
            - name: MONOREPO_ENV
              value: {{monorepo_env}}
            - name: MONOREPO_NAMESPACE
              value: {{namespace}}
            - name: IS_KUBERNETES
              value: 'true'
            - name: MONOREPO_BASE_SECRET
              valueFrom:
                secretKeyRef:
                  name: {{env_secret_name}}
                  key: {{env_base_secret_key}}
          volumeMounts:
            - name: materialized-env
              mountPath: /app/config
              readOnly: true
          resources:
            requests:
              memory: 100Mi
              cpu: 250m
      restartPolicy: Never
  # devops job reports a failure as soon as one pod of the job fails, so the job must not retry
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
