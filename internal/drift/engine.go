// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Notifier is the interface for sending drift scan alerts downstream.
// It is satisfied by the alert.Manager type but is defined here to avoid
// circular imports.
type Notifier interface {
	// Notify sends a drift-related alert through all configured channels.
	Notify(ctx context.Context, alert store.AlertRecord) error
}

// maxConcurrentTargetScans limits the number of target clusters scanned in
// parallel during a single drift scan. This prevents goroutine and network
// exhaustion when policies target many clusters.
const maxConcurrentTargetScans = 5

// Engine coordinates inventory scanning and drift detection across
// the fleet. It manages a set of Detector implementations, a background
// scheduler, and integrates with the alert system.
type Engine struct {
	kubeManager *k8s.KubeManager
	store       *store.Store
	scanner     *inventory.Scanner
	notifier    Notifier
	detectors   []Detector
	config      DetectorConfig
	logger      zerolog.Logger

	scheduler *Scheduler

	mu      sync.Mutex
	running bool
}

// NewEngine constructs a Engine with default detectors.
func NewEngine(
	km *k8s.KubeManager,
	st *store.Store,
	scanner *inventory.Scanner,
	notifier Notifier,
	cfg DetectorConfig,
) *Engine {
	logger := log.With().Str("component", "drift-engine").Logger()

	e := &Engine{
		kubeManager: km,
		store:       st,
		scanner:     scanner,
		notifier:    notifier,
		config:      cfg,
		logger:      logger,
	}

	// Register default detectors.
	e.detectors = []Detector{
		&OperatorVersionDrift{Config: cfg},
		&HelmReleaseDrift{},
		&CRDSchemaDrift{},
		&K8sVersionSkew{MaxSkew: cfg.MaxK8sVersionSkew},
		&GitOpsSyncDrift{},
		&AddonPresenceDrift{},
	}

	return e
}

// AddDetector appends a custom detector to the engine's detector chain.
func (e *Engine) AddDetector(d Detector) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.detectors = append(e.detectors, d)
}

// Start launches the background scheduler. It is safe to call multiple times;
// subsequent calls are no-ops if already running.
func (e *Engine) Start(ctx context.Context) {
	e.mu.Lock()
	defer e.mu.Unlock()

	if e.running {
		return
	}

	e.scheduler = NewScheduler(e.store, e, e.logger)
	e.scheduler.Start(ctx)
	e.running = true

	e.logger.Info().Msg("Drift engine started")
}

// Stop halts the background scheduler and waits for in-flight scans to complete.
func (e *Engine) Stop() {
	e.mu.Lock()
	defer e.mu.Unlock()

	if !e.running {
		return
	}

	if e.scheduler != nil {
		e.scheduler.Stop()
	}
	e.running = false

	e.logger.Info().Msg("Drift engine stopped")
}

// RunScan executes a drift scan for the given policy. It scans the reference
// and target clusters, runs all applicable detectors, persists the result, and
// optionally sends alerts for critical/warning findings.
func (e *Engine) RunScan(ctx context.Context, policy *store.DriftPolicy) (*store.DriftScanResult, error) {
	start := time.Now()

	e.logger.Info().
		Str("policy", policy.Name).
		Str("reference", policy.ReferenceCluster).
		Int("targets", len(policy.TargetClusters)).
		Msg("Starting drift scan")

	// 1. Scan the reference cluster inventory.
	refInv, err := e.scanner.ScanCluster(ctx, policy.ReferenceCluster)
	if err != nil {
		return nil, fmt.Errorf("scan reference cluster %q: %w", policy.ReferenceCluster, err)
	}

	// 2. Scan all target clusters concurrently. Those that can't be
	// scanned are reported in the result, not left out silently.
	targets := make(map[string]*inventory.ClusterInventory)
	var mu sync.Mutex
	var scanErrors []error
	var unscanned []store.DriftUnscanned

	type targetResult struct {
		name string
		inv  *inventory.ClusterInventory
		err  error
	}
	results := make(chan targetResult, len(policy.TargetClusters))

	// Limit concurrent cluster scans to prevent goroutine/network exhaustion
	// when policies target many clusters (e.g. 100+).
	sem := make(chan struct{}, maxConcurrentTargetScans)

	for _, tc := range policy.TargetClusters {
		sem <- struct{}{} // acquire semaphore slot
		util.SafeGoNamed("drift-target-cluster-scan", func() {
			defer func() { <-sem }() // release semaphore slot
			defer func() {
				if r := recover(); r != nil {
					results <- targetResult{name: tc, err: fmt.Errorf("panic scanning cluster %q: %v", tc, r)}
				}
			}()
			inv, err := e.scanner.ScanCluster(ctx, tc)
			results <- targetResult{name: tc, inv: inv, err: err}
		})
	}

	for range policy.TargetClusters {
		r := <-results
		if r.err != nil {
			mu.Lock()
			scanErrors = append(scanErrors, fmt.Errorf("scan target %q: %w", r.name, r.err))
			unscanned = append(unscanned, store.DriftUnscanned{Cluster: r.name, Reason: unscannedReason(r.err)})
			mu.Unlock()
			continue
		}
		mu.Lock()
		targets[r.name] = r.inv
		mu.Unlock()
	}

	if len(targets) == 0 && len(scanErrors) > 0 {
		return nil, allTargetsFailed(scanErrors)
	}

	// 3. Run applicable detectors.
	var allFindings []store.DriftFinding
	detectors := e.selectDetectors(policy)
	unscanned = append(unscanned, unreadParts(detectors, policy.ReferenceCluster, refInv, targets)...)

	for _, det := range detectors {
		findings, err := det.Detect(ctx, refInv, targets)
		if err != nil {
			e.logger.Warn().
				Err(err).
				Str("detector", det.Name()).
				Str("policy", policy.Name).
				Msg("Detector returned error, continuing with other detectors")
			continue
		}
		allFindings = append(allFindings, findings...)
	}

	// 4. Build & persist the result.
	summary := summarizeFindings(allFindings, len(targets))
	scanResult := &store.DriftScanResult{
		Timestamp:        time.Now().UTC(),
		PolicyRef:        policy.ID,
		ReferenceCluster: policy.ReferenceCluster,
		TargetClusters:   policy.TargetClusters,
		Findings:         allFindings,
		Summary:          summary,
		Unscanned:        unscanned,
	}
	slices.SortFunc(scanResult.Unscanned, func(a, b store.DriftUnscanned) int { return strings.Compare(a.Cluster, b.Cluster) })

	if err := e.store.SaveDriftResult(scanResult); err != nil {
		return nil, fmt.Errorf("persist drift result: %w", err)
	}

	// 5. Send alerts for critical/warning findings.
	if e.notifier != nil {
		e.sendAlerts(ctx, policy, scanResult)
	}

	elapsed := time.Since(start)
	e.logger.Info().
		Str("policy", policy.Name).
		Str("resultID", scanResult.ID).
		Int("findings", len(allFindings)).
		Int("critical", summary.Critical).
		Int("warning", summary.Warning).
		Dur("elapsed", elapsed).
		Msg("Drift scan completed")

	return scanResult, nil
}

// partOf is the inventory part each detector compares, and what the
// result calls it. refWhat is what goes uncompared when the reference's
// part is unread, when that is less than what: GitOpsSyncDrift still flags
// each target's out-of-sync and degraded applications, and skips only the
// revisions.
var partOf = map[string]struct{ part, what, refWhat string }{
	(&HelmReleaseDrift{}).Name():     {inventory.PartHelm, "Helm releases", ""},
	(&CRDSchemaDrift{}).Name():       {inventory.PartCRDs, "CRDs", ""},
	(&OperatorVersionDrift{}).Name(): {inventory.PartOperators, "operators", ""},
	(&GitOpsSyncDrift{}).Name():      {inventory.PartGitOps, "GitOps applications", "the revisions of GitOps applications"},
}

// unreadParts names, once each, the clusters a part of which a detector
// leaves out because KubeGlass may not list it there (as Helm's release
// Secrets with the chart's rbac.readSecrets off): the reference, whose part
// no target is then compared with, and each target, with every part it
// left out.
func unreadParts(detectors []Detector, refName string, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) []store.DriftUnscanned {
	var refParts []string
	byCluster := map[string][]string{}
	for _, d := range detectors {
		p, ok := partOf[d.Name()]
		if !ok {
			continue
		}
		if unread(ref, p.part) {
			what := p.what
			if p.refWhat != "" {
				what = p.refWhat
			}
			refParts = append(refParts, what)
		}
		for name, inv := range targets {
			if unread(inv, p.part) {
				byCluster[name] = append(byCluster[name], p.what)
			}
		}
	}
	var out []store.DriftUnscanned
	if len(refParts) > 0 {
		out = append(out, store.DriftUnscanned{Cluster: refName, Reason: joinWords(refParts) + " weren't compared with any target: KubeGlass may not list them in the reference cluster"})
	}
	for _, name := range slices.Sorted(maps.Keys(byCluster)) {
		out = append(out, store.DriftUnscanned{Cluster: name, Reason: joinWords(byCluster[name]) + " weren't compared: KubeGlass may not list them there"})
	}
	return out
}

// joinWords is "a", "a and b", "a, b and c".
func joinWords(words []string) string {
	switch len(words) {
	case 0:
		return ""
	case 1:
		return words[0]
	}
	return strings.Join(words[:len(words)-1], ", ") + " and " + words[len(words)-1]
}

// unscannedReason says why a target cluster wasn't scanned, from err, its
// scan's error alone: no time left (its context ended), or err.
func unscannedReason(err error) string {
	if ranOutOfTime(err) {
		return "there was no time left to scan it; run the scan again"
	}
	return err.Error()
}

// ranOutOfTime reports whether err is a scan's context ending.
func ranOutOfTime(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

// allTargetsFailed is RunScan's error when no target was scanned: every
// target's error, so errors.Is finds a context's end in any of them, not
// only in the first to fail.
func allTargetsFailed(scanErrors []error) error {
	return fmt.Errorf("all target cluster scans failed: %w", errors.Join(scanErrors...))
}

// RunAdHocScan runs a one-off drift scan without a stored policy.
func (e *Engine) RunAdHocScan(ctx context.Context, ref string, targets []string) (*store.DriftScanResult, error) {
	adHocPolicy := &store.DriftPolicy{
		Name:             "ad-hoc",
		ReferenceCluster: ref,
		TargetClusters:   targets,
		Enabled:          true,
	}
	return e.RunScan(ctx, adHocPolicy)
}

// selectDetectors returns the detectors applicable to a policy.
// Currently all detectors run for every policy; future versions
// may filter by policy resource selectors.
func (e *Engine) selectDetectors(_ *store.DriftPolicy) []Detector {
	e.mu.Lock()
	defer e.mu.Unlock()
	// Return a copy to avoid data races.
	out := make([]Detector, len(e.detectors))
	copy(out, e.detectors)
	return out
}

// summarizeFindings produces a DriftResultSummary from findings.
func summarizeFindings(findings []store.DriftFinding, clusterCount int) store.DriftResultSummary {
	s := store.DriftResultSummary{TotalClusters: clusterCount}
	resources := make(map[string]bool)
	for _, f := range findings {
		switch f.Severity {
		case SeverityCritical:
			s.Critical++
		case SeverityWarning:
			s.Warning++
		default:
			s.Info++
		}
		resources[f.Resource+"/"+f.Name] = true
	}
	s.TotalResources = len(resources)
	return s
}

// sendAlerts dispatches alert records for scan findings that exceed the info threshold.
func (e *Engine) sendAlerts(ctx context.Context, policy *store.DriftPolicy, result *store.DriftScanResult) {
	for _, f := range result.Findings {
		if f.Severity == SeverityInfo {
			continue // only alert on warning/critical
		}

		alert := store.AlertRecord{
			Timestamp: time.Now().UTC(),
			Severity:  f.Severity,
			Type:      "drift",
			Title:     fmt.Sprintf("Drift detected: %s/%s", f.Resource, f.Name),
			Message:   fmt.Sprintf("Resource %s/%s in cluster %s differs from reference %s (%d field diffs)", f.Resource, f.Name, f.TargetCluster, f.SourceCluster, len(f.Differences)),
			PolicyRef: policy.ID,
			Clusters:  []string{f.SourceCluster, f.TargetCluster},
			Resource:  f.Resource + "/" + f.Name,
		}

		if err := e.notifier.Notify(ctx, alert); err != nil {
			e.logger.Warn().Err(err).Str("resource", alert.Resource).Msg("Failed to send drift alert")
		}
	}
}
