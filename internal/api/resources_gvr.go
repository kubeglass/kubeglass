// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// knownGVKToGVR maps well-known kinds to their resources, for applying
// manifests before API discovery has answered (see manifestApply.target).
// It must not be modified after init.
var knownGVKToGVR = map[schema.GroupVersionKind]schema.GroupVersionResource{
	// Core resources.
	{Group: "", Version: "v1", Kind: "Pod"}:                   {Group: "", Version: "v1", Resource: "pods"},
	{Group: "", Version: "v1", Kind: "Service"}:               {Group: "", Version: "v1", Resource: "services"},
	{Group: "", Version: "v1", Kind: "ConfigMap"}:             {Group: "", Version: "v1", Resource: "configmaps"},
	{Group: "", Version: "v1", Kind: "Secret"}:                {Group: "", Version: "v1", Resource: "secrets"},
	{Group: "", Version: "v1", Kind: "Namespace"}:             {Group: "", Version: "v1", Resource: "namespaces"},
	{Group: "", Version: "v1", Kind: "ServiceAccount"}:        {Group: "", Version: "v1", Resource: "serviceaccounts"},
	{Group: "", Version: "v1", Kind: "PersistentVolumeClaim"}: {Group: "", Version: "v1", Resource: "persistentvolumeclaims"},
	{Group: "", Version: "v1", Kind: "PersistentVolume"}:      {Group: "", Version: "v1", Resource: "persistentvolumes"},
	{Group: "", Version: "v1", Kind: "ResourceQuota"}:         {Group: "", Version: "v1", Resource: "resourcequotas"},
	{Group: "", Version: "v1", Kind: "LimitRange"}:            {Group: "", Version: "v1", Resource: "limitranges"},
	{Group: "", Version: "v1", Kind: "Node"}:                  {Group: "", Version: "v1", Resource: "nodes"},
	{Group: "", Version: "v1", Kind: "Event"}:                 {Group: "", Version: "v1", Resource: "events"},
	{Group: "", Version: "v1", Kind: "Endpoints"}:             {Group: "", Version: "v1", Resource: "endpoints"},
	// Apps group.
	{Group: "apps", Version: "v1", Kind: "Deployment"}:  {Group: "apps", Version: "v1", Resource: "deployments"},
	{Group: "apps", Version: "v1", Kind: "StatefulSet"}: {Group: "apps", Version: "v1", Resource: "statefulsets"},
	{Group: "apps", Version: "v1", Kind: "DaemonSet"}:   {Group: "apps", Version: "v1", Resource: "daemonsets"},
	{Group: "apps", Version: "v1", Kind: "ReplicaSet"}:  {Group: "apps", Version: "v1", Resource: "replicasets"},
	// Batch group.
	{Group: "batch", Version: "v1", Kind: "Job"}:     {Group: "batch", Version: "v1", Resource: "jobs"},
	{Group: "batch", Version: "v1", Kind: "CronJob"}: {Group: "batch", Version: "v1", Resource: "cronjobs"},
	// Networking.
	{Group: "networking.k8s.io", Version: "v1", Kind: "Ingress"}:       {Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"},
	{Group: "networking.k8s.io", Version: "v1", Kind: "NetworkPolicy"}: {Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"},
	// Storage.
	{Group: "storage.k8s.io", Version: "v1", Kind: "StorageClass"}: {Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"},
	// Autoscaling.
	{Group: "autoscaling", Version: "v2", Kind: "HorizontalPodAutoscaler"}: {Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"},
	{Group: "autoscaling", Version: "v1", Kind: "HorizontalPodAutoscaler"}: {Group: "autoscaling", Version: "v1", Resource: "horizontalpodautoscalers"},
	// Policy.
	{Group: "policy", Version: "v1", Kind: "PodDisruptionBudget"}: {Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"},
	// RBAC.
	{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "Role"}:               {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"},
	{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "ClusterRole"}:        {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"},
	{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "RoleBinding"}:        {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"},
	{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "ClusterRoleBinding"}: {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"},
	// OpenShift resources.
	{Group: "route.openshift.io", Version: "v1", Kind: "Route"}:           {Group: "route.openshift.io", Version: "v1", Resource: "routes"},
	{Group: "apps.openshift.io", Version: "v1", Kind: "DeploymentConfig"}: {Group: "apps.openshift.io", Version: "v1", Resource: "deploymentconfigs"},
	{Group: "build.openshift.io", Version: "v1", Kind: "BuildConfig"}:     {Group: "build.openshift.io", Version: "v1", Resource: "buildconfigs"},
	{Group: "build.openshift.io", Version: "v1", Kind: "Build"}:           {Group: "build.openshift.io", Version: "v1", Resource: "builds"},
	{Group: "image.openshift.io", Version: "v1", Kind: "ImageStream"}:     {Group: "image.openshift.io", Version: "v1", Resource: "imagestreams"},
	{Group: "project.openshift.io", Version: "v1", Kind: "Project"}:       {Group: "project.openshift.io", Version: "v1", Resource: "projects"},
	// Istio resources.
	{Group: "networking.istio.io", Version: "v1beta1", Kind: "VirtualService"}:  {Group: "networking.istio.io", Version: "v1beta1", Resource: "virtualservices"},
	{Group: "networking.istio.io", Version: "v1beta1", Kind: "DestinationRule"}: {Group: "networking.istio.io", Version: "v1beta1", Resource: "destinationrules"},
	{Group: "networking.istio.io", Version: "v1beta1", Kind: "Gateway"}:         {Group: "networking.istio.io", Version: "v1beta1", Resource: "gateways"},
	// Cert-manager resources.
	{Group: "cert-manager.io", Version: "v1", Kind: "Certificate"}:   {Group: "cert-manager.io", Version: "v1", Resource: "certificates"},
	{Group: "cert-manager.io", Version: "v1", Kind: "ClusterIssuer"}: {Group: "cert-manager.io", Version: "v1", Resource: "clusterissuers"},
	{Group: "cert-manager.io", Version: "v1", Kind: "Issuer"}:        {Group: "cert-manager.io", Version: "v1", Resource: "issuers"},
	// ArgoCD resources.
	{Group: "argoproj.io", Version: "v1alpha1", Kind: "Application"}:    {Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"},
	{Group: "argoproj.io", Version: "v1alpha1", Kind: "AppProject"}:     {Group: "argoproj.io", Version: "v1alpha1", Resource: "appprojects"},
	{Group: "argoproj.io", Version: "v1alpha1", Kind: "ApplicationSet"}: {Group: "argoproj.io", Version: "v1alpha1", Resource: "applicationsets"},
	// Flux CD resources.
	{Group: "source.toolkit.fluxcd.io", Version: "v1", Kind: "GitRepository"}:    {Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "gitrepositories"},
	{Group: "source.toolkit.fluxcd.io", Version: "v1", Kind: "HelmRepository"}:   {Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "helmrepositories"},
	{Group: "source.toolkit.fluxcd.io", Version: "v1", Kind: "OCIRepository"}:    {Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "ocirepositories"},
	{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization"}: {Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"},
	{Group: "helm.toolkit.fluxcd.io", Version: "v2", Kind: "HelmRelease"}:        {Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"},
	// Gateway API resources.
	{Group: "gateway.networking.k8s.io", Version: "v1", Kind: "Gateway"}:      {Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"},
	{Group: "gateway.networking.k8s.io", Version: "v1", Kind: "HTTPRoute"}:    {Group: "gateway.networking.k8s.io", Version: "v1", Resource: "httproutes"},
	{Group: "gateway.networking.k8s.io", Version: "v1", Kind: "GatewayClass"}: {Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gatewayclasses"},
	// Knative resources.
	{Group: "serving.knative.dev", Version: "v1", Kind: "Service"}:  {Group: "serving.knative.dev", Version: "v1", Resource: "services"},
	{Group: "serving.knative.dev", Version: "v1", Kind: "Revision"}: {Group: "serving.knative.dev", Version: "v1", Resource: "revisions"},
	// Velero backup resources.
	{Group: "velero.io", Version: "v1", Kind: "Backup"}:  {Group: "velero.io", Version: "v1", Resource: "backups"},
	{Group: "velero.io", Version: "v1", Kind: "Restore"}: {Group: "velero.io", Version: "v1", Resource: "restores"},
	// Crossplane resources.
	{Group: "apiextensions.crossplane.io", Version: "v1", Kind: "CompositeResourceDefinition"}: {Group: "apiextensions.crossplane.io", Version: "v1", Resource: "compositeresourcedefinitions"},
	{Group: "apiextensions.crossplane.io", Version: "v1", Kind: "Composition"}:                 {Group: "apiextensions.crossplane.io", Version: "v1", Resource: "compositions"},
	{Group: "pkg.crossplane.io", Version: "v1", Kind: "Provider"}:                              {Group: "pkg.crossplane.io", Version: "v1", Resource: "providers"},
	{Group: "pkg.crossplane.io", Version: "v1", Kind: "Configuration"}:                         {Group: "pkg.crossplane.io", Version: "v1", Resource: "configurations"},
	{Group: "pkg.crossplane.io", Version: "v1", Kind: "Function"}:                              {Group: "pkg.crossplane.io", Version: "v1", Resource: "functions"},
	// Pulumi Kubernetes Operator resources.
	{Group: "pulumi.com", Version: "v1", Kind: "Stack"}:         {Group: "pulumi.com", Version: "v1", Resource: "stacks"},
	{Group: "pulumi.com", Version: "v1alpha1", Kind: "Program"}: {Group: "pulumi.com", Version: "v1alpha1", Resource: "programs"},
	// Terraform Cloud Operator / tf-controller resources.
	{Group: "infra.contrib.fluxcd.io", Version: "v1alpha2", Kind: "Terraform"}: {Group: "infra.contrib.fluxcd.io", Version: "v1alpha2", Resource: "terraforms"},
	{Group: "app.terraform.io", Version: "v1alpha2", Kind: "Workspace"}:        {Group: "app.terraform.io", Version: "v1alpha2", Resource: "workspaces"},
	{Group: "app.terraform.io", Version: "v1alpha2", Kind: "Module"}:           {Group: "app.terraform.io", Version: "v1alpha2", Resource: "modules"},
	// AWS Controllers for Kubernetes (ACK) - common resources.
	{Group: "s3.services.k8s.aws", Version: "v1alpha1", Kind: "Bucket"}:                    {Group: "s3.services.k8s.aws", Version: "v1alpha1", Resource: "buckets"},
	{Group: "rds.services.k8s.aws", Version: "v1alpha1", Kind: "DBInstance"}:               {Group: "rds.services.k8s.aws", Version: "v1alpha1", Resource: "dbinstances"},
	{Group: "dynamodb.services.k8s.aws", Version: "v1alpha1", Kind: "Table"}:               {Group: "dynamodb.services.k8s.aws", Version: "v1alpha1", Resource: "tables"},
	{Group: "sqs.services.k8s.aws", Version: "v1alpha1", Kind: "Queue"}:                    {Group: "sqs.services.k8s.aws", Version: "v1alpha1", Resource: "queues"},
	{Group: "sns.services.k8s.aws", Version: "v1alpha1", Kind: "Topic"}:                    {Group: "sns.services.k8s.aws", Version: "v1alpha1", Resource: "topics"},
	{Group: "elasticache.services.k8s.aws", Version: "v1alpha1", Kind: "ReplicationGroup"}: {Group: "elasticache.services.k8s.aws", Version: "v1alpha1", Resource: "replicationgroups"},
	{Group: "lambda.services.k8s.aws", Version: "v1alpha1", Kind: "Function"}:              {Group: "lambda.services.k8s.aws", Version: "v1alpha1", Resource: "functions"},
	// Azure Service Operator (ASO) - common resources.
	{Group: "dbforpostgresql.azure.com", Version: "v1api20230501", Kind: "FlexibleServer"}: {Group: "dbforpostgresql.azure.com", Version: "v1api20230501", Resource: "flexibleservers"},
	{Group: "storage.azure.com", Version: "v1api20230501", Kind: "StorageAccount"}:         {Group: "storage.azure.com", Version: "v1api20230501", Resource: "storageaccounts"},
	{Group: "cache.azure.com", Version: "v1api20230501", Kind: "Redis"}:                    {Group: "cache.azure.com", Version: "v1api20230501", Resource: "redis"},
	// Google Config Connector (KCC) - common resources.
	{Group: "sql.cnrm.cloud.google.com", Version: "v1beta1", Kind: "SQLInstance"}:       {Group: "sql.cnrm.cloud.google.com", Version: "v1beta1", Resource: "sqlinstances"},
	{Group: "storage.cnrm.cloud.google.com", Version: "v1beta1", Kind: "StorageBucket"}: {Group: "storage.cnrm.cloud.google.com", Version: "v1beta1", Resource: "storagebuckets"},
	{Group: "redis.cnrm.cloud.google.com", Version: "v1beta1", Kind: "RedisInstance"}:   {Group: "redis.cnrm.cloud.google.com", Version: "v1beta1", Resource: "redisinstances"},
	// OPA Gatekeeper resources.
	{Group: "templates.gatekeeper.sh", Version: "v1", Kind: "ConstraintTemplate"}: {Group: "templates.gatekeeper.sh", Version: "v1", Resource: "constrainttemplates"},
	// Kyverno resources.
	{Group: "kyverno.io", Version: "v1", Kind: "ClusterPolicy"}: {Group: "kyverno.io", Version: "v1", Resource: "clusterpolicies"},
	{Group: "kyverno.io", Version: "v1", Kind: "Policy"}:        {Group: "kyverno.io", Version: "v1", Resource: "policies"},
	// EndpointSlice - modern replacement for Endpoints (discovery.k8s.io/v1).
	{Group: "discovery.k8s.io", Version: "v1", Kind: "EndpointSlice"}: {Group: "discovery.k8s.io", Version: "v1", Resource: "endpointslices"},
	// Admission webhook configurations (admissionregistration.k8s.io/v1).
	{Group: "admissionregistration.k8s.io", Version: "v1", Kind: "MutatingWebhookConfiguration"}:   {Group: "admissionregistration.k8s.io", Version: "v1", Resource: "mutatingwebhookconfigurations"},
	{Group: "admissionregistration.k8s.io", Version: "v1", Kind: "ValidatingWebhookConfiguration"}: {Group: "admissionregistration.k8s.io", Version: "v1", Resource: "validatingwebhookconfigurations"},
	// CRD definitions (apiextensions.k8s.io/v1).
	{Group: "apiextensions.k8s.io", Version: "v1", Kind: "CustomResourceDefinition"}: {Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"},
	// Scheduling (scheduling.k8s.io/v1).
	{Group: "scheduling.k8s.io", Version: "v1", Kind: "PriorityClass"}: {Group: "scheduling.k8s.io", Version: "v1", Resource: "priorityclasses"},
	// Storage - CSI resources (storage.k8s.io/v1).
	{Group: "storage.k8s.io", Version: "v1", Kind: "CSIDriver"}:        {Group: "storage.k8s.io", Version: "v1", Resource: "csidrivers"},
	{Group: "storage.k8s.io", Version: "v1", Kind: "CSINode"}:          {Group: "storage.k8s.io", Version: "v1", Resource: "csinodes"},
	{Group: "storage.k8s.io", Version: "v1", Kind: "VolumeAttachment"}: {Group: "storage.k8s.io", Version: "v1", Resource: "volumeattachments"},
	// Node - runtime classes (node.k8s.io/v1).
	{Group: "node.k8s.io", Version: "v1", Kind: "RuntimeClass"}: {Group: "node.k8s.io", Version: "v1", Resource: "runtimeclasses"},
	// Gateway API - additional resources.
	{Group: "gateway.networking.k8s.io", Version: "v1", Kind: "ReferenceGrant"}: {Group: "gateway.networking.k8s.io", Version: "v1", Resource: "referencegrants"},
	{Group: "gateway.networking.k8s.io", Version: "v1", Kind: "GRPCRoute"}:      {Group: "gateway.networking.k8s.io", Version: "v1", Resource: "grpcroutes"},
	{Group: "gateway.networking.k8s.io", Version: "v1alpha2", Kind: "TCPRoute"}: {Group: "gateway.networking.k8s.io", Version: "v1alpha2", Resource: "tcproutes"},
	{Group: "gateway.networking.k8s.io", Version: "v1alpha2", Kind: "TLSRoute"}: {Group: "gateway.networking.k8s.io", Version: "v1alpha2", Resource: "tlsroutes"},
	{Group: "gateway.networking.k8s.io", Version: "v1alpha2", Kind: "UDPRoute"}: {Group: "gateway.networking.k8s.io", Version: "v1alpha2", Resource: "udproutes"},
	// VPA - VerticalPodAutoscaler (autoscaling.k8s.io/v1).
	{Group: "autoscaling.k8s.io", Version: "v1", Kind: "VerticalPodAutoscaler"}: {Group: "autoscaling.k8s.io", Version: "v1", Resource: "verticalpodautoscalers"},
	// Coordination (coordination.k8s.io/v1).
	{Group: "coordination.k8s.io", Version: "v1", Kind: "Lease"}: {Group: "coordination.k8s.io", Version: "v1", Resource: "leases"},
	// Keda - event-driven autoscaling.
	{Group: "keda.sh", Version: "v1alpha1", Kind: "ScaledObject"}:          {Group: "keda.sh", Version: "v1alpha1", Resource: "scaledobjects"},
	{Group: "keda.sh", Version: "v1alpha1", Kind: "TriggerAuthentication"}: {Group: "keda.sh", Version: "v1alpha1", Resource: "triggerauthentications"},
	// Core - legacy ReplicationController (still present in core/v1).
	{Group: "", Version: "v1", Kind: "ReplicationController"}: {Group: "", Version: "v1", Resource: "replicationcontrollers"},
	// Networking - IngressClass (networking.k8s.io/v1).
	{Group: "networking.k8s.io", Version: "v1", Kind: "IngressClass"}: {Group: "networking.k8s.io", Version: "v1", Resource: "ingressclasses"},
	// Volume snapshots (snapshot.storage.k8s.io/v1).
	{Group: "snapshot.storage.k8s.io", Version: "v1", Kind: "VolumeSnapshot"}:      {Group: "snapshot.storage.k8s.io", Version: "v1", Resource: "volumesnapshots"},
	{Group: "snapshot.storage.k8s.io", Version: "v1", Kind: "VolumeSnapshotClass"}: {Group: "snapshot.storage.k8s.io", Version: "v1", Resource: "volumesnapshotclasses"},
	// Prometheus Operator resources (monitoring.coreos.com/v1).
	{Group: "monitoring.coreos.com", Version: "v1", Kind: "ServiceMonitor"}: {Group: "monitoring.coreos.com", Version: "v1", Resource: "servicemonitors"},
	{Group: "monitoring.coreos.com", Version: "v1", Kind: "PrometheusRule"}: {Group: "monitoring.coreos.com", Version: "v1", Resource: "prometheusrules"},
	{Group: "monitoring.coreos.com", Version: "v1", Kind: "Prometheus"}:     {Group: "monitoring.coreos.com", Version: "v1", Resource: "prometheuses"},
	{Group: "monitoring.coreos.com", Version: "v1", Kind: "Alertmanager"}:   {Group: "monitoring.coreos.com", Version: "v1", Resource: "alertmanagers"},
	{Group: "monitoring.coreos.com", Version: "v1", Kind: "PodMonitor"}:     {Group: "monitoring.coreos.com", Version: "v1", Resource: "podmonitors"},
	// External Secrets Operator (external-secrets.io/v1beta1).
	{Group: "external-secrets.io", Version: "v1beta1", Kind: "ExternalSecret"}: {Group: "external-secrets.io", Version: "v1beta1", Resource: "externalsecrets"},
	{Group: "external-secrets.io", Version: "v1beta1", Kind: "SecretStore"}:    {Group: "external-secrets.io", Version: "v1beta1", Resource: "secretstores"},
	// Certificate signing requests (certificates.k8s.io/v1).
	{Group: "certificates.k8s.io", Version: "v1", Kind: "CertificateSigningRequest"}: {Group: "certificates.k8s.io", Version: "v1", Resource: "certificatesigningrequests"},
}
