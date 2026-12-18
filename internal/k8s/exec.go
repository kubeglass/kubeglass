// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream" //nolint:staticcheck // client-go's spdy.Upgrader returns its Connection
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/transport/spdy"
)

// NewExecutor prepares the exec or attach at url (a pod's exec or attach
// subresource) over SPDY, as remotecommand.NewSPDYExecutor does, except
// that one the API server refuses fails with its Status (statusUpgrader).
func NewExecutor(config *rest.Config, url *url.URL) (remotecommand.Executor, error) {
	transport, upgrader, err := spdy.RoundTripperFor(config)
	if err != nil {
		return nil, err
	}
	return remotecommand.NewSPDYExecutorForTransports(transport, statusUpgrader{upgrader}, http.MethodPost, url)
}

// maxStatusBody is the most of a refused upgrade's answer statusUpgrader reads.
const maxStatusBody = 64 << 10

// statusUpgrader keeps the Status the API server answers an exec it
// refuses with, as the *apierrors.StatusError it is: client-go's upgrader
// keeps only its message, which can't tell a pod that is gone (404) from
// a container the pod doesn't have (400) or a token that expired (401).
type statusUpgrader struct{ spdy.Upgrader }

func (u statusUpgrader) NewConnection(resp *http.Response) (httpstream.Connection, error) {
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxStatusBody))
		var status metav1.Status
		if err == nil && json.Unmarshal(body, &status) == nil && status.Kind == "Status" && status.Status == metav1.StatusFailure {
			_ = resp.Body.Close()
			if status.Code == 0 {
				status.Code = int32(resp.StatusCode) //nolint:gosec // an HTTP status code
			}
			return nil, &apierrors.StatusError{ErrStatus: status}
		}
		// Anything else (the kubelet's plain text, a proxy's error page) is
		// client-go's to tell, with the status it came with.
		resp.Body = io.NopCloser(bytes.NewReader(body))
		conn, err := u.Upgrader.NewConnection(resp)
		if err != nil {
			return nil, &UpgradeError{StatusCode: resp.StatusCode, Err: err}
		}
		return conn, nil
	}
	return u.Upgrader.NewConnection(resp)
}

// UpgradeError is an exec the server refused with something other than a
// Status, such as the kubelet's plain text for a container that isn't
// running or a proxy's error page: the HTTP status it answered with, and
// client-go's error, which has the text.
type UpgradeError struct {
	StatusCode int
	Err        error
}

func (e *UpgradeError) Error() string { return e.Err.Error() }

func (e *UpgradeError) Unwrap() error { return e.Err }
