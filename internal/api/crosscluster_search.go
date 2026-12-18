// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Cross-cluster fan-out search.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

const (
	// crossClusterSearchTimeout is the per-cluster timeout for search queries.
	crossClusterSearchTimeout = 8 * time.Second

	// maxCrossClusterSearchResults caps the results returned. Each cluster
	// also keeps only this many, so memory stays bounded.
	maxCrossClusterSearchResults = 100

	// maxCrossClusterSearchClusters caps how many clusters one search covers.
	maxCrossClusterSearchClusters = 50
)

// Caches - short-lived cache for cross-cluster search results.

var searchResultsCache = util.NewTTLCache[*CrossClusterSearchResponse](15*time.Second, 128)

// searchCacheKey builds a deterministic cache key from search parameters.
// Results depend on the caller's RBAC, so identity is part of the key.
func searchCacheKey(identity, query, namespace string, namespaces []string, maxResults int, contexts, kinds []string) string {
	sorted := make([]string, len(contexts))
	copy(sorted, contexts)
	sort.Strings(sorted)
	sortedKinds := make([]string, len(kinds))
	copy(sortedKinds, kinds)
	sort.Strings(sortedKinds)
	raw := fmt.Sprintf("search:%q:%s:%s:%d:%s:%s:%s", identity, query, namespace, maxResults, strings.Join(sorted, ","), strings.Join(sortedKinds, ","), strings.Join(namespaces, ","))
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:16])
}

// CrossClusterSearchRequest is the JSON body for cross-cluster search.
type CrossClusterSearchRequest struct {
	// Query is the search string. Required.
	Query string `json:"query"`

	// Contexts lists the kubeconfig contexts to search. If empty, searches
	// all available contexts.
	Contexts []string `json:"contexts,omitempty"`

	// Namespace limits the search to a specific namespace. Empty means all.
	Namespace string `json:"namespace,omitempty"`

	// Namespaces, without Namespace, are where to look in each cluster for
	// the kinds the user may not list across it, as in SearchRequest: the
	// allowed namespaces of the cluster's settings. Without them it is the
	// namespace of the cluster's kubeconfig context, if it names one.
	Namespaces []string `json:"namespaces,omitempty"`

	// MaxResults limits the total results (default: 50).
	MaxResults int `json:"maxResults,omitempty"`

	// ResourceKinds limits search to specific resource kinds (e.g., ["Pod", "Deployment"]).
	ResourceKinds []string `json:"resourceKinds,omitempty"`
}

// CrossClusterSearchResult is a search result with cluster provenance.
type CrossClusterSearchResult struct {
	// Cluster is the kubeconfig context name where the resource was found.
	Cluster string `json:"cluster"`

	// SearchResult is the underlying search result.
	SearchResult `json:",inline"`
}

// CrossClusterSearchResponse is the response for cross-cluster search.
type CrossClusterSearchResponse struct {
	// Results are the merged search results from all clusters.
	Results []CrossClusterSearchResult `json:"results"`

	// ClusterStatus reports query status per cluster.
	ClusterStatus map[string]string `json:"clusterStatus"`

	// ClusterWhy says, for a cluster the search couldn't reach, why, as
	// the other pages about every cluster have it (Unreached).
	ClusterWhy map[string]*Unreached `json:"clusterWhy,omitempty"`

	// TotalResults is the total number of results before truncation.
	TotalResults int `json:"totalResults"`

	// Namespaces are, per cluster, where the kinds the user may not list
	// across it were searched instead (CrossClusterSearchRequest.Namespaces).
	Namespaces map[string][]string `json:"namespaces,omitempty"`
}

// Handler - cross-cluster search

// handleCrossClusterSearch fans out a search query to multiple clusters and
// returns a unified, relevance-sorted result set.
//
// POST /api/v1/cross-cluster/search
func (h *Handler) handleCrossClusterSearch(w http.ResponseWriter, r *http.Request) {
	requestID := middleware.GetRequestID(r.Context())
	userID, _ := getUserFromContext(r)

	var req CrossClusterSearchRequest
	if err := decodeCrossClusterBody(r, &req); err != nil {
		h.logger.Error().Err(err).Msg("Failed to decode cross-cluster search request body")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid request body")
		return
	}

	if strings.TrimSpace(req.Query) == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "query is required")
		return
	}
	if len(req.Namespaces) > maxAllowedNamespaces {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, fmt.Sprintf("namespaces holds at most %d namespaces", maxAllowedNamespaces))
		return
	}
	for _, ns := range append([]string{req.Namespace}, req.Namespaces...) {
		if ns == "" {
			continue
		}
		if err := validateK8sNamespace(ns); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}

	maxResults := req.MaxResults
	if maxResults <= 0 {
		maxResults = 50
	}
	if maxResults > maxCrossClusterSearchResults {
		maxResults = maxCrossClusterSearchResults
	}

	// If no contexts specified, use all available.
	contexts := req.Contexts
	available, err := h.kubeManager.ListContexts()
	if len(contexts) == 0 {
		if err != nil {
			h.logger.Error().Err(err).Msg("Failed to list available contexts for cross-cluster search")
			writeError(w, r, http.StatusInternalServerError, ErrCodeContextListFailed, "failed to list contexts")
			return
		}
		for _, c := range available {
			contexts = append(contexts, c.Name)
		}
	}
	// Whose sign-in may need a person, from the kubeconfig when it reads.
	infos := make(map[string]k8s.ContextInfo, len(available))
	for _, c := range available {
		infos[c.Name] = c
	}

	if len(contexts) > maxCrossClusterSearchClusters {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			fmt.Sprintf("a search can cover at most %d clusters; select fewer", maxCrossClusterSearchClusters))
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("request_id", requestID).
		Str("query", req.Query).
		Int("clusters", len(contexts)).
		Msg("Cross-cluster search requested")

	// Each context's clients, taken before the cache is asked: it keeps an
	// answer by them (their BaseID), so a context pointed at another
	// cluster is searched again, and the first repeat finds the answer the
	// first search, which built them, stored. Nothing is sent to a cluster.
	targets := make(map[string]searchTarget, len(contexts))
	keyed := make([]string, len(contexts))
	for i, name := range contexts {
		c, err := everyClusterClients(r.Context(), h.kubeManager, name)
		targets[name] = searchTarget{clients: c, err: err}
		id := "none"
		if err == nil {
			id = strconv.FormatUint(c.BaseID(), 10)
		}
		keyed[i] = name + "\x00" + id
	}
	sCacheKey := searchCacheKey(everyClusterIdentity(r.Context(), h.kubeManager), req.Query, req.Namespace, req.Namespaces, maxResults, keyed, req.ResourceKinds)
	if cached, ok := searchResultsCache.Get(sCacheKey); ok {
		h.logger.Debug().Str("request_id", requestID).Msg("Cross-cluster search cache hit")
		writeJSON(w, http.StatusOK, Response{Data: cached})
		return
	}

	var (
		allResults []CrossClusterSearchResult
		mu         sync.Mutex
		wg         sync.WaitGroup
		status     = make(map[string]string, len(contexts))
		searchedIn = map[string][]string{}
		reasons    = map[string]*Unreached{}
	)

	sem := make(chan struct{}, maxCrossClusterConcurrency)

	for _, ctxName := range contexts {
		wg.Add(1)
		util.SafeGoNamed("crosscluster-search", func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			var found searchOutcome
			var reason *Unreached
			why := searchStatusNotSignedIn
			// A search must not start a sign-in nobody asked for.
			if info, ok := infos[ctxName]; !ok || h.kubeManager.MayProbe(info) {
				var err error
				target := targets[ctxName]
				found, why, reason, err = h.searchSingleCluster(r.Context(), ctxName, target.clients, target.err, req)
				if err != nil {
					h.logger.Warn().Err(err).Str("context", ctxName).Msg("Cross-cluster search failed for cluster")
				}
			}
			// Only this cluster's best matches can make the overall top list,
			// a few of each kind among them, as the palette's search has.
			results := pickResults(found.results, maxResults)
			mu.Lock()
			defer mu.Unlock()

			if why != "" {
				status[ctxName] = why
				if reason != nil {
					reasons[ctxName] = reason
				}
				return
			}

			status[ctxName] = "ok"
			if len(found.namespaces) > 0 {
				searchedIn[ctxName] = found.namespaces
			}
			for i := range results {
				allResults = append(allResults, CrossClusterSearchResult{
					Cluster:      ctxName,
					SearchResult: results[i],
				})
			}
		})
	}

	wg.Wait()

	// Sort by relevance score (descending).
	sort.SliceStable(allResults, func(i, j int) bool {
		return allResults[i].Score > allResults[j].Score
	})

	totalResults := len(allResults)
	if len(allResults) > maxResults {
		allResults = allResults[:maxResults]
	}

	searchResp := &CrossClusterSearchResponse{
		Results:       ensureSlice(allResults),
		ClusterStatus: status,
		ClusterWhy:    reasons,
		TotalResults:  totalResults,
		Namespaces:    searchedIn,
	}
	searchResultsCache.Set(sCacheKey, searchResp)

	writeJSON(w, http.StatusOK, Response{Data: searchResp})
}

// What ClusterStatus says about a cluster the search left out or couldn't
// reach ("ok" for the others). The UI shows it beside the cluster's name.
const (
	searchStatusUnreachable = "error: cluster unreachable"
	// searchStatusNoAnswer, and the others "error: " and unansweredText:
	// the API server refused the credentials, refused to let them act for
	// the user, or refused the user.
	searchStatusNoAnswer        = "error: " + clusterNoAnswer
	searchStatusNotSignedIn     = "error: not signed in yet"
	searchStatusNotInKubeconfig = "error: not in the kubeconfig"
	searchStatusTokenOther      = "error: the token you signed in with is for another cluster"
	// searchStatusForbidden: the identity may list none of the kinds
	// searched where the search looked, as a token limited to one
	// namespace can't list every namespace.
	searchStatusForbidden = "error: you may not list these kinds here"
)

// searchTarget is a context's clients for a search, or why there are none.
type searchTarget struct {
	clients *k8s.Clients
	err     error
}

// searchSingleCluster searches one cluster as the user, the same way the
// palette searches the session's cluster, keeping the best
// maxCrossClusterSearchResults: the kinds the user may not list across
// the cluster in req.Namespaces, or else in its kubeconfig context's
// namespace. A cluster that doesn't answer /healthz within
// contextProbeTimeout gets a status (why) and its reason instead: the
// search reads caches that stay empty for such a cluster, so it would find
// nothing and say nothing.
func (h *Handler) searchSingleCluster(parentCtx context.Context, ctxName string, client *k8s.Clients, err error, req CrossClusterSearchRequest) (found searchOutcome, why string, reason *Unreached, _ error) {
	if errors.Is(err, k8s.ErrContextNotFound) {
		return found, searchStatusNotInKubeconfig, nil, err
	}
	if err != nil {
		// A token for another cluster, or an entry KubeGlass can't use.
		if u, ok := noClientsWhy(parentCtx, ctxName, err); ok {
			return found, "error: " + u.Text(), &u, err
		}
		return found, searchStatusUnreachable, nil, fmt.Errorf("failed to get client: %w", err)
	}
	ctx, cancel := context.WithTimeout(parentCtx, crossClusterSearchTimeout)
	defer cancel()
	if _, u, err := probeCluster(ctx, h.kubeManager, client, "/healthz", contextProbeTimeout); err != nil {
		return found, "error: " + u.Text(), &u, fmt.Errorf("probing %s: %w", ctxName, err)
	}
	kinds := make(map[string]bool, len(req.ResourceKinds))
	for _, k := range req.ResourceKinds {
		kinds[strings.ToLower(k)] = true
	}
	found = h.searchIn(ctx, client, req.Query, req.Namespace, kinds, newSearchSpread(h, client, req.Namespaces))
	if found.tried > 0 && found.refused == found.tried {
		return searchOutcome{}, searchStatusForbidden, nil, nil
	}
	found.results = pickResults(found.results, maxCrossClusterSearchResults)
	return found, "", nil, nil
}
