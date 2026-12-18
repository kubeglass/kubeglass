# Security policy

## Project status

KubeGlass can be deployed for a team, with each person signed in as themselves. Signed in with an OIDC provider (`oidc` mode) or behind an authenticating proxy (`impersonation` mode), every Kubernetes API call is made as the signed-in user through [user impersonation](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#user-impersonation), so the API server applies that user's RBAC. In `token` mode every call carries the person's own Kubernetes token. Read the [known security limitations](#known-security-limitations) and the [deployment practices](#security-best-practices-for-deployment) below before you deploy it.

## Reporting a vulnerability

If you find a security vulnerability in KubeGlass, report it privately:

1. Do not open a public GitHub issue.
2. Email the maintainers at security@kubeglass.com with:
   - a description of the vulnerability
   - steps to reproduce it
   - its potential impact
   - a suggested mitigation or fix, if you have one
3. A maintainer will reply to confirm the report was received.
4. We will work with you to understand and fix the issue before anything is disclosed publicly.

You can also report through [GitHub's private vulnerability reporting](https://github.com/kubeglass/kubeglass/security/advisories/new).

## Security response process

1. A maintainer confirms the report was received.
2. The issue is assessed for severity and impact.
3. A fix is written and tested. Critical issues go first.
4. After the fix is released, a security advisory is published on GitHub, with a CVE if applicable.

The maintainers work on reports as quickly as they can but don't promise fixed response times.

We follow coordinated disclosure and agree a disclosure timeline with the reporter. If a fix will take a while, we tell the reporter and suggest mitigations where we can. Advisories are published as [GitHub Security Advisories](https://github.com/kubeglass/kubeglass/security/advisories).

### CVE assignment

For confirmed vulnerabilities we request CVE identifiers through
[GitHub Security Advisories](https://docs.github.com/en/code-security/security-advisories/working-with-repository-security-advisories/publishing-a-repository-security-advisory).
GitHub is a CVE Numbering Authority (CNA) and can assign CVEs directly. The CVE
is included in the advisory published with the fix.

### Credit for researchers

- Researchers who responsibly disclose a valid vulnerability are credited by
  name or alias in the published advisory, unless they ask to stay anonymous.
- There is no paid bug bounty.

## Known security limitations

- Some features use KubeGlass's own ServiceAccount. Lists, watches, logs, exec, port-forwards, and Helm and GitOps actions all run as the impersonated user. Drift detection, the resource inventory, the audit log and adding clusters gather data across users or clusters, so they use KubeGlass's own identity; only admins (`admin_users`, `admin_groups`) can use them. Prometheus and Alertmanager queries are limited to users with cluster-wide read access, because those systems see the whole cluster.
- Impersonation is cluster-wide by default. The Helm chart's ClusterRole grants `impersonate` on any user, group or ServiceAccount. In production, set `rbac.impersonation.resourceNames` to limit which identities KubeGlass can act as, including the groups your proxy or identity provider sends. In `local` and `token` modes the chart leaves the rule out.
- In `oidc` mode KubeGlass impersonates whoever the identity provider names in the configured claim, so the provider decides who people are. Use a claim the provider verifies (KubeGlass refuses an `email` claim marked unverified), and prefixes (`oidc_username_prefix`, `oidc_groups_prefix`) if the provider's names could collide with other users of the cluster. User names starting with `system:` or equal to `local-user` are refused, and groups starting with `system:` are dropped.
- Sign-in sessions and the tokens in them are stored in the data directory, encrypted with the session key. Anyone who has both the data directory and the key (`session_key`, or `session.key` next to the database) can read them, so protect the volume and keep the key in a Secret.
- In `local` mode every connection is treated as `local-user`, a KubeGlass admin, and every request uses the kubeconfig's credentials. Use `local` mode only on your own machine.
- In `impersonation` mode, KubeGlass believes the `X-Forwarded-User` and `X-Forwarded-Groups` headers only from addresses in `KUBEGLASS_TRUSTED_PROXIES` (`config.trustedProxies` in the chart), and it won't start in that mode without it. Anyone who can reach KubeGlass from one of those addresses can claim any identity, so keep the range to your proxy. A user name starting with `system:` or equal to `local-user` is refused, and groups starting with `system:` (such as `system:masters`) are dropped, as in `oidc` mode.
- KubeGlass's own ServiceAccount can list Secrets, which returns their contents. The resource inventory uses it to find Helm releases. Set `rbac.readSecrets=false` in the chart to remove it.
- The pod terminal runs as the impersonated user, so it follows the user's RBAC. The node shell is different: it creates a privileged debug pod with host access. It is off by default; keep `KUBEGLASS_ENABLE_NODE_SHELL=false` unless you need it.

## Dependencies

- Dependabot opens updates for Go modules, npm packages, the base images and GitHub Actions every week. Version updates wait a week after their release; security updates don't.
- CI runs `govulncheck` on the Go code and `npm audit --audit-level=high` on the UI, and scans the container image with Trivy. A known critical or high-severity vulnerability fails the build.
- GitHub Actions are pinned to commit SHAs and the Dockerfile's base images to digests. CI checks the workflows with zizmor, and release jobs restore no build cache.
- Releases are signed with cosign and have SLSA build provenance.

## Supported versions

| Version | Security fixes |
| ------- | --------- |
| Latest | All security fixes |
| Previous minor release | Backports of critical and high-severity fixes |
| Older | Best effort; please upgrade |

## Security best practices for deployment

### Required for production

- Have people sign in: `oidc` mode with your identity provider, `token` mode, or an authenticating proxy (OAuth2 Proxy, Pomerium) in `impersonation` mode. Behind a Cloudflare Tunnel use `oidc` or `token` mode, with Cloudflare Access in front if you like: Access doesn't send `X-Forwarded-User`, and Cloudflare passes on that header when a visitor sends it. Don't expose `local` mode.
- Serve KubeGlass over HTTPS: terminate TLS at your Ingress controller or reverse proxy, or give KubeGlass a certificate and key (`KUBEGLASS_TLS_ENABLED`, `KUBEGLASS_TLS_CERT`, `KUBEGLASS_TLS_KEY`).
- Give the ServiceAccount only the namespaces and resources it needs, and restrict `resourceNames` on the impersonation rules.
- Keep the Helm chart's NetworkPolicy enabled (it is on by default) to restrict traffic to and from the pod.

### Recommended

- Leave `KUBEGLASS_ENABLE_NODE_SHELL=false` unless you need node shells.
- When running in Docker, use `--read-only --cap-drop ALL`.
- Ship audit logs to your SIEM (Loki, ELK, Datadog).
- Subscribe to GitHub Security Advisories for this repository and update promptly.
- Deploy with the `restricted` Pod Security Standard. The chart runs the pod as non-root with a read-only root filesystem and drops all capabilities.
- The chart sets resource requests of 100m CPU and 128Mi memory and limits of 500m CPU and 512Mi. Tune them for your environment.
- Verify the image, chart or binaries before you deploy them, and pin the image by digest (`image.digest` in the chart). [Verifying a release](https://kubeglass.com/docs/architecture/security/#verifying-a-release) has the commands.
