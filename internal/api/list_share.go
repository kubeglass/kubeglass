// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// The lists a per-namespace request reads from the API server, shared
// with the requests beside it for the same identity.

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

const (
	// listShareTTL is how long a list a per-namespace request read answers
	// the same list for the same identity: about the first load of a page,
	// whose lists ask for each namespace at about the same time.
	listShareTTL = 5 * time.Second
	// maxSharedLists bounds the lists kept: 100 namespaces × a dozen kinds
	// for several users.
	maxSharedLists = 5000
	// sharedListTimeout bounds a shared list that the request which started
	// it no longer waits for.
	sharedListTimeout = 30 * time.Second
	// listEpochTTL keeps an identity's epoch longer than any list kept under
	// the epoch before it (listEpochs).
	listEpochTTL = sharedListTimeout + listShareTTL + 5*time.Second
)

// apiList is a list as the API server answered it, every page read.
type apiList struct {
	items           []unstructured.Unstructured
	resourceVersion string
	// complete is false when the list had more than maxObjectPages pages.
	complete bool
}

// copied is l with items of its own, for a caller that changes them.
func (l *apiList) copied() *apiList {
	out := &apiList{items: make([]unstructured.Unstructured, len(l.items)), resourceVersion: l.resourceVersion, complete: l.complete}
	for i := range l.items {
		l.items[i].DeepCopyInto(&out.items[i])
	}
	return out
}

// listAllPages lists gvr in namespace ("" for every namespace) from the API
// server as clients, every page of it up to maxObjectPages. Items come
// with their kind and API version, which a list may leave out.
func listAllPages(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource, namespace string, opts metav1.ListOptions) (*apiList, error) {
	out := &apiList{}
	for page := 0; page < maxObjectPages; page++ {
		var list *unstructured.UnstructuredList
		var err error
		if namespace != "" {
			list, err = clients.Dynamic.Resource(gvr).Namespace(namespace).List(ctx, opts)
		} else {
			list, err = clients.Dynamic.Resource(gvr).List(ctx, opts)
		}
		if err != nil {
			return nil, err
		}
		itemKind := strings.TrimSuffix(list.GetKind(), "List")
		for i := range list.Items {
			u := &list.Items[i]
			if u.GetKind() == "" && itemKind != "" {
				u.SetKind(itemKind)
			}
			if u.GetAPIVersion() == "" {
				u.SetAPIVersion(gvr.GroupVersion().String())
			}
		}
		out.items = append(out.items, list.Items...)
		// Every page of a list is at the first page's resource version.
		out.resourceVersion = list.GetResourceVersion()
		if opts.Continue = list.GetContinue(); opts.Continue == "" {
			out.complete = true
			break
		}
	}
	return out, nil
}

type sharedListsKey struct{}

// withSharedLists marks ctx as a per-namespace request's, whose lists from
// the API server are shared (listFromAPIServer).
func withSharedLists(ctx context.Context) context.Context {
	return context.WithValue(ctx, sharedListsKey{}, true)
}

func sharesLists(ctx context.Context) bool {
	shared, _ := ctx.Value(sharedListsKey{}).(bool)
	return shared
}

// sharedList is a list's answer as kept: the list, or the API server's
// refusal.
type sharedList struct {
	list *apiList
	err  error
}

var (
	// sharedLists drops expired lists as it keeps new ones (searchCache):
	// util.TTLCache alone dropped them only once it held maxSharedLists,
	// so whole namespaces' lists stayed in memory long after they could
	// answer.
	sharedLists     = newSearchCache[sharedList](listShareTTL, maxSharedLists)
	sharedListCalls singleflight.Group
	// listEpochs holds, by identity (listIdentity), the number its lists are
	// kept under, which a change it makes moves on (forgetSharedLists). The
	// numbers come from lastListEpoch, and an identity's outlives every list
	// kept under the one before it: a list read when the change began is
	// kept up to sharedListTimeout later, for listShareTTL. With the lists'
	// own TTL, the number went back to 0 after 5 seconds, and such a list,
	// from before the change, answered again.
	listEpochs    = newSearchCache[uint64](listEpochTTL, 10_000)
	lastListEpoch atomic.Uint64
)

// listIdentity names the cluster credentials and identity clients list
// as: what the API server answers by.
func listIdentity(clients *k8s.Clients) string {
	return fmt.Sprintf("%d\x00%s", clients.BaseID(), clients.Identity())
}

// forgetSharedLists drops what was kept for clients' identity, after it
// made a change: its next lists show it.
func forgetSharedLists(clients *k8s.Clients) {
	if clients == nil || clients.BaseID() == 0 {
		return
	}
	listEpochs.Set(listIdentity(clients), lastListEpoch.Add(1))
}

// listFromAPIServer lists gvr in namespace from the API server as clients,
// as listAllPages does. For a per-namespace request (withSharedLists) the
// same list for the same identity is read once: the Overview of a user
// limited to many namespaces asks for each namespace's Problems, which
// lists a dozen kinds there, and for Deployments, StatefulSets and pods
// there, which Problems lists too, at about the same moment. A list
// already being read is waited for, and its answer, or the API server's
// refusal, answers the same list for listShareTTL. Each identity has its
// own, and a change it makes forgets them; clients put together by hand
// (no BaseID) share nothing, nor do Secrets, whose values aren't kept.
// The items are the caller's to change.
func listFromAPIServer(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource, namespace string, opts metav1.ListOptions) (*apiList, error) {
	if !sharesLists(ctx) || clients == nil || clients.BaseID() == 0 || isSecretResource(gvr.Group, gvr.Resource) {
		return listAllPages(ctx, clients, gvr, namespace, opts)
	}
	who := listIdentity(clients)
	epoch, _ := listEpochs.Get(who)
	key := fmt.Sprintf("%s\x00%d\x00%s\x00%s\x00%s\x00%s\x00%d", who, epoch, gvr, namespace, opts.LabelSelector, opts.FieldSelector, opts.Limit)
	if kept, ok := sharedLists.Get(key); ok {
		return keptAnswer(kept)
	}
	answer := sharedListCalls.DoChan(key, func() (any, error) {
		// Kept by a call that ended after the look above.
		if kept, ok := sharedLists.Get(key); ok {
			return kept, nil
		}
		// Others may wait for it after this request is gone.
		until := time.Now().Add(sharedListTimeout)
		if d, ok := ctx.Deadline(); ok && d.Before(until) {
			until = d
		}
		lctx, cancel := context.WithDeadline(context.WithoutCancel(ctx), until)
		defer cancel()
		list, err := listAllPages(lctx, clients, gvr, namespace, opts)
		if err == nil || apierrors.IsForbidden(err) || apierrors.IsNotFound(err) {
			sharedLists.Set(key, sharedList{list: list, err: err})
		}
		return sharedList{list: list, err: err}, nil
	})
	select {
	case res := <-answer:
		return keptAnswer(res.Val.(sharedList))
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// keptAnswer is a kept list's answer, with items of the caller's own.
func keptAnswer(kept sharedList) (*apiList, error) {
	if kept.err != nil {
		return nil, kept.err
	}
	return kept.list.copied(), nil
}
