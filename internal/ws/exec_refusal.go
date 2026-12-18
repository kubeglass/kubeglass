// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The codes of an exec that never started (ExecRefusedError.Code), which
// the browser says in its own words. credentials_failed and api_unreachable
// are the API's codes for the same failures of other requests.
const (
	// RefusedPodNotFound: the pod is gone (404).
	RefusedPodNotFound = "pod_not_found"
	// RefusedContainerNotFound: the pod has no container by that name (400).
	RefusedContainerNotFound = "container_not_found"
	// RefusedContainerNotRunning: the container isn't running, or the pod
	// has no node yet.
	RefusedContainerNotRunning = "container_not_running"
	// RefusedForbidden: RBAC doesn't let the user exec (403); Verb and
	// Resource name what they would need.
	RefusedForbidden = "forbidden"
	// RefusedUnauthorized: the cluster didn't accept the credentials (401),
	// such as a token that expired.
	RefusedUnauthorized = "unauthorized"
	// RefusedCredentialsFailed: the kubeconfig's credential plugin failed,
	// so the exec never went out.
	RefusedCredentialsFailed = "credentials_failed"
	// RefusedAPIUnreachable: the cluster's API server didn't answer.
	RefusedAPIUnreachable = "api_unreachable"
	// RefusedNodeUnreachable: the API server couldn't reach the pod's node.
	RefusedNodeUnreachable = "node_unreachable"
	// RefusedOther: the cluster refused the exec for another reason, such
	// as an admission policy; Detail says it.
	RefusedOther = "exec_refused"
)

// ExecRefusedError is an exec that never started: the API server refused
// it, or KubeGlass couldn't reach the cluster or get credentials for it.
// The browser gets it as a typed error (sendRefused).
type ExecRefusedError struct {
	// Code is one of the Refused* codes.
	Code string
	// Message says why in English, for the log and pages that don't know the code.
	Message string
	// Detail is what the API server, the kubelet or the credential plugin said.
	Detail string
	// Verb and Resource are the permission an exec refused by RBAC needs:
	// "create" and "pods/exec".
	Verb, Resource string
	// Target is, for a debug container that isn't running, the container
	// it debugs (another debug container can be started for it).
	Target string

	err error
}

func (e *ExecRefusedError) Error() string { return e.Message }

func (e *ExecRefusedError) Unwrap() error { return e.err }

var (
	// rbacDenialRe reads the permission in the API server's RBAC refusal:
	// User "dev" cannot create resource "pods/exec" in API group "" in the namespace "shop".
	rbacDenialRe = regexp.MustCompile(`cannot (\S+) resource "([^"]+)"`)
	// notRunningRe matches the kubelet's answer for a container that isn't
	// running (container not found ("app")) and the API server's for a pod
	// that has no node yet.
	notRunningRe = regexp.MustCompile(`container not found|does not have a host assigned`)
	// requestRe is the start of a url.Error's message, the request it was
	// for (Post "https://…/exec?command=…": ), which says nothing more.
	requestRe = regexp.MustCompile(`^[A-Za-z]+ "[^"]*": `)
)

// Prefixes client-go puts on an exec's errors before the stream starts
// (transport/spdy Negotiate, the SPDY upgrader, the exec credential plugin).
const (
	noAnswerPrefix       = "error sending request: "
	upgradeRefusedPrefix = "unable to upgrade connection: "
	credentialsPrefix    = "getting credentials: "
)

// execRefusalOf reads why an exec of container never started, from the
// error the executor (k8s.NewExecutor) returned. It returns nil for an
// error of a stream that had started, or one it doesn't know.
func execRefusalOf(err error, container string) *ExecRefusedError {
	if err == nil {
		return nil
	}
	refused := func(code, detail, format string, args ...any) *ExecRefusedError {
		return &ExecRefusedError{Code: code, Message: fmt.Sprintf(format, args...), Detail: detail, err: err}
	}
	var status apierrors.APIStatus
	if errors.As(err, &status) {
		s := status.Status()
		msg := s.Message
		switch {
		case s.Code == http.StatusNotFound:
			return refused(RefusedPodNotFound, msg, "the pod doesn't exist any more")
		case s.Code == http.StatusBadRequest && strings.Contains(msg, "is not valid for pod"):
			return refused(RefusedContainerNotFound, msg, "the pod has no container named %q", container)
		case notRunningRe.MatchString(msg):
			return refused(RefusedContainerNotRunning, msg, "the container %q isn't running", container)
		case s.Code == http.StatusForbidden && rbacDenialRe.MatchString(msg):
			m := rbacDenialRe.FindStringSubmatch(msg)
			r := refused(RefusedForbidden, msg, "you may not open a shell in this pod (%s on %s)", m[1], m[2])
			r.Verb, r.Resource = m[1], m[2]
			return r
		case s.Code == http.StatusUnauthorized:
			return refused(RefusedUnauthorized, msg, "the cluster didn't accept the credentials")
		case strings.Contains(msg, "error dialing backend"):
			return refused(RefusedNodeUnreachable, msg, "the API server couldn't reach the pod's node")
		case noAnswerStatus(int(s.Code)):
			return refused(RefusedAPIUnreachable, msg, "the cluster's API server didn't answer")
		default:
			return refused(RefusedOther, msg, "the cluster refused the shell: %s", msg)
		}
	}
	var upgrade *k8s.UpgradeError
	if errors.As(err, &upgrade) {
		// Not a Status: the kubelet's plain text, or a proxy's page.
		said := strings.TrimPrefix(upgrade.Error(), upgradeRefusedPrefix)
		switch {
		case notRunningRe.MatchString(said):
			return refused(RefusedContainerNotRunning, said, "the container %q isn't running", container)
		case upgrade.StatusCode == http.StatusNotFound:
			return refused(RefusedPodNotFound, said, "the pod doesn't exist any more")
		case noAnswerStatus(upgrade.StatusCode):
			return refused(RefusedAPIUnreachable, said, "the cluster's API server didn't answer")
		default:
			return refused(RefusedOther, said, "the cluster refused the shell: %s", said)
		}
	}
	// The request got no answer at all.
	if msg := err.Error(); strings.HasPrefix(msg, noAnswerPrefix) {
		// As the API words it for other requests (writeNoAnswer).
		if _, why, ok := strings.Cut(msg, credentialsPrefix); ok {
			return refused(RefusedCredentialsFailed, why, "KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: %s", why)
		}
		detail := requestRe.ReplaceAllString(strings.TrimPrefix(msg, noAnswerPrefix), "")
		return refused(RefusedAPIUnreachable, detail, "the cluster's API server didn't answer")
	}
	return nil
}

// noAnswerStatus reports an HTTP status that means the API server, or a
// proxy in front of it, couldn't answer.
func noAnswerStatus(code int) bool {
	return code == http.StatusBadGateway || code == http.StatusServiceUnavailable || code == http.StatusGatewayTimeout
}

// execRefusalPayload is what the browser gets for an ExecRefusedError:
//
//	{"type":"error","payload":{"code":"forbidden","message":"…","detail":"…","container":"app","verb":"create","resource":"pods/exec"}}
type execRefusalPayload struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Detail    string `json:"detail,omitempty"`
	Container string `json:"container,omitempty"`
	Verb      string `json:"verb,omitempty"`
	Resource  string `json:"resource,omitempty"`
	Target    string `json:"target,omitempty"`
}

// sendRefused tells the browser why the exec didn't start, as an error it
// can tell apart from others.
func (ts *TerminalSession) sendRefused(e *ExecRefusedError) {
	ts.sendMessage(MessageTypeError, execRefusalPayload{
		Code:      e.Code,
		Message:   e.Message,
		Detail:    e.Detail,
		Container: ts.containerName(),
		Verb:      e.Verb,
		Resource:  e.Resource,
		Target:    e.Target,
	})
}
