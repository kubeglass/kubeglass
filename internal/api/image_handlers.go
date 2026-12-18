// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ImageInfo represents a unique container image and its cluster-wide usage.
type ImageInfo struct {
	Image      string   `json:"image"`      // full image reference
	Registry   string   `json:"registry"`   // registry host
	Repository string   `json:"repository"` // repo path (without tag)
	Tag        string   `json:"tag"`        // tag / digest
	PodCount   int      `json:"podCount"`   // number of pods using this image
	Namespaces []string `json:"namespaces"` // unique namespaces
	PullPolicy string   `json:"pullPolicy"` // most common pull policy
	HasDigest  bool     `json:"hasDigest"`  // image ref contains @sha256:
	IsLatest   bool     `json:"isLatest"`   // tag is :latest or empty
	Containers int      `json:"containers"` // total container instances
}

// ImageSummary is the top-level summary returned by the images endpoint.
type ImageSummary struct {
	TotalImages      int `json:"totalImages"`
	TotalPods        int `json:"totalPods"`
	LatestCount      int `json:"latestCount"`
	NoDigestCount    int `json:"noDigestCount"`
	UniqueRegistries int `json:"uniqueRegistries"`
}

// ImageResponse is the full response envelope.
type ImageResponse struct {
	Images  []ImageInfo  `json:"images"`
	Summary ImageSummary `json:"summary"`
	// SkippedNamespaces are the namespaces whose pods the user may not list.
	SkippedNamespaces []string `json:"skippedNamespaces,omitempty"`
	// NamespacesLeftOut counts the namespaces the user can see that weren't
	// read, past the first maxFallbackNamespaces.
	NamespacesLeftOut int `json:"namespacesLeftOut,omitempty"`
}

// HandleImages returns the container images the pods use.
//
// GET /api/v1/images?namespace=&namespaces=a,b
//
// namespace picks one namespace and namespaces (comma-separated, at most
// as many as the allowed namespaces setting holds) several, for users who
// may only read some. With neither, it covers the whole cluster, or, when
// the user may not list pods cluster-wide, the first maxFallbackNamespaces
// namespaces they can see, saying how many more there are.
func (h *Handler) HandleImages(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	clients := h.kubeManager.Request(r.Context())
	clientset := clients.Clientset
	if clientset == nil {
		writeError(w, r, http.StatusServiceUnavailable, "NO_CLIENT", "Kubernetes client not available")
		return
	}
	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}

	var pods []corev1.Pod
	var denied error
	leftOut := 0
	if len(asked) == 0 {
		list, err := clientset.CoreV1().Pods(metav1.NamespaceAll).List(ctx, metav1.ListOptions{})
		switch {
		case err == nil:
			pods = list.Items
		case !accessDenied(err):
			h.logger.Error().Err(err).Msg("Failed to list pods for image scan")
			formatResourceError(w, r, err, "pods", "")
			return
		default:
			// One namespace at a time, in some of those the user can see:
			// every one of them could be thousands of lists.
			denied = err
			asked, leftOut = firstVisibleNamespaces(ctx, clientset, h.kubeManager.ContextNamespace(clients.Context))
			if len(asked) == 0 {
				h.refuseImages(w, r, denied)
				return
			}
		}
	}

	var skipped []string
	if denied != nil || len(asked) > 0 {
		lists := make([][]corev1.Pod, len(asked))
		errs := inEachNamespace(ctx, asked, func(i int, ns string) error {
			list, err := clientset.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
			if err == nil {
				lists[i] = list.Items
			}
			return err
		})
		read := 0
		for i, err := range errs {
			switch {
			case err == nil:
				read++
				pods = append(pods, lists[i]...)
			case accessDenied(err):
				skipped = append(skipped, asked[i])
				denied = err
			default:
				h.logger.Error().Err(err).Str("namespace", asked[i]).Msg("Failed to list pods for image scan")
				formatResourceError(w, r, err, "pods", "")
				return
			}
		}
		if read == 0 {
			h.refuseImages(w, r, denied)
			return
		}
	}

	type imgAccum struct {
		info       ImageInfo
		namespaces map[string]bool
		policies   map[string]int
	}

	accum := make(map[string]*imgAccum)
	totalPods := len(pods)

	for i := range pods {
		pod := &pods[i]
		seen := make(map[string]bool) // dedupe per-pod

		allContainers := slices.Concat(pod.Spec.Containers, pod.Spec.InitContainers)
		for _, c := range allContainers {
			img := c.Image
			if img == "" {
				continue
			}

			a, ok := accum[img]
			if !ok {
				registry, repo, tag := parseImageRef(img)
				a = &imgAccum{
					info: ImageInfo{
						Image:      img,
						Registry:   registry,
						Repository: repo,
						Tag:        tag,
						HasDigest:  strings.Contains(img, "@sha256:"),
						IsLatest:   tag == "latest" || tag == "",
					},
					namespaces: make(map[string]bool),
					policies:   make(map[string]int),
				}
				accum[img] = a
			}

			a.info.Containers++
			a.namespaces[pod.Namespace] = true
			policy := string(c.ImagePullPolicy)
			if policy == "" {
				policy = "IfNotPresent"
			}
			a.policies[policy]++

			if !seen[img] {
				a.info.PodCount++
				seen[img] = true
			}
		}
	}

	images := make([]ImageInfo, 0, len(accum))
	registries := make(map[string]bool)
	latestCount := 0
	noDigestCount := 0

	for _, a := range accum {
		// Resolve namespaces
		ns := make([]string, 0, len(a.namespaces))
		for n := range a.namespaces {
			ns = append(ns, n)
		}
		sort.Strings(ns)
		a.info.Namespaces = ns

		// Most common pull policy
		maxCount := 0
		for p, c := range a.policies {
			if c > maxCount {
				maxCount = c
				a.info.PullPolicy = p
			}
		}

		if a.info.IsLatest {
			latestCount++
		}
		if !a.info.HasDigest {
			noDigestCount++
		}
		registries[a.info.Registry] = true
		images = append(images, a.info)
	}

	// Sort by pod count descending
	sort.Slice(images, func(i, j int) bool {
		return images[i].PodCount > images[j].PodCount
	})

	resp := ImageResponse{
		Images: images,
		Summary: ImageSummary{
			TotalImages:      len(images),
			TotalPods:        totalPods,
			LatestCount:      latestCount,
			NoDigestCount:    noDigestCount,
			UniqueRegistries: len(registries),
		},
		SkippedNamespaces: skipped,
		NamespacesLeftOut: leftOut,
	}

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// refuseImages answers that the user may list pods in none of the
// namespaces looked in, with the API server's words when it gave them.
func (h *Handler) refuseImages(w http.ResponseWriter, r *http.Request, denied error) {
	reason := ""
	if denied != nil {
		reason = denied.Error()
	}
	writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
		"You can't list pods in any namespace this covers. Pick a namespace you can read, or add the ones you use under Settings › Clusters › Allowed namespaces.", reason)
}

// parseImageRef splits a container image reference into registry, repository, and tag.
func parseImageRef(img string) (registry, repo, tag string) {
	// Handle digest references
	if idx := strings.Index(img, "@sha256:"); idx >= 0 {
		tag = img[idx+1:]
		img = img[:idx]
	}

	// Split tag
	if tag == "" {
		if idx := strings.LastIndex(img, ":"); idx >= 0 {
			// Make sure this colon is not part of a port in the registry
			afterColon := img[idx+1:]
			if !strings.Contains(afterColon, "/") {
				tag = afterColon
				img = img[:idx]
			}
		}
	}

	// Split registry from repo
	parts := strings.SplitN(img, "/", 2)
	if len(parts) == 1 {
		registry = "docker.io"
		repo = "library/" + parts[0]
	} else if strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":") || parts[0] == "localhost" {
		registry = parts[0]
		repo = parts[1]
	} else {
		registry = "docker.io"
		repo = img
	}

	if tag == "" {
		tag = "latest"
	}

	return registry, repo, tag
}
