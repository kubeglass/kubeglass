// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package helm_test

import (
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"sigs.k8s.io/yaml"
)

// The cloudflared image is distroless: it has no shell, and its entrypoint
// is cloudflared itself. So the Deployment gives cloudflared its arguments
// and no command, the token from the Secret in TUNNEL_TOKEN (cloudflared
// 2025.2.1 has no --token-file), out of the command line, and the metrics
// address the probes ask, which cloudflared otherwise picks itself.
func TestCloudflareTunnelDeployment(t *testing.T) {
	raw, err := os.ReadFile("../cloudflare/tunnel-deployment.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var deploy appsv1.Deployment
	if err := yaml.UnmarshalStrict(raw, &deploy); err != nil {
		t.Fatal(err)
	}
	containers := deploy.Spec.Template.Spec.Containers
	if len(containers) != 1 {
		t.Fatalf("%d containers", len(containers))
	}
	c := containers[0]
	if len(c.Command) > 0 {
		t.Errorf("the container runs %q in place of the image's entrypoint, cloudflared", c.Command)
	}
	if want := []string{"tunnel", "--no-autoupdate", "--metrics", "0.0.0.0:2000", "run"}; !slices.Equal(c.Args, want) {
		t.Errorf("args %q, want %q", c.Args, want)
	}
	if strings.Contains(strings.Join(c.Args, " "), "--token") {
		t.Errorf("the token is on the command line: %q", c.Args)
	}
	token := slices.IndexFunc(c.Env, func(e corev1.EnvVar) bool { return e.Name == "TUNNEL_TOKEN" })
	if token < 0 || c.Env[token].ValueFrom == nil || c.Env[token].ValueFrom.SecretKeyRef == nil ||
		c.Env[token].ValueFrom.SecretKeyRef.Name != "kubeglass-cloudflare-tunnel" || c.Env[token].ValueFrom.SecretKeyRef.Key != "tunnel-token" {
		t.Errorf("TUNNEL_TOKEN doesn't come from the Secret's tunnel-token: %+v", c.Env)
	}

	var metrics string
	if i := slices.Index(c.Args, "--metrics"); i >= 0 && i+1 < len(c.Args) {
		metrics = c.Args[i+1]
	}
	for name, probe := range map[string]*corev1.Probe{"liveness": c.LivenessProbe, "readiness": c.ReadinessProbe, "startup": c.StartupProbe} {
		if probe == nil || probe.HTTPGet == nil {
			t.Errorf("no %s probe", name)
			continue
		}
		if port := strconv.Itoa(probe.HTTPGet.Port.IntValue()); !strings.HasSuffix(metrics, ":"+port) {
			t.Errorf("the %s probe asks port %s; cloudflared serves /ready on %s", name, port, metrics)
		}
	}
}

// The Secret takes the token as it is: stringData, which Kubernetes
// encodes. Encoding it first, as the file used to say, stored it twice
// encoded.
func TestCloudflareTunnelSecret(t *testing.T) {
	raw, err := os.ReadFile("../cloudflare/tunnel-secret.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var secret corev1.Secret
	if err := yaml.UnmarshalStrict(raw, &secret); err != nil {
		t.Fatal(err)
	}
	if secret.Name != "kubeglass-cloudflare-tunnel" || secret.StringData["tunnel-token"] == "" || len(secret.Data) > 0 {
		t.Errorf("the Secret is %s with stringData %v and data %v", secret.Name, secret.StringData, secret.Data)
	}
	if text := strings.ToLower(string(raw)); strings.Contains(text, "| base64") || strings.Contains(text, "base64-encoded") || strings.Contains(text, "base64_encoded") {
		t.Errorf("the file says to base64-encode the token, which stringData then encodes again:\n%s", raw)
	}
}
