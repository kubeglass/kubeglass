// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Clients are the Kubernetes clients for one cluster context, acting as one
// user. Requests use them so that the API server applies that user's RBAC
// and the request reaches the cluster the user's session has selected.
type Clients struct {
	// Context is the kubeconfig context these clients talk to.
	Context string
	// User is the impersonated user, or "" when KubeGlass acts as itself
	// (local mode).
	User string
	// Groups are the impersonated groups, sorted.
	Groups []string
	// ActAs is set when the clients act as the identity the signed-in user
	// chose with Act As (ClientsActingAs), which may be the user's own name
	// with other groups.
	ActAs bool

	Clientset kubernetes.Interface
	Dynamic   dynamic.Interface
	// Stream has no client-side timeout, for logs, watches and exec.
	Stream kubernetes.Interface
	// Config is the REST config the clients were built from, with
	// impersonation applied. Use it for SPDY (exec, port-forward).
	Config *rest.Config

	// tokenHash is set for clients that send a person's own token: the
	// API server knows them by the token, not by User and Groups.
	tokenHash string

	// id is the clientsets' number (ID); baseID is that of the clients
	// these were built from (BaseID).
	id, baseID uint64
}

// lastClientsID numbers the clientsets KubeGlass builds (nextClientsID).
var lastClientsID atomic.Uint64

// nextClientsID is a number no clients have had: unlike a clientset's or a
// config's address, which Go gives to a new one once the old is freed, it
// is never used again.
func nextClientsID() uint64 { return lastClientsID.Add(1) }

// ID tells clients apart in data cached per clients. Clients have the same
// ID only when they have the same clientsets, built from the same config;
// a clientset built since, even at a freed one's address, has another. It
// is 0 for clients put together by hand, as tests do, which caches should
// leave out.
func (c *Clients) ID() uint64 { return c.id }

// BaseID is the ID of KubeGlass's own clients for the context these were
// built from: their own for those, the base clients' for impersonated and
// token clients, which are rebuilt every userClientsTTL with the same
// credentials. Data kept per credentials, as informers, is keyed by it.
func (c *Clients) BaseID() uint64 { return c.baseID }

// Identity names who the clients act as, for keying data cached per user.
// It is "" when KubeGlass acts as itself. Clients that send a person's
// token are named after the token too, so two tokens never share cached
// data, even when one acts as the other's user.
func (c *Clients) Identity() string {
	if c.tokenHash != "" {
		return "token:" + c.tokenHash + "\x00" + c.User + "\x00" + strings.Join(c.Groups, "\x00")
	}
	if c.User == "" {
		return ""
	}
	return c.User + "\x00" + strings.Join(c.Groups, "\x00")
}

// IsLocalUser reports whether a request runs as KubeGlass itself rather
// than as an impersonated user: auth is off ("local-user") or unknown.
func IsLocalUser(user string) bool {
	return user == "" || user == "local-user"
}

// userClientsTTL bounds how long impersonated clients are reused.
const userClientsTTL = 10 * time.Minute

// userClients caches impersonated clients per context and identity.
var userClients = util.NewTTLCache[*Clients](userClientsTTL, 1000)

// ClientsFor returns clients for contextName ("" means the current context)
// acting as user. In local mode (IsLocalUser) they are the shared clients.
func (km *KubeManager) ClientsFor(contextName, user string, groups []string) (*Clients, error) {
	base, err := km.contextClients(contextName)
	if err != nil {
		return nil, err
	}
	if IsLocalUser(user) {
		return base, nil
	}

	sorted := slices.Clone(groups)
	slices.Sort(sorted)
	// By the base clients' ID, not their config's address, which a new
	// config can have once the old one is freed.
	key := fmt.Sprintf("%s\x00%d\x00%s\x00%s", base.Context, base.ID(), user, strings.Join(sorted, "\x00"))
	if c, ok := userClients.Get(key); ok && base.ID() != 0 {
		return c, nil
	}

	cfg := rest.CopyConfig(base.Config)
	cfg.Impersonate = rest.ImpersonationConfig{UserName: user, Groups: groups}
	c, err := newClients(base.Context, cfg)
	if err != nil {
		return nil, fmt.Errorf("clients for user %q: %w", user, err)
	}
	c.User = user
	c.Groups = sorted
	c.baseID = base.ID()
	if base.ID() != 0 {
		userClients.Set(key, c)
	}
	return c, nil
}

// contextClients returns KubeGlass's own clients for a context.
func (km *KubeManager) contextClients(contextName string) (*Clients, error) {
	km.mu.RLock()
	current := km.currentContext
	if contextName == "" || contextName == current {
		c := &Clients{
			Context:   current,
			Clientset: km.clientset,
			Dynamic:   km.dynamicClient,
			Stream:    km.streamClientset,
			Config:    km.restConfig,
			id:        km.currentClientsID(),
		}
		c.baseID = c.id
		km.mu.RUnlock()
		return c, nil
	}
	km.mu.RUnlock()

	cc, err := km.GetClusterClient(contextName)
	if err != nil {
		return nil, err
	}
	stream, err := streamClientsetFor(cc.id, cc.RESTConfig)
	if err != nil {
		return nil, err
	}
	return &Clients{
		Context:   contextName,
		Clientset: cc.Clientset,
		Dynamic:   cc.DynamicClient,
		Stream:    stream,
		Config:    cc.RESTConfig,
		id:        cc.id,
		baseID:    cc.id,
	}, nil
}

// streamClients caches stream clientsets for registry contexts, keyed by
// the ID of the cluster client whose REST config they were built from.
var streamClients = util.NewTTLCache[kubernetes.Interface](userClientsTTL, 100)

// streamClientsetFor is the stream clientset for cfg, the REST config of
// the cluster client with ID id; with id 0 (a test's cluster client) one
// is built each time.
func streamClientsetFor(id uint64, cfg *rest.Config) (kubernetes.Interface, error) {
	key := fmt.Sprint(id)
	if cs, ok := streamClients.Get(key); ok && id != 0 {
		return cs, nil
	}
	sc := rest.CopyConfig(cfg)
	sc.Timeout = 0
	cs, err := kubernetes.NewForConfig(sc)
	if err != nil {
		return nil, err
	}
	if id != 0 {
		streamClients.Set(key, cs)
	}
	return cs, nil
}

func newClients(contextName string, cfg *rest.Config) (*Clients, error) {
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	streamCfg := rest.CopyConfig(cfg)
	streamCfg.Timeout = 0
	stream, err := kubernetes.NewForConfig(streamCfg)
	if err != nil {
		return nil, err
	}
	return &Clients{Context: contextName, Clientset: cs, Dynamic: dyn, Stream: stream, Config: cfg, id: nextClientsID()}, nil
}

type clientsKey struct{}

// WithClients returns a context carrying c.
func WithClients(ctx context.Context, c *Clients) context.Context {
	return context.WithValue(ctx, clientsKey{}, c)
}

// ClientsFrom returns the clients stored by WithClients, or nil.
func ClientsFrom(ctx context.Context) *Clients {
	c, _ := ctx.Value(clientsKey{}).(*Clients)
	return c
}

// Request returns the clients for a request context: the ones the API
// middleware stored, or KubeGlass's own clients for the current context
// when there are none (background work, tests).
func (km *KubeManager) Request(ctx context.Context) *Clients {
	if c := ClientsFrom(ctx); c != nil {
		return c
	}
	c, _ := km.contextClients("")
	return c
}
