# Cloudflare Tunnel for KubeGlass

Expose KubeGlass through a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), so people reach it without a public ingress or load balancer.

## Prerequisites

| Requirement | Details |
|---|---|
| Cloudflare account | Free plan or above |
| Cloudflare Tunnel | Created in the Zero Trust dashboard |
| `kubectl` access | To the target Kubernetes cluster |
| KubeGlass deployed | The `kubeglass` Service must exist in the `kubeglass` namespace, in `oidc` or `token` mode (see [Signing in](#signing-in)) |

## Setup

### 1. Create a Tunnel

In the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/), go to **Networks → Tunnels**, create a tunnel of type Cloudflared and name it `kubeglass`. The dashboard then shows commands to install a connector, each with the tunnel token in it: the long string that starts with `eyJ`. Copy it, and skip installing the connector there: the Deployment below is the connector.

A tunnel made with `cloudflared tunnel create kubeglass` is managed by a configuration file on your machine instead, and its public hostnames come from that file, not from the dashboard as in step 3. To use one here, migrate it to the dashboard first; `cloudflared tunnel token kubeglass` then prints its token.

### 2. Store the token in Kubernetes

```bash
kubectl create namespace kubeglass --dry-run=client -o yaml | kubectl apply -f -

# Option A: imperative (recommended)
kubectl create secret generic kubeglass-cloudflare-tunnel \
  --from-literal=tunnel-token=YOUR_TUNNEL_TOKEN \
  -n kubeglass

# Option B: declarative
# Edit tunnel-secret.yaml, replace the placeholder, then:
kubectl apply -f tunnel-secret.yaml
```

### 3. Configure a public hostname

In the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/):

1. Navigate to **Networks → Tunnels → kubeglass → Public Hostname**.
2. Add a hostname (e.g. `kubeglass.example.com`).
3. Set the **Service** to `http://kubeglass.kubeglass.svc:8090`.

### 4. Deploy cloudflared

```bash
kubectl apply -f tunnel-deployment.yaml -n kubeglass
```

Verify the tunnel is connected:

```bash
kubectl logs -l app.kubernetes.io/name=cloudflared -n kubeglass
```

You should see `Connection registered` messages.

## Signing in

Run KubeGlass in `oidc` mode (`config.authMode=oidc`, with `oidc.redirectURL` on the tunnel's public hostname, such as `https://kubeglass.example.com/auth/callback`) or `token` mode behind the tunnel; see [Sign-in](https://kubeglass.com/docs/guides/sign-in/). Cloudflare Access can sit in front as an extra gate.

Don't use `impersonation` mode with the cloudflared pods as the trusted proxy. Neither cloudflared nor Cloudflare Access sends `X-Forwarded-User` (Access sends its own `Cf-Access-*` headers), so nobody could sign in, and Cloudflare passes on the headers a visitor sends: with the cloudflared pods' addresses in `config.trustedProxies`, any visitor could send `X-Forwarded-User` and act as anyone.

## With the Helm chart

The chart doesn't create a tunnel. Install it as usual, apply the manifests above in the same namespace, and give the tunnel's public hostname the chart's Service as its address (`http://kubeglass.kubeglass.svc:8090` for a release named kubeglass in the namespace kubeglass). Keep the token in a Secret you manage, for example with External Secrets Operator or Sealed Secrets.

When `networkPolicy.ingressFrom` names who may reach KubeGlass, as `values-production.yaml` does, add the cloudflared pods, or the tunnel gets no connection (`502`):

```yaml
networkPolicy:
  ingressFrom:
    - podSelector:
        matchLabels:
          app.kubernetes.io/name: cloudflared
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ERR  error="failed to sufficiently increase receive buffer size"` | Safe to ignore; cosmetic warning on some kernels |
| Pod in `CrashLoopBackOff` | Check the token is correct: `kubectl get secret kubeglass-cloudflare-tunnel -n kubeglass -o jsonpath='{.data.tunnel-token}' \| base64 -d` should print the token as the dashboard shows it |
| `401` with `X-Forwarded-User header is required in impersonation mode` | KubeGlass runs in `impersonation` mode; use `oidc` or `token` mode (see [Signing in](#signing-in)) |
| Tunnel shows **Inactive** in dashboard | Ensure the deployment is running and the token matches the tunnel ID |
| `502 Bad Gateway` on the public hostname | Verify the KubeGlass service is reachable: `kubectl get svc kubeglass -n kubeglass`, and that `networkPolicy.ingressFrom`, if set, admits the cloudflared pods |

## Architecture

```
Internet → Cloudflare Edge → Tunnel → cloudflared Pod → kubeglass Service (:8090)
```

All traffic flows outbound from the cluster; no inbound ports are required.
