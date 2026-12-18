// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Starting manifests for the create dialog. They name no namespace: the
 * dialog's namespace field says where objects of namespaced kinds go.
 * Kinds without a written template get the smallest object of the kind.
 */
import type { KindDef } from "@/kinds/types";

/** Written templates, by "group/Kind". */
const TEMPLATES: Record<string, string> = {
  "/Pod": `apiVersion: v1
kind: Pod
metadata:
  name: my-pod
  labels:
    app: my-pod
spec:
  containers:
    - name: main
      image: nginx:alpine
      ports:
        - containerPort: 80
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
`,
  "apps/Deployment": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-deployment
  labels:
    app: my-deployment
spec:
  replicas: 2
  selector:
    matchLabels:
      app: my-deployment
  template:
    metadata:
      labels:
        app: my-deployment
    spec:
      containers:
        - name: main
          image: nginx:alpine
          ports:
            - containerPort: 80
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              memory: 128Mi
`,
  "apps/StatefulSet": `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: my-statefulset
spec:
  serviceName: my-statefulset
  replicas: 1
  selector:
    matchLabels:
      app: my-statefulset
  template:
    metadata:
      labels:
        app: my-statefulset
    spec:
      containers:
        - name: main
          image: nginx:alpine
          volumeMounts:
            - name: data
              mountPath: /data
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
`,
  "apps/DaemonSet": `apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: my-daemonset
spec:
  selector:
    matchLabels:
      app: my-daemonset
  template:
    metadata:
      labels:
        app: my-daemonset
    spec:
      containers:
        - name: main
          image: busybox
          command: ["sh", "-c", "sleep infinity"]
`,
  "batch/Job": `apiVersion: batch/v1
kind: Job
metadata:
  name: my-job
spec:
  backoffLimit: 4
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: main
          image: busybox
          command: ["echo", "Hello from a Job"]
`,
  "batch/CronJob": `apiVersion: batch/v1
kind: CronJob
metadata:
  name: my-cronjob
spec:
  schedule: "*/5 * * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: main
              image: busybox
              command: ["echo", "Hello from a CronJob"]
`,
  "autoscaling/HorizontalPodAutoscaler": `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: my-deployment
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: my-deployment
  minReplicas: 2
  maxReplicas: 5
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 80
`,
  "autoscaling.k8s.io/VerticalPodAutoscaler": `apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: my-deployment
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: my-deployment
  updatePolicy:
    updateMode: "Off"
`,
  "/Service": `apiVersion: v1
kind: Service
metadata:
  name: my-service
spec:
  type: ClusterIP
  selector:
    app: my-deployment
  ports:
    - port: 80
      targetPort: 80
      protocol: TCP
`,
  "networking.k8s.io/Ingress": `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: my-ingress
spec:
  rules:
    - host: example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: my-service
                port:
                  number: 80
`,
  "networking.k8s.io/NetworkPolicy": `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-namespace
spec:
  podSelector: {}
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - podSelector: {}
`,
  "/ConfigMap": `apiVersion: v1
kind: ConfigMap
metadata:
  name: my-config
data:
  key: value
  config.yaml: |
    setting: true
`,
  "/Secret": `apiVersion: v1
kind: Secret
metadata:
  name: my-secret
type: Opaque
# stringData takes plain text; the API server stores it base64-encoded in data.
stringData:
  username: admin
  password: change-me
`,
  "/PersistentVolumeClaim": `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: my-claim
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 1Gi
`,
  "/ServiceAccount": `apiVersion: v1
kind: ServiceAccount
metadata:
  name: my-service-account
`,
  "rbac.authorization.k8s.io/Role": `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pod-reader
rules:
  - apiGroups: [""]
    resources: ["pods", "pods/log"]
    verbs: ["get", "list", "watch"]
`,
  "rbac.authorization.k8s.io/RoleBinding": `apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: pod-reader
subjects:
  - kind: ServiceAccount
    name: my-service-account
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: pod-reader
`,
  "rbac.authorization.k8s.io/ClusterRole": `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: namespace-viewer
rules:
  - apiGroups: [""]
    resources: ["namespaces"]
    verbs: ["get", "list", "watch"]
`,
  "rbac.authorization.k8s.io/ClusterRoleBinding": `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: namespace-viewer
subjects:
  - kind: Group
    name: developers
    apiGroup: rbac.authorization.k8s.io
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: namespace-viewer
`,
  "/Namespace": `apiVersion: v1
kind: Namespace
metadata:
  name: my-namespace
`,
  "/ResourceQuota": `apiVersion: v1
kind: ResourceQuota
metadata:
  name: compute
spec:
  hard:
    requests.cpu: "4"
    requests.memory: 8Gi
    pods: "20"
`,
  "/LimitRange": `apiVersion: v1
kind: LimitRange
metadata:
  name: defaults
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 50m
        memory: 64Mi
      default:
        memory: 256Mi
`,
  "policy/PodDisruptionBudget": `apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: my-deployment
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: my-deployment
`,
};

/** Kinds whose objects have no spec, so their smallest template has none. */
const NO_SPEC = new Set(["Event", "EndpointSlice", "Endpoints", "StorageClass", "PriorityClass", "RuntimeClass", "MutatingWebhookConfiguration", "ValidatingWebhookConfiguration", "ComponentStatus"]);

/** Whether the kind has a written template, for the dialog's list. */
export function hasWrittenTemplate(kind: Pick<KindDef, "group" | "kind">): boolean {
  return `${kind.group}/${kind.kind}` in TEMPLATES;
}

/** The manifest the dialog starts with for a kind. */
export function templateFor(kind: Pick<KindDef, "group" | "version" | "kind">): string {
  const written = TEMPLATES[`${kind.group}/${kind.kind}`];
  if (written) return written;
  const apiVersion = kind.group ? `${kind.group}/${kind.version}` : kind.version;
  const name = `my-${kind.kind.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`;
  // i18n-ignore: YAML, as the API reads it.
  return `apiVersion: ${apiVersion}\nkind: ${kind.kind}\nmetadata:\n  name: ${name}\n${NO_SPEC.has(kind.kind) ? "" : "spec: {}\n"}`;
}
