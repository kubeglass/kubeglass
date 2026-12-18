// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Reading something in every namespace a user can, for users who may not
// list it across the cluster.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

const (
	// maxFallbackNamespaces is the most namespaces a list the user may not
	// run across the cluster is run in instead, when they named none.
	maxFallbackNamespaces = 25
	// namespaceListsAtOnce bounds the lists of one request that run at a time.
	namespaceListsAtOnce = 8
)

// errNoReadableNamespace means the user may list the resource in none of
// the namespaces asked about.
var errNoReadableNamespace = errors.New("may not list it in any namespace")

// namespacesParam reads the namespaces a request is about: "namespace" for
// one, or "namespaces", comma-separated, for several (the allowed
// namespaces from settings). None, or "all", means every namespace. It
// writes a 400 and returns false when a name isn't valid.
func namespacesParam(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	q := r.URL.Query()
	var asked []string
	if ns := q.Get("namespace"); ns != "" && ns != "all" {
		asked = []string{ns}
	} else {
		for _, ns := range strings.Split(q.Get("namespaces"), ",") {
			if ns = strings.TrimSpace(ns); ns != "" {
				asked = append(asked, ns)
			}
		}
	}
	// As many as the allowed namespaces setting holds, as search takes.
	if len(asked) > maxAllowedNamespaces {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, fmt.Sprintf("namespaces holds at most %d namespaces", maxAllowedNamespaces))
		return nil, false
	}
	for _, ns := range asked {
		if err := validateK8sNamespace(ns); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return nil, false
		}
	}
	return asked, true
}

// inEachNamespace calls list for each of namespaces, with its index, at
// most namespaceListsAtOnce at a time, and returns their errors in the
// order of namespaces.
func inEachNamespace(ctx context.Context, namespaces []string, list func(i int, namespace string) error) []error {
	errs := make([]error, len(namespaces))
	slots := make(chan struct{}, namespaceListsAtOnce)
	var wg sync.WaitGroup
	for i, ns := range namespaces {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			errs[i] = ctx.Err()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			errs[i] = list(i, ns)
		}()
	}
	wg.Wait()
	return errs
}

// accessDenied reports whether err means the user may not do it.
func accessDenied(err error) bool {
	return apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err)
}

// eachReadableNamespace calls list for each namespace asked for, or once
// for the whole cluster (namespace "") when none were. A user who may not
// list cluster-wide gets a call for every namespace they can list, or else
// for fallback (their kubeconfig context's namespace). It returns the
// namespaces where list was denied, whether the one cluster-wide call
// worked, and errNoReadableNamespace when list was denied everywhere. Any
// other error from list stops it.
func eachReadableNamespace(ctx context.Context, cs kubernetes.Interface, asked []string, fallback string, list func(namespace string) error) (skipped []string, clusterWide bool, err error) {
	if len(asked) == 0 {
		err := list(metav1.NamespaceAll)
		if err == nil {
			return nil, true, nil
		}
		if !accessDenied(err) {
			return nil, false, err
		}
		asked = visibleNamespaces(ctx, cs, fallback)
	}
	read := 0
	for _, ns := range asked {
		err := list(ns)
		if accessDenied(err) {
			skipped = append(skipped, ns)
			continue
		}
		if err != nil {
			return nil, false, err
		}
		read++
	}
	if read == 0 {
		return skipped, false, errNoReadableNamespace
	}
	return skipped, false, nil
}

// firstVisibleNamespaces are the namespaces a list is run in, one at a
// time, for a user who may not run it across the cluster: the first
// maxFallbackNamespaces they can see, the kubeconfig context's namespace
// first, as the Timeline takes them; and how many it leaves out. Every
// namespace they can see could be thousands of lists.
func firstVisibleNamespaces(ctx context.Context, cs kubernetes.Interface, contextNamespace string) ([]string, int) {
	names := timelineNamespaces(ctx, cs, contextNamespace)
	if len(names) <= maxFallbackNamespaces {
		return names, 0
	}
	return names[:maxFallbackNamespaces], len(names) - maxFallbackNamespaces
}

// visibleNamespaces are the namespaces the user can list, or fallback when
// they may not list namespaces.
func visibleNamespaces(ctx context.Context, cs kubernetes.Interface, fallback string) []string {
	list, err := cs.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		if fallback != "" {
			return []string{fallback}
		}
		return nil
	}
	names := make([]string, 0, len(list.Items))
	for _, ns := range list.Items {
		names = append(names, ns.Name)
	}
	return names
}
