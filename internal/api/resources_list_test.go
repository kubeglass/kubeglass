// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	storagev1 "k8s.io/api/storage/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Pure function tests

// Secrets from the list cache are shared with the informer and with every
// other list. Listing them at once must not write into their maps (run with
// -race; without it the runtime may stop with "concurrent map writes").
func TestListSecrets_FromCacheConcurrently(t *testing.T) {
	t.Parallel()
	lastApplied := `{"apiVersion":"v1","kind":"Secret","metadata":{"name":"db-creds","namespace":"default"},"data":{"password":"c2VjcmV0"}}`
	_, router := testAPIRouter(t, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "db-creds", Namespace: "default", Annotations: map[string]string{k8s.LastAppliedAnnotation: lastApplied}},
		Data:       map[string][]byte{"password": []byte("secret")},
	})
	// Warm the cache, so every request below reads the same cached object.
	requireStatus(t, apiGet(t, router, "/api/v1/objects/_core/v1/secrets?namespace=default"), http.StatusOK)

	var wg sync.WaitGroup
	for i := range 8 {
		path := "/api/v1/objects/_core/v1/secrets?namespace=default"
		if i%2 == 1 {
			path = "/api/v1/objects/_core/v1/secrets"
		}
		wg.Go(func() {
			for range 20 {
				rec := apiGet(t, router, path)
				if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "c2VjcmV0") {
					t.Errorf("GET %s = %d %s", path, rec.Code, rec.Body.String())
					return
				}
			}
		})
	}
	wg.Wait()
}

// Namespaced list handler integration tests

func seedTestResources() []runtime.Object {
	return []runtime.Object{
		// Namespaces
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "default"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},

		// Pods
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "nginx", Namespace: "default", Labels: map[string]string{"app": "nginx"}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "coredns", Namespace: "kube-system"}},

		// Deployments
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "default"}},

		// StatefulSets
		&appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"}},

		// DaemonSets
		&appsv1.DaemonSet{ObjectMeta: metav1.ObjectMeta{Name: "logger", Namespace: "default"}},

		// Jobs
		&batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "migrate", Namespace: "default"}},

		// CronJobs
		&batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "backup", Namespace: "default"}},

		// Services
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "default"}},

		// Ingresses
		&networkingv1.Ingress{ObjectMeta: metav1.ObjectMeta{Name: "web-ingress", Namespace: "default"}},

		// Endpoints
		&corev1.Endpoints{ObjectMeta: metav1.ObjectMeta{Name: "web-ep", Namespace: "default"}},

		// NetworkPolicies
		&networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: "deny-all", Namespace: "default"}},

		// ConfigMaps
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "app-config", Namespace: "default"}},

		// Secrets
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "db-creds", Namespace: "default"},
			Type:       corev1.SecretTypeOpaque,
			Data:       map[string][]byte{"password": []byte("secret")},
		},

		// PVCs
		&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-pvc", Namespace: "default"}},

		// ServiceAccounts
		&corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "app-sa", Namespace: "default"}},

		// Roles
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "pod-reader", Namespace: "default"}},

		// RoleBindings
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "read-pods", Namespace: "default"}},

		// ClusterRoles
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "admin"}},

		// ClusterRoleBindings
		&rbacv1.ClusterRoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "admin-binding"}},

		// Nodes
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{
				Name:   "node-1",
				Labels: map[string]string{"node-role.kubernetes.io/control-plane": ""},
			},
			Status: corev1.NodeStatus{
				Conditions: []corev1.NodeCondition{
					{Type: corev1.NodeReady, Status: corev1.ConditionTrue},
				},
			},
		},

		// PersistentVolumes
		&corev1.PersistentVolume{ObjectMeta: metav1.ObjectMeta{Name: "pv-1"}},

		// StorageClasses
		&storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: "fast"}, Provisioner: "kubernetes.io/no-provisioner"},

		// CSIDrivers
		&storagev1.CSIDriver{ObjectMeta: metav1.ObjectMeta{Name: "ebs.csi.aws.com"}},
	}
}

func TestHandleListPods(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("list pods in namespace", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods")
		requireStatus(t, rec, http.StatusOK)

		var pods []corev1.Pod
		decodeAPIResponse(t, rec, &pods)
		if len(pods) != 1 {
			t.Errorf("pod count = %d, want 1", len(pods))
		}
	})

	t.Run("list pods with label selector", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods?labelSelector=app%3Dnginx")
		requireStatus(t, rec, http.StatusOK)

		var pods []corev1.Pod
		decodeAPIResponse(t, rec, &pods)
		if len(pods) != 1 {
			t.Errorf("pod count = %d, want 1", len(pods))
		}
	})

	t.Run("list pods with pagination", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods?limit=10")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("list pods empty namespace", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/kube-system/pods")
		requireStatus(t, rec, http.StatusOK)

		var pods []corev1.Pod
		decodeAPIResponse(t, rec, &pods)
		if len(pods) != 1 {
			t.Errorf("pod count = %d, want 1 (coredns)", len(pods))
		}
	})
}

func TestHandleGetPod(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing pod", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/nginx")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("get non-existent pod", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})

	t.Run("invalid namespace", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/INVALID!/pods/nginx")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("invalid pod name", func(t *testing.T) {
		t.Parallel()
		// A name with a slash would change the path.
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/a%2Fb")
		requireStatus(t, rec, http.StatusBadRequest)
		// A name no pod can have is looked up as any other, as kubectl does.
		requireStatus(t, apiGet(t, router, "/api/v1/namespaces/default/pods/INVALID!"), http.StatusNotFound)
	})
}

func TestHandleListDeployments(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/deployments")
	requireStatus(t, rec, http.StatusOK)

	var deps []appsv1.Deployment
	decodeAPIResponse(t, rec, &deps)
	if len(deps) != 2 {
		t.Errorf("deployment count = %d, want 2", len(deps))
	}
}

func TestHandleGetDeployment(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/deployments/web")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/deployments/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})

	t.Run("invalid name", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/deployments/50%25")
		requireStatus(t, rec, http.StatusBadRequest)
	})
}

func TestHandleListStatefulSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/statefulsets")
	requireStatus(t, rec, http.StatusOK)

	var items []appsv1.StatefulSet
	decodeAPIResponse(t, rec, &items)
	if len(items) != 1 {
		t.Errorf("statefulset count = %d, want 1", len(items))
	}
}

func TestHandleListDaemonSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/daemonsets")
	requireStatus(t, rec, http.StatusOK)

	var items []appsv1.DaemonSet
	decodeAPIResponse(t, rec, &items)
	if len(items) != 1 {
		t.Errorf("daemonset count = %d, want 1", len(items))
	}
}

func TestHandleListCronJobs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/cronjobs")
	requireStatus(t, rec, http.StatusOK)

	var items []batchv1.CronJob
	decodeAPIResponse(t, rec, &items)
	if len(items) != 1 {
		t.Errorf("cronjob count = %d, want 1", len(items))
	}
}

func TestHandleListServices(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/services")
	requireStatus(t, rec, http.StatusOK)

	var items []corev1.Service
	decodeAPIResponse(t, rec, &items)
	if len(items) != 1 {
		t.Errorf("service count = %d, want 1", len(items))
	}
}

func TestHandleListIngresses(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces/default/ingresses")
	requireStatus(t, rec, http.StatusOK)

	var items []networkingv1.Ingress
	decodeAPIResponse(t, rec, &items)
	if len(items) != 1 {
		t.Errorf("ingress count = %d, want 1", len(items))
	}
}

// Cluster-wide list handler tests

func TestHandleListAllPods(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/pods")
	requireStatus(t, rec, http.StatusOK)

	var pods []corev1.Pod
	decodeAPIResponse(t, rec, &pods)
	if len(pods) != 2 {
		t.Errorf("all-pods count = %d, want 2", len(pods))
	}
}

func TestHandleListAllDeployments(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/deployments")
	requireStatus(t, rec, http.StatusOK)

	var items []appsv1.Deployment
	decodeAPIResponse(t, rec, &items)
	if len(items) != 2 {
		t.Errorf("all-deployments count = %d, want 2", len(items))
	}
}

func TestHandleListAllServices(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/services")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllStatefulSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/statefulsets")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllDaemonSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/daemonsets")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllCronJobs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/cronjobs")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllIngresses(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/ingresses")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListNodes(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("list nodes", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/nodes")
		requireStatus(t, rec, http.StatusOK)

		// The UI reads standard Node objects (metadata, status.conditions).
		var nodes []corev1.Node
		decodeAPIResponse(t, rec, &nodes)
		if len(nodes) != 1 {
			t.Fatalf("node count = %d, want 1", len(nodes))
		}
		if nodes[0].Name != "node-1" || len(nodes[0].Status.Conditions) == 0 {
			t.Errorf("node = %+v, want node-1 with conditions", nodes[0].ObjectMeta)
		}
		if nodes[0].ManagedFields != nil {
			t.Error("managedFields should be stripped")
		}
	})

	t.Run("with label selector", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/nodes?labelSelector=node-role.kubernetes.io/control-plane")
		requireStatus(t, rec, http.StatusOK)
	})
}

func TestHandleGetNode(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing node", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/nodes/node-1")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/nodes/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})

	t.Run("invalid name", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/nodes/BAD!")
		requireStatus(t, rec, http.StatusBadRequest)
	})
}

func TestHandleGetPersistentVolume(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/persistentvolumes/pv-1")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/persistentvolumes/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandleGetStorageClass(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/storageclasses/fast")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/storageclasses/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandleGetClusterRole(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/clusterroles/admin")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/clusterroles/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandleGetClusterRoleBinding(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/clusterrolebindings/admin-binding")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/clusterrolebindings/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandleGetNamespace(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("get existing", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("not found", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/missing")
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandleGetResource(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"get pod", "/api/v1/namespaces/default/pods/nginx", http.StatusOK},
		{"get deployment", "/api/v1/namespaces/default/deployments/web", http.StatusOK},
		{"get statefulset", "/api/v1/namespaces/default/statefulsets/db", http.StatusOK},
		{"get daemonset", "/api/v1/namespaces/default/daemonsets/logger", http.StatusOK},
		{"get job", "/api/v1/namespaces/default/jobs/migrate", http.StatusOK},
		{"get cronjob", "/api/v1/namespaces/default/cronjobs/backup", http.StatusOK},
		{"get service", "/api/v1/namespaces/default/services/web-svc", http.StatusOK},
		{"get configmap", "/api/v1/namespaces/default/configmaps/app-config", http.StatusOK},
		{"get secret redacted", "/api/v1/namespaces/default/secrets/db-creds", http.StatusOK},
		{"get pvc", "/api/v1/namespaces/default/persistentvolumeclaims/data-pvc", http.StatusOK},
		{"get ingress", "/api/v1/namespaces/default/ingresses/web-ingress", http.StatusOK},
		{"get endpoint", "/api/v1/namespaces/default/endpoints/web-ep", http.StatusOK},
		{"get networkpolicy", "/api/v1/namespaces/default/networkpolicies/deny-all", http.StatusOK},
		{"get serviceaccount", "/api/v1/namespaces/default/serviceaccounts/app-sa", http.StatusOK},
		{"get role", "/api/v1/namespaces/default/roles/pod-reader", http.StatusOK},
		{"get rolebinding", "/api/v1/namespaces/default/rolebindings/read-pods", http.StatusOK},
		{"unknown resource type", "/api/v1/namespaces/default/widgets/foo", http.StatusNotFound},
		{"not found pod", "/api/v1/namespaces/default/pods/missing", http.StatusNotFound},
		{"invalid name", "/api/v1/namespaces/default/pods/a%2Fb", http.StatusBadRequest},
		{"invalid namespace", "/api/v1/namespaces/INVALID!/pods/nginx", http.StatusBadRequest},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			rec := apiGet(t, router, tt.path)
			requireStatus(t, rec, tt.status)
		})
	}
}

func TestHandleGetResource_SecretShowValues(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	// Local user can see values.
	rec := apiGet(t, router, "/api/v1/namespaces/default/secrets/db-creds?showValues=true")
	requireStatus(t, rec, http.StatusOK)
}

// Namespace listing

func TestHandleListNamespaces(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	rec := apiGet(t, router, "/api/v1/namespaces")
	requireStatus(t, rec, http.StatusOK)

	var body json.RawMessage
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
}

func TestHandleGetPodLogs_InvalidParams(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, seedTestResources()...)

	t.Run("invalid namespace", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/BAD!/pods/nginx/log")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("invalid pod name", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/BAD!/log")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("invalid tailLines", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/nginx/log?tailLines=abc")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("negative tailLines", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/nginx/log?tailLines=-5")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("invalid sinceSeconds", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/nginx/log?sinceSeconds=abc")
		requireStatus(t, rec, http.StatusBadRequest)
	})

	t.Run("zero sinceSeconds", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/pods/nginx/log?sinceSeconds=0")
		requireStatus(t, rec, http.StatusBadRequest)
	})
}
