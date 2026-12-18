// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"strings"
	"time"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/changes"
)

const (
	// authorSlack is how far a change may be seen outside the request that
	// made it: the watch can deliver it a moment after the answer.
	authorSlack = 5 * time.Second
	// authorScan is how many of the latest audit events are searched.
	authorScan = 2000
	// helmReleaseResource is the audit log's resource for Helm's routes.
	helmReleaseResource = "helm/releases"
)

// ChangeAuthor names who made changes through KubeGlass, from the audit
// log in ring: a successful request in the same cluster, running when the
// change was seen, that targeted the same object with a matching verb. A
// Helm release request covers the changes Helm made in its namespace, and
// an apply covers KubeGlass's own writes. Changes another tool made are
// never attributed, and without a match the user a dynamic write put in
// its field manager ("kubeglass:alice") is used.
//
// It reads the ring once per call, however many changes it is given (a
// bulk delete can ask about thousands at once), and looks requests up by
// the object they targeted.
func ChangeAuthor(ring *audit.Ring) changes.Attributor {
	return func(cluster string, list []changes.Change) []string {
		users := make([]string, len(list))
		var requests *auditIndex
		for i, c := range list {
			ours := c.Manager == "kubeglass" || strings.HasPrefix(c.Manager, "kubeglass:")
			if !ours && c.Manager != "helm" && c.Action != "deleted" {
				continue
			}
			if requests == nil {
				requests = indexRequests(ring.Recent(authorScan), cluster)
			}
			users[i] = requests.authorOf(c, ours)
		}
		return users
	}
}

// auditIndex holds the requests that a user made in one cluster and that
// succeeded, the only ones that changed anything: by the object they
// targeted, and apart those that cover many objects (Helm releases and
// applies).
type auditIndex struct {
	byObject map[string][]*audit.StoredEvent
	broad    []*audit.StoredEvent
}

func objectKey(resource, namespace, name string) string {
	return resource + "\x00" + namespace + "\x00" + name
}

func indexRequests(events []audit.StoredEvent, cluster string) *auditIndex {
	idx := &auditIndex{byObject: map[string][]*audit.StoredEvent{}}
	for i := range events {
		e := &events[i]
		if e.Result != audit.ResultSuccess || e.UserID == "" || e.Context != cluster {
			continue
		}
		if e.Resource == helmReleaseResource || e.Action == audit.ActionApplyYAML {
			idx.broad = append(idx.broad, e)
			continue
		}
		k := objectKey(e.Resource, e.Namespace, e.Name)
		idx.byObject[k] = append(idx.byObject[k], e)
	}
	return idx
}

// authorOf is the user of the request that made c (auditUser), the one
// closest in time when several could have, or else the user in c's field
// manager.
func (idx *auditIndex) authorOf(c changes.Change, ours bool) string {
	user := ""
	var gap time.Duration
	consider := func(e *audit.StoredEvent) {
		start := e.Timestamp.Add(-e.Duration - authorSlack)
		if c.Time.Before(start) || c.Time.After(e.Timestamp.Add(authorSlack)) || !madeBy(e, c, ours) {
			return
		}
		if d := e.Timestamp.Sub(c.Time).Abs(); user == "" || d < gap {
			user, gap = auditUser(e), d
		}
	}
	for _, e := range idx.byObject[objectKey(c.Resource, c.Namespace, c.Name)] {
		consider(e)
	}
	for _, e := range idx.broad {
		consider(e)
	}
	if user == "" {
		user, _ = strings.CutPrefix(c.Manager, "kubeglass:")
		if user == c.Manager {
			user = ""
		}
	}
	return user
}

// auditUser names who made the request e: the signed-in user, and for a
// change made with Act As the identity they acted as, "alice as bob", as
// the Audit log and actorName say it.
func auditUser(e *audit.StoredEvent) string {
	if e.ActAsUser != "" {
		return e.UserID + " as " + e.ActAsUser
	}
	return e.UserID
}

// madeBy reports whether the audited request e could have made change c.
// ours is whether KubeGlass's field manager made c.
func madeBy(e *audit.StoredEvent, c changes.Change, ours bool) bool {
	switch {
	case e.Resource == helmReleaseResource:
		// Helm's writes in the release's namespace; an uninstall deletes the release's objects.
		return e.Namespace == c.Namespace && (c.Manager == "helm" ||
			c.Action == "deleted" && e.Action == audit.ActionDelete && c.Release != "" && c.Release == e.Name)
	case e.Action == audit.ActionApplyYAML:
		return ours
	case e.Resource != c.Resource || e.Namespace != c.Namespace || e.Name != c.Name:
		return false
	case c.Action == "deleted":
		return e.Action == audit.ActionDelete
	default:
		return e.Action != audit.ActionDelete && ours
	}
}

// AuditedChanges returns what puts the changes KubeGlass's audit log tells
// of, that the recorder doesn't watch for, into mgr's log of the cluster
// they were made in: objects deleted (pods, Jobs, custom resources and the
// rest; a delete the recorder sees too is one change), and Helm releases
// uninstalled, each by the user who did it. Give it to Auditor.OnLog.
func AuditedChanges(mgr *changes.Manager) func(audit.StoredEvent) {
	return func(e audit.StoredEvent) {
		if c, ok := auditedChange(e); ok {
			mgr.Record(e.Context, c)
		}
	}
}

// auditedChange is the change e, an audited request, made, when it is one
// the change log takes from the audit log.
func auditedChange(e audit.StoredEvent) (changes.Change, bool) {
	if e.Result != audit.ResultSuccess || e.Action != audit.ActionDelete || e.Context == "" || e.Name == "" {
		return changes.Change{}, false
	}
	c := changes.Change{
		// The request deleted it before it answered; the end is when it was logged.
		Time: e.Timestamp.UTC(), Action: "deleted", Namespace: e.Namespace, Name: e.Name,
		User: auditUser(&e), Manager: "kubeglass",
	}
	switch {
	case e.Resource == helmReleaseResource:
		c.Group, c.Resource, c.Kind, c.Manager = changes.HelmGroup, changes.HelmResource, changes.HelmKind, "helm"
		c.NoRevert = changes.NoRevertHelm
	case e.Details["kind"] != "":
		// The object delete route names the kind it resolved.
		c.Group, c.Resource, c.Kind = e.Details["group"], e.Resource, e.Details["kind"]
	default:
		return changes.Change{}, false
	}
	return c, true
}
