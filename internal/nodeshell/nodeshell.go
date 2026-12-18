// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package nodeshell keeps track of the pods KubeGlass starts for node
// shells. A node shell is a privileged pod on the node whose only process
// sleeps; each terminal on it execs Command, a login shell in the node's
// namespaces. The Tracker deletes the pod a little after its last terminal
// closes, or when it was never used, so a privileged pod doesn't stay on
// the node for its whole deadline.
package nodeshell

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Labels on a node shell pod.
const (
	// LabelApp names every node shell pod: app.kubernetes.io/name=AppName.
	LabelApp = "app.kubernetes.io/name"
	AppName  = "kubeglass-node-shell"
	// LabelNodeShell marks it as one: kubeglass.io/node-shell=true.
	LabelNodeShell = "kubeglass.io/node-shell"
	// LabelInstance names the KubeGlass that made it (InstanceID), so one
	// KubeGlass cleans up only its own.
	LabelInstance = "kubeglass.io/instance"
)

// PodPrefix starts the name of every node shell pod.
const PodPrefix = "kubeglass-node-shell-"

// Command is what a terminal on a node shell pod runs: a login shell in
// the namespaces of the node's first process, bash when the node has it
// and sh otherwise. (`exec bash -l || exec sh -l` wouldn't fall back: a
// failed exec ends a non-interactive sh.)
var Command = []string{
	"nsenter", "--target", "1", "--mount", "--uts", "--ipc", "--net", "--pid", "--",
	"sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi",
}

// Allowed asks the API server, with the user's clients, whether they may
// do what attrs say: a SelfSubjectAccessReview. It is false when the review
// fails.
func Allowed(ctx context.Context, cs kubernetes.Interface, attrs authorizationv1.ResourceAttributes) bool {
	review := &authorizationv1.SelfSubjectAccessReview{Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &attrs}}
	res, err := cs.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, review, metav1.CreateOptions{})
	return err == nil && res.Status.Allowed
}

// OnNode is what a node shell on node takes: create on nodes/proxy for it.
func OnNode(node string) authorizationv1.ResourceAttributes {
	return authorizationv1.ResourceAttributes{Verb: "create", Resource: "nodes", Subresource: "proxy", Name: node}
}

// Exec is what a terminal on pod takes: create on pods/exec for it.
func Exec(namespace, pod string) authorizationv1.ResourceAttributes {
	return authorizationv1.ResourceAttributes{Verb: "create", Resource: "pods", Subresource: "exec", Namespace: namespace, Name: pod}
}

// IsNodeShell reports whether a pod with these labels is a node shell.
func IsNodeShell(labels map[string]string) bool {
	return labels[LabelNodeShell] == "true"
}

// Key names a pod in a cluster (a kubeconfig context).
type Key struct {
	Cluster, Namespace, Name string
}

// Tunables, variables so tests can shorten them.
var (
	// Grace is how long a pod stays after its last terminal closes, so a
	// terminal that reconnects after a network drop finds it.
	Grace = time.Minute
	// StartGrace is how long a new pod waits for its first terminal: its
	// image may have to be pulled first.
	StartGrace = 5 * time.Minute
	// removeTimeout bounds one deletion.
	removeTimeout = 30 * time.Second
)

// Tracker deletes the node shell pods this KubeGlass made once no terminal
// uses them. It is safe for concurrent use; the zero value isn't usable,
// but a nil *Tracker tracks nothing.
type Tracker struct {
	logger zerolog.Logger

	mu   sync.Mutex
	pods map[Key]*tracked
}

type tracked struct {
	created  time.Time
	sessions int
	// timer deletes the pod when no terminal opens in time.
	timer  *time.Timer
	remove func(context.Context) error
}

// NewTracker returns an empty tracker.
func NewTracker(logger zerolog.Logger) *Tracker {
	return &Tracker{logger: logger, pods: map[Key]*tracked{}}
}

// Created starts tracking a pod made for a node shell; remove deletes it,
// as the user who made it. Until a terminal opens on it, it waits
// StartGrace.
func (t *Tracker) Created(k Key, remove func(context.Context) error) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if old := t.pods[k]; old != nil {
		old.timer.Stop()
	}
	p := &tracked{created: time.Now(), remove: remove}
	t.pods[k] = p
	p.timer = time.AfterFunc(StartGrace, func() { t.expire(k, p) })
}

// Known reports whether k is a pod the tracker keeps.
func (t *Tracker) Known(k Key) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.pods[k] != nil
}

// Open notes a terminal on k's pod, when the tracker keeps it, and returns
// what to call when the terminal closes. After the last closes, the pod
// goes after Grace unless another opens, and not within StartGrace of
// being made: while its image is pulled, the terminals that try it close
// at once.
func (t *Tracker) Open(k Key) (closed func()) {
	if t == nil {
		return func() {}
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	p := t.pods[k]
	if p == nil {
		return func() {}
	}
	p.sessions++
	p.timer.Stop()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			defer t.mu.Unlock()
			if p.sessions--; p.sessions == 0 && t.pods[k] == p {
				wait := max(Grace, time.Until(p.created.Add(StartGrace)))
				p.timer = time.AfterFunc(wait, func() { t.expire(k, p) })
			}
		})
	}
}

// Forget stops tracking k's pod, which is gone.
func (t *Tracker) Forget(k Key) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if p := t.pods[k]; p != nil {
		p.timer.Stop()
		delete(t.pods, k)
	}
}

// expire deletes p, k's pod, unless a terminal opened on it meanwhile.
func (t *Tracker) expire(k Key, p *tracked) {
	t.mu.Lock()
	if p.sessions > 0 || t.pods[k] != p {
		t.mu.Unlock()
		return
	}
	delete(t.pods, k)
	t.mu.Unlock()
	util.SafeGoNamed("node-shell-remove", func() { t.removeNow(k, p) })
}

func (t *Tracker) removeNow(k Key, p *tracked) {
	ctx, cancel := context.WithTimeout(context.Background(), removeTimeout)
	defer cancel()
	if err := p.remove(ctx); err != nil {
		t.logger.Warn().Err(err).Str("pod", k.Name).Str("namespace", k.Namespace).Str("context", k.Cluster).Msg("Couldn't delete the node shell pod")
		return
	}
	t.logger.Info().Str("pod", k.Name).Str("namespace", k.Namespace).Str("context", k.Cluster).Msg("Deleted the node shell pod nobody uses")
}

// Close deletes every pod the tracker keeps, within ctx, as KubeGlass
// stops: the sessions on them end with it.
func (t *Tracker) Close(ctx context.Context) {
	if t == nil {
		return
	}
	t.mu.Lock()
	pods := t.pods
	t.pods = map[Key]*tracked{}
	t.mu.Unlock()
	var wg sync.WaitGroup
	for k, p := range pods {
		p.timer.Stop()
		wg.Add(1)
		util.SafeGoNamed("node-shell-remove", func() {
			defer wg.Done()
			if err := p.remove(ctx); err != nil {
				t.logger.Warn().Err(err).Str("pod", k.Name).Str("namespace", k.Namespace).Msg("Couldn't delete the node shell pod")
			}
		})
	}
	wg.Wait()
}

// instanceFile keeps the instance ID in the data directory.
const instanceFile = "instance-id"

// instanceEnv gives the instance ID where the data directory doesn't last,
// as in the Helm chart, which sets one per release.
const instanceEnv = "KUBEGLASS_INSTANCE_ID"

// InstanceID names this KubeGlass among others that use the same cluster:
// KUBEGLASS_INSTANCE_ID when it is 16 hex digits, else an ID kept in
// dataDir, made the first time, so it stays across restarts. Without a data
// directory it can write, it is a new one each start.
func InstanceID(dataDir string) string {
	if id := strings.TrimSpace(os.Getenv(instanceEnv)); validID(id) {
		return id
	}
	if dataDir != "" {
		path := filepath.Join(dataDir, instanceFile)
		if b, err := os.ReadFile(path); err == nil { //nolint:gosec // G304: a file of its own in the configured data directory
			if id := strings.TrimSpace(string(b)); validID(id) {
				return id
			}
		}
		id := newID()
		// One it can't keep is still this start's.
		_ = os.WriteFile(path, []byte(id+"\n"), 0o600)
		return id
	}
	return newID()
}

// validID reports whether id can be a label value and is one newID made.
func validID(id string) bool {
	if len(id) != 16 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b) // never fails
	return hex.EncodeToString(b)
}
