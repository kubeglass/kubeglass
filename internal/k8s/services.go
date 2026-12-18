// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// ServiceQuery describes how to recognize an in-cluster service such as
// Prometheus or Alertmanager.
type ServiceQuery struct {
	// Selectors are label selectors tried in order, for example
	// "app.kubernetes.io/name=alertmanager".
	Selectors []string
	// PortNames are preferred port names, for example "http-web".
	PortNames []string
	// DefaultPort is used when no port has a preferred name.
	DefaultPort int32
}

// Well-known queries for the monitoring services KubeGlass integrates with.
// They cover kube-prometheus-stack, the prometheus-operator and the
// prometheus-community charts.
var (
	PrometheusQuery = ServiceQuery{
		Selectors:   []string{"app.kubernetes.io/name=prometheus", "operated-prometheus=true", "app=prometheus"},
		PortNames:   []string{"http-web", "web", "http"},
		DefaultPort: 9090,
	}
	AlertmanagerQuery = ServiceQuery{
		Selectors:   []string{"app.kubernetes.io/name=alertmanager", "operated-alertmanager=true", "app=alertmanager"},
		PortNames:   []string{"http-web", "web", "http"},
		DefaultPort: 9093,
	}
)

// ServiceRef identifies a service port.
type ServiceRef struct {
	Namespace string
	Name      string
	Port      string
}

func (s ServiceRef) String() string {
	return s.Namespace + "/" + s.Name + ":" + s.Port
}

// FindService returns the first service in any namespace that matches q. It
// returns false when there is none. Results are sorted by namespace and name
// so the choice is stable.
func FindService(ctx context.Context, cs kubernetes.Interface, q ServiceQuery) (ServiceRef, bool, error) {
	for _, selector := range q.Selectors {
		list, err := cs.CoreV1().Services("").List(ctx, metav1.ListOptions{LabelSelector: selector})
		if err != nil {
			return ServiceRef{}, false, fmt.Errorf("listing services with %q: %w", selector, err)
		}
		services := list.Items
		slices.SortFunc(services, func(a, b corev1.Service) int {
			return strings.Compare(a.Namespace+"/"+a.Name, b.Namespace+"/"+b.Name)
		})
		for _, svc := range services {
			if port, ok := pickPort(svc.Spec.Ports, q); ok {
				return ServiceRef{Namespace: svc.Namespace, Name: svc.Name, Port: port}, true, nil
			}
		}
	}
	return ServiceRef{}, false, nil
}

func pickPort(ports []corev1.ServicePort, q ServiceQuery) (string, bool) {
	for _, name := range q.PortNames {
		for _, p := range ports {
			if p.Name == name {
				return name, true
			}
		}
	}
	for _, p := range ports {
		if p.Port == q.DefaultPort {
			return strconv.Itoa(int(p.Port)), true
		}
	}
	return "", false
}

// ServiceProxy returns the base URL of svc through the API server's service
// proxy and an HTTP client authenticated with cfg. This reaches the service
// the same way whether KubeGlass runs in the cluster or on a laptop.
func ServiceProxy(cfg *rest.Config, svc ServiceRef, timeout time.Duration) (string, *http.Client, error) {
	// The timeout goes on a copy of the config, not on the client: for a
	// config with no TLS, credentials, user agent or timeout, client-go
	// returns http.DefaultClient itself, which the whole process shares.
	withTimeout := rest.CopyConfig(cfg)
	withTimeout.Timeout = timeout
	client, err := rest.HTTPClientFor(withTimeout)
	if err != nil {
		return "", nil, fmt.Errorf("building API server client: %w", err)
	}
	base := fmt.Sprintf("%s/api/v1/namespaces/%s/services/%s:%s/proxy",
		strings.TrimRight(cfg.Host, "/"), svc.Namespace, svc.Name, svc.Port)
	return base, client, nil
}

// Endpoint is an HTTP service KubeGlass talks to, such as Alertmanager.
type Endpoint struct {
	BaseURL string
	Client  *http.Client
	// Service is set when the endpoint was found in the cluster. It is nil
	// for a URL the operator configured.
	Service *ServiceRef
}

// As returns the endpoint reached with cfg's identity instead of the one it
// was found with: through the service proxy with cfg's credentials (and
// impersonation), so the API server decides whether that identity may get,
// create or delete services/proxy on the service. Only an endpoint found
// in the cluster can be; a configured URL has no service to go through.
func (e *Endpoint) As(cfg *rest.Config) (*Endpoint, error) {
	if e.Service == nil {
		return nil, fmt.Errorf("%s is not a service in the cluster", e.BaseURL)
	}
	base, client, err := ServiceProxy(cfg, *e.Service, e.Client.Timeout)
	if err != nil {
		return nil, err
	}
	return &Endpoint{BaseURL: base, Client: client, Service: e.Service}, nil
}

// ServiceLocator finds a service in the current cluster with FindService and
// remembers the answer for a minute, including "not found". The cache is
// dropped when the active kube context changes.
type ServiceLocator struct {
	km      *KubeManager
	query   ServiceQuery
	ttl     time.Duration
	timeout time.Duration

	mu       sync.Mutex
	context  string
	expires  time.Time
	endpoint *Endpoint
}

// NewServiceLocator creates a locator for q. timeout applies to requests
// made with the endpoint's HTTP client.
func NewServiceLocator(km *KubeManager, q ServiceQuery, timeout time.Duration) *ServiceLocator {
	return &ServiceLocator{km: km, query: q, ttl: time.Minute, timeout: timeout}
}

// Locate returns the service in the current cluster, or nil if there is none.
func (l *ServiceLocator) Locate(ctx context.Context) (*Endpoint, error) {
	l.mu.Lock()
	defer l.mu.Unlock()

	current := l.km.CurrentContext()
	if current == l.context && time.Now().Before(l.expires) {
		return l.endpoint, nil
	}

	ref, ok, err := FindService(ctx, l.km.Clientset(), l.query)
	if err != nil {
		return nil, err
	}
	var endpoint *Endpoint
	if ok {
		base, client, err := ServiceProxy(l.km.RESTConfig(), ref, l.timeout)
		if err != nil {
			return nil, err
		}
		endpoint = &Endpoint{BaseURL: base, Client: client, Service: &ref}
	}
	l.context, l.expires, l.endpoint = current, time.Now().Add(l.ttl), endpoint
	return endpoint, nil
}
