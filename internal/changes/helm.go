// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"
)

// A Helm release's changes are told as changes to an object of this kind,
// one per revision. It isn't a resource the API server serves: Helm keeps
// a release in Secrets, so who may list those may see its changes (Access).
const (
	HelmGroup    = "helm.sh"
	HelmResource = "helmreleases"
	HelmKind     = "HelmRelease"
)

// HelmClients read Helm's release records: the metadata of its Secrets,
// to find the releases without reading them all, and the Secrets of one
// release, through Helm's storage driver.
type HelmClients struct {
	Metadata metadata.Interface
	Secrets  corev1client.SecretsGetter
}

// Access is the group and resource whose list permission lets someone see
// c in its namespace: c's own, or Secrets for a Helm release.
func Access(c Change) (group, resource string) {
	if c.Group == HelmGroup && c.Resource == HelmResource {
		return "", "secrets"
	}
	return c.Group, c.Resource
}

// helmRecord is one of Helm's release records, as its Secret's metadata
// tells it: which revision of which release, and when it was written.
type helmRecord struct {
	namespace, release, secret string
	version                    int
	made                       time.Time
	status                     string
	// modified is when Helm last changed the record (to mark it
	// superseded or uninstalled), from its modifiedAt label.
	modified time.Time
}

// helmKey names the Secret Helm keeps revision version of release in.
func helmKey(release string, version int) string {
	return fmt.Sprintf("sh.helm.release.v1.%s.v%d", release, version)
}

// helmReleases are the changes Helm's records tell of after since. It
// finds the revisions from the metadata of Helm's Secrets, and reads a
// record (which holds the whole chart) only for a revision it works out,
// and the one before it.
func (h *history) helmReleases(ctx context.Context) []pending {
	if h.helm == nil || h.helm.Metadata == nil || h.helm.Secrets == nil {
		return nil
	}
	type key struct{ namespace, release string }
	records := map[key]map[int]helmRecord{}
	for _, place := range h.places(HelmResource) {
		err := h.helmRecords(ctx, place, func(rec helmRecord) {
			k := key{rec.namespace, rec.release}
			if records[k] == nil {
				records[k] = map[int]helmRecord{}
			}
			records[k][rec.version] = rec
		})
		h.note(HelmResource, place, err)
	}
	read := newHelmReader(ctx, h)
	var out []pending
	for _, byVersion := range records {
		for _, rec := range byVersion {
			prev, hasPrev := byVersion[rec.version-1]
			if rec.made.After(h.since) {
				out = append(out, pending{at: rec.made, build: func() []Change {
					var before *helmRecord
					if hasPrev {
						before = &prev
					}
					return read.change(rec, before)
				}})
			}
			if rec.status == string(common.StatusUninstalled) && !rec.modified.Before(h.since) {
				at := rec.modified
				if at.IsZero() {
					at = rec.made
				}
				out = append(out, pending{at: at, build: func() []Change { return read.uninstall(rec) }})
			}
		}
	}
	return out
}

// helmRecords calls fn with each of Helm's release records in namespace
// ("" for all of them), from its Secret's metadata, a page at a time.
func (h *history) helmRecords(ctx context.Context, namespace string, fn func(helmRecord)) error {
	opts := metav1.ListOptions{LabelSelector: "owner=helm", Limit: historyPage}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		lctx, cancel := context.WithTimeout(ctx, listTimeout)
		page, err := h.helm.Metadata.Resource(gvrSecrets).Namespace(namespace).List(lctx, opts)
		cancel()
		if err != nil {
			if ctx.Err() == nil && !apierrors.IsForbidden(err) {
				h.logger.Debug().Err(err).Str("namespace", namespace).Msg("Couldn't read Helm's release records")
			}
			return err
		}
		for _, s := range page.Items {
			version, err := strconv.Atoi(s.Labels["version"])
			if s.Labels["name"] == "" || err != nil {
				continue
			}
			rec := helmRecord{namespace: s.Namespace, release: s.Labels["name"], secret: s.Name, version: version, made: s.CreationTimestamp.UTC(), status: s.Labels["status"]}
			if n, err := strconv.ParseInt(s.Labels["modifiedAt"], 10, 64); err == nil {
				rec.modified = time.Unix(n, 0).UTC()
			}
			fn(rec)
		}
		if opts.Continue = page.Continue; opts.Continue == "" {
			return nil
		}
	}
}

// helmVersion is the change revision version of release made, read when
// Helm wrote its record while the recorder runs.
func (h *history) helmVersion(ctx context.Context, namespace, release string, version int) []Change {
	if h.helm == nil || h.helm.Secrets == nil {
		return nil
	}
	read := newHelmReader(ctx, h)
	rec := helmRecord{namespace: namespace, release: release, secret: helmKey(release, version), version: version}
	prev := helmRecord{namespace: namespace, release: release, secret: helmKey(release, version-1), version: version - 1}
	var before *helmRecord
	if version > 1 {
		before = &prev
	}
	out := read.change(rec, before)
	if rev := read.get(rec); rev != nil && rev.status == common.StatusUninstalled {
		out = append(out, read.uninstall(rec)...)
	}
	return out
}

// helmRevision is what a change needs of one of Helm's release records:
// the record itself holds the whole chart, so it isn't kept.
type helmRevision struct {
	version     int
	deployed    time.Time
	deleted     time.Time
	status      common.Status
	description string
	rollback    int
	chart       string
	// values are the values given to it, flattened, as digests: which
	// changed is what a change says, never what they were.
	values map[string]string
}

// helmReader reads release records for one history read, each once.
type helmReader struct {
	ctx  context.Context
	h    *history
	seen map[string]*helmRevision // by namespace/secret; nil when it couldn't be read
}

func newHelmReader(ctx context.Context, h *history) *helmReader {
	return &helmReader{ctx: ctx, h: h, seen: map[string]*helmRevision{}}
}

// get reads rec, or nil when it is gone or couldn't be read.
func (r *helmReader) get(rec helmRecord) *helmRevision {
	key := rec.namespace + "/" + rec.secret
	if rev, ok := r.seen[key]; ok {
		return rev
	}
	if r.ctx.Err() != nil {
		return nil
	}
	found, err := driver.NewSecrets(r.h.helm.Secrets.Secrets(rec.namespace)).Get(rec.secret)
	var rev *helmRevision
	if rel, ok := found.(*rv1.Release); err == nil && ok && rel != nil && rel.Info != nil {
		rev = summarize(rel)
	} else if err != nil && !errors.Is(err, driver.ErrReleaseNotFound) {
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			r.h.note(HelmResource, r.h.placeOf(HelmResource, rec.namespace), err)
		}
		r.h.logger.Debug().Err(err).Str("namespace", rec.namespace).Str("release", rec.release).Msg("Couldn't read a Helm release's record")
	}
	r.seen[key] = rev
	return rev
}

// rolledBackTo reads "Rollback to 3", Helm's description of a rollback:
// releases rolled back by Helm 3 don't have the revision on its own.
var rolledBackTo = regexp.MustCompile(`^Rollback to (\d+)$`)

func summarize(rel *rv1.Release) *helmRevision {
	values := map[string]string{}
	if len(rel.Config) > 0 {
		flat := map[string]string{}
		flatten("values", rel.Config, flat)
		for p, v := range flat {
			values[p] = digest(v)
		}
	}
	rollback := rel.Info.RollbackRevision
	if m := rolledBackTo.FindStringSubmatch(rel.Info.Description); rollback == 0 && m != nil {
		rollback, _ = strconv.Atoi(m[1])
	}
	return &helmRevision{
		version: rel.Version, deployed: rel.Info.LastDeployed.UTC(), deleted: rel.Info.Deleted.UTC(),
		status: rel.Info.Status, description: rel.Info.Description, rollback: rollback,
		chart: chartName(rel), values: values,
	}
}

func (r *helmReader) base(rec helmRecord, rev *helmRevision) Change {
	return Change{
		Group: HelmGroup, Resource: HelmResource, Kind: HelmKind, Namespace: rec.namespace, Name: rec.release,
		Manager: "helm", Source: SourceHelm, Revision: int64(rev.version), NoRevert: NoRevertHelm,
	}
}

// change is what revision rec of a release changed from before, the
// record of the revision before it (nil for none).
func (r *helmReader) change(rec helmRecord, before *helmRecord) []Change {
	rev := r.get(rec)
	if rev == nil || rev.deployed.IsZero() || !rev.deployed.After(r.h.since) {
		return nil
	}
	c := r.base(rec, rev)
	c.Time, c.Action = rev.deployed, "updated"
	var prev *helmRevision
	if before != nil {
		prev = r.get(*before)
	}
	switch {
	case rev.version == 1:
		c.Action = "created"
	case prev == nil:
		// The revisions before it were pruned (helm --history-max).
		c.FieldsUnknown = true
	default:
		c.Fields, c.Truncated = helmDiff(prev, rev)
	}
	if rev.rollback != 0 || rev.status == common.StatusFailed {
		c.Cause = rev.description
	}
	c.RollbackTo = int64(rev.rollback)
	return []Change{c}
}

// uninstall is the change helm uninstall --keep-history made to rec, the
// release's last revision.
func (r *helmReader) uninstall(rec helmRecord) []Change {
	rev := r.get(rec)
	if rev == nil || rev.status != common.StatusUninstalled || rev.deleted.IsZero() || !rev.deleted.After(r.h.since) {
		return nil
	}
	c := r.base(rec, rev)
	c.Time, c.Action = rev.deleted, "deleted"
	return []Change{c}
}

// chartName is a release's chart as Helm names it: podinfo-6.7.0.
func chartName(rel *rv1.Release) string {
	if rel.Chart == nil || rel.Chart.Metadata == nil {
		return ""
	}
	return rel.Chart.Metadata.Name + "-" + rel.Chart.Metadata.Version
}

// helmDiff is what changed from one revision of a release to the next:
// its chart, and which of the values given to it, under "values". Values
// hold passwords and tokens as often as anything (--set
// db.password=…), so like a Secret's they are named, never kept.
func helmDiff(prev, cur *helmRevision) ([]FieldChange, bool) {
	var fields []FieldChange
	if prev.chart != cur.chart {
		fields = append(fields, FieldChange{Path: "chart", Old: prev.chart, New: cur.chart})
	}
	var paths []string
	for p, v := range cur.values {
		if prev.values[p] != v {
			paths = append(paths, p)
		}
	}
	for p := range prev.values {
		if _, ok := cur.values[p]; !ok {
			paths = append(paths, p)
		}
	}
	slices.Sort(paths)
	for _, p := range paths {
		if len(fields) == maxFields {
			return fields, true
		}
		fields = append(fields, FieldChange{Path: p})
	}
	return fields, false
}
