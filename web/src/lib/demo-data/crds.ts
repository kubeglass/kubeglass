// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the demo's CustomResourceDefinitions say beyond their names: the
 * VerticalPodAutoscaler's schema, printer columns and deprecated version,
 * as the autoscaler's own CRD has them (abridged), so a CRD's page has
 * something to show. The other demo CRDs keep an open schema, and the
 * printer columns of custom-resources.ts.
 */
import { DEMO_PRINTER_COLUMNS } from "./custom-resources";

type Schema = Record<string, unknown>;

const quantity = (description: string): Schema => ({
  type: "object",
  description,
  additionalProperties: { anyOf: [{ type: "integer" }, { type: "string" }], pattern: "^(\\+|-)?(([0-9]+(\\.[0-9]*)?)|(\\.[0-9]+))(([KMGTPE]i)|[numkMGTPE]|([eE](\\+|-)?(([0-9]+(\\.[0-9]*)?)|(\\.[0-9]+))))?$", "x-kubernetes-int-or-string": true },
});

const OBJECT_META = {
  apiVersion: { type: "string", description: "APIVersion defines the versioned schema of this representation of an object. Servers should convert recognized schemas to the latest internal value, and may reject unrecognized values." },
  kind: { type: "string", description: "Kind is a string value representing the REST resource this object represents. Servers may infer this from the endpoint the client submits requests to. Cannot be updated. In CamelCase." },
  metadata: { type: "object" },
};

const VPA_SCHEMA: Schema = {
  type: "object",
  description: "VerticalPodAutoscaler is the configuration for a vertical pod autoscaler, which automatically manages pod resources based on historical and real time resource utilization.",
  required: ["spec"],
  properties: {
    ...OBJECT_META,
    spec: {
      type: "object",
      description: "Specification of the behavior of the autoscaler.",
      required: ["targetRef"],
      properties: {
        recommenders: {
          type: "array",
          description: "Recommender responsible for generating recommendation for this object. List should be empty (then the default recommender will generate the recommendation) or contain exactly one recommender.",
          items: {
            type: "object",
            description: "VerticalPodAutoscalerRecommenderSelector points to a specific Vertical Pod Autoscaler recommender. In the future it might pass parameters to the recommender.",
            required: ["name"],
            properties: { name: { type: "string", description: "Name of the recommender responsible for generating recommendation for this object." } },
          },
        },
        resourcePolicy: {
          type: "object",
          description: "Controls how the autoscaler computes recommended resources. The resource policy may be used to set constraints on the recommendations for individual containers. If any individual containers need to be excluded from getting the VPA recommendations, then it must be disabled explicitly by setting mode to \"Off\" under containerPolicies.",
          properties: {
            containerPolicies: {
              type: "array",
              description: "Per-container resource policies.",
              items: {
                type: "object",
                description: "ContainerResourcePolicy controls how autoscaler computes the recommended resources for a specific container.",
                properties: {
                  containerName: { type: "string", description: "Name of the container or DefaultContainerResourcePolicy, in which case the policy is used by the containers that don't have their own policy specified." },
                  controlledResources: { type: "array", description: "Specifies the type of recommendations that will be computed (and possibly applied) by VPA. If not specified, the default of [ResourceCPU, ResourceMemory] will be used.", items: { type: "string", description: "ResourceName is the name identifying various resources in a ResourceList." } },
                  controlledValues: { type: "string", enum: ["RequestsAndLimits", "RequestsOnly"], description: "Specifies which resource values should be controlled. The default is \"RequestsAndLimits\"." },
                  maxAllowed: quantity("Specifies the maximum amount of resources that will be recommended for the container. The default is no maximum."),
                  minAllowed: quantity("Specifies the minimal amount of resources that will be recommended for the container. The default is no minimum."),
                  mode: { type: "string", enum: ["Auto", "Off"], description: "Whether autoscaler is enabled for the container. The default is \"Auto\"." },
                },
              },
            },
          },
        },
        targetRef: {
          type: "object",
          description: "TargetRef points to the controller managing the set of pods for the autoscaler to control - e.g. Deployment, StatefulSet. If VerticalPodAutoscaler cannot use specified target it will report ConfigUnsupported condition.",
          required: ["kind", "name"],
          "x-kubernetes-map-type": "atomic",
          properties: {
            apiVersion: { type: "string", description: "apiVersion is the API version of the referent" },
            kind: { type: "string", description: "kind is the kind of the referent" },
            name: { type: "string", description: "name is the name of the referent" },
          },
        },
        updatePolicy: {
          type: "object",
          description: "Describes the rules on how changes are applied to the pods. If not specified, all fields in the PodUpdatePolicy are set to their default values.",
          properties: {
            minReplicas: { type: "integer", format: "int32", description: "Minimal number of replicas which need to be alive for Updater to attempt pod eviction (pending other checks like PDB). Only positive values are allowed. Overrides global '--min-replicas' flag." },
            updateMode: { type: "string", enum: ["Off", "Initial", "Recreate", "Auto", "InPlaceOrRecreate"], description: "Controls when autoscaler applies changes to the pod resources. The default is 'Auto'." },
          },
        },
      },
    },
    status: {
      type: "object",
      description: "Current information about the autoscaler.",
      properties: {
        conditions: {
          type: "array",
          description: "Conditions is the set of conditions required for this autoscaler to scale its target, and indicates whether or not those conditions are met.",
          items: {
            type: "object",
            required: ["status", "type"],
            properties: {
              lastTransitionTime: { type: "string", format: "date-time", description: "lastTransitionTime is the last time the condition transitioned from one status to another" },
              message: { type: "string", description: "message is a human-readable explanation containing details about the transition" },
              reason: { type: "string", description: "reason is the reason for the condition's last transition." },
              status: { type: "string", description: "status is the status of the condition (True, False, Unknown)" },
              type: { type: "string", description: "type describes the current condition" },
            },
          },
        },
        recommendation: {
          type: "object",
          description: "The most recently computed amount of resources recommended by the autoscaler for the controlled pods.",
          properties: {
            containerRecommendations: {
              type: "array",
              description: "Resources recommended by the autoscaler for each container.",
              items: {
                type: "object",
                required: ["target"],
                properties: {
                  containerName: { type: "string", description: "Name of the container." },
                  lowerBound: quantity("Minimum recommended amount of resources. Observes ContainerResourcePolicy. Running with less resources is likely to have significant impact on performance/availability."),
                  target: quantity("Recommended amount of resources. Observes ContainerResourcePolicy."),
                  uncappedTarget: quantity("The most recent recommended resources target computed by the autoscaler for the controlled pods, based only on actual resource usage, not taking into account the ContainerResourcePolicy. Used only as status indication, will not affect actual resource assignment."),
                  upperBound: quantity("Maximum recommended amount of resources. Observes ContainerResourcePolicy. Any resources allocated beyond this value are likely wasted."),
                },
              },
            },
          },
        },
      },
    },
  },
};

const VPA_COLUMNS = [
  { name: "Mode", type: "string", jsonPath: ".spec.updatePolicy.updateMode" },
  { name: "CPU", type: "string", jsonPath: ".status.recommendation.containerRecommendations[0].target.cpu" },
  { name: "Mem", type: "string", jsonPath: ".status.recommendation.containerRecommendations[0].target.memory" },
  { name: "Provided", type: "string", jsonPath: ".status.conditions[?(@.type=='RecommendationProvided')].status" },
  { name: "Age", type: "date", jsonPath: ".metadata.creationTimestamp" },
];

/** An open schema, for the demo CRDs this file doesn't describe. */
const OPEN_SCHEMA: Schema = {
  type: "object",
  properties: {
    ...OBJECT_META,
    spec: { type: "object", "x-kubernetes-preserve-unknown-fields": true },
    status: { type: "object", "x-kubernetes-preserve-unknown-fields": true },
  },
};

interface DemoVersion { name: string; served: boolean; storage: boolean }

/** A demo CRD's versions with their schema, printer columns and deprecation. */
export function demoCrdVersions(crd: string, versions: DemoVersion[]) {
  const vpa = crd === "verticalpodautoscalers.autoscaling.k8s.io";
  const columns = vpa ? VPA_COLUMNS : DEMO_PRINTER_COLUMNS[crd];
  return versions.map((v) => ({
    ...v,
    schema: { openAPIV3Schema: vpa ? VPA_SCHEMA : OPEN_SCHEMA },
    subresources: { status: {} },
    ...(columns && { additionalPrinterColumns: columns }),
    ...(vpa && v.name === "v1beta2" && { deprecated: true, deprecationWarning: "autoscaling.k8s.io/v1beta2 API is deprecated" }),
  }));
}
