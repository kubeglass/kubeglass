// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http/httptrace"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Unreached says why a check of a cluster for a page about every cluster
// (the Clusters page, Other clusters, the cluster switcher, the connection
// check) got no further than its first request, so the page can say it in
// its own words (web/src/components/fleet/fleetRows.ts) and name what to
// fix: kubectl says which plugin isn't installed and which names a
// certificate is for, and so does KubeGlass.
type Unreached struct {
	// Reason is one of the reason* constants.
	Reason string `json:"reason"`
	// Program is the kubeconfig's credential plugin, for a plugin that
	// isn't installed, failed or was slow.
	Program string `json:"program,omitempty"`
	// Host is the name the API server's certificate was checked for (the
	// kubeconfig's tls-server-name, or the server address's host), and
	// Names the names the certificate is for.
	Host  string   `json:"host,omitempty"`
	Names []string `json:"names,omitempty"`
	// Date is when a certificate expired, in RFC 3339.
	Date string `json:"date,omitempty"`
	// Detail is more of what was said, in the words it was said in: a
	// failing plugin's error, a missing one's install hint from the
	// kubeconfig, why a kubeconfig entry can't be used.
	Detail string `json:"detail,omitempty"`
}

// The reasons a check of a cluster can give (Unreached.Reason).
const (
	// reasonNoAnswer: nothing answered at the server's address.
	reasonNoAnswer = "noAnswer"
	// reasonSlow: the API server, or the credential plugin, didn't answer
	// in time. It isn't known to be down.
	reasonSlow = "slow"
	// reasonPluginMissing and reasonPluginFailed: the kubeconfig's
	// credential plugin isn't installed (or isn't on KubeGlass's PATH),
	// or failed, so no request went out.
	reasonPluginMissing = "pluginMissing"
	reasonPluginFailed  = "pluginFailed"
	// The API server's certificate is for other names than the one it
	// was checked for, isn't signed by a CA the kubeconfig trusts, has
	// expired, or can't be used for another reason.
	reasonCertificateHost      = "certificateHost"
	reasonCertificateAuthority = "certificateAuthority"
	reasonCertificateExpired   = "certificateExpired"
	reasonCertificate          = "certificate"
	// reasonCredentials, reasonActFor and reasonRefusedUser: the API
	// server answered with a refusal (clusterRefusedCredentials,
	// clusterMayNotActForYou, clusterRefusedUser), and
	// reasonClientCertificateExpired: it refused the kubeconfig entry's
	// client certificate, which has expired.
	reasonCredentials              = "credentials"
	reasonClientCertificateExpired = "clientCertificateExpired"
	// reasonClientCertificateRejected: the API server, or a proxy in
	// front of it, refused the client certificate (or its lack) in the TLS
	// handshake, with an alert (Detail); reasonTLSRefused: it ended the
	// handshake with another alert.
	reasonClientCertificateRejected = "clientCertificateRejected"
	reasonTLSRefused                = "tlsRefused"
	reasonActFor                    = "actFor"
	reasonRefusedUser               = "refusedUser"
	// reasonBadEntry: KubeGlass can't build clients from the context's
	// kubeconfig entry; reasonTokenOther: the token the user signed in
	// with is for another cluster.
	reasonBadEntry   = "badEntry"
	reasonTokenOther = "tokenOther"
)

// clusterTooSlow is what a check says of a cluster that didn't answer in
// time.
const clusterTooSlow = "the cluster was too slow to answer"

// Text is u in a sentence, for an entry's error and for the clients that
// read only that (MCP, the search across clusters).
func (u Unreached) Text() string {
	switch u.Reason {
	case reasonSlow:
		if u.Program != "" {
			return fmt.Sprintf("the kubeconfig's credential plugin, %s, was too slow to give credentials", u.Program)
		}
		return clusterTooSlow
	case reasonPluginMissing:
		return fmt.Sprintf("the kubeconfig's credential plugin, %s, isn't installed or isn't on KubeGlass's PATH", u.Program)
	case reasonPluginFailed:
		return "KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: " + u.Detail
	case reasonCertificateHost:
		return fmt.Sprintf("the API server's certificate is for %s, not %s", strings.Join(u.Names, ", "), u.Host)
	case reasonCertificateAuthority:
		return "the API server's certificate isn't signed by a CA the kubeconfig trusts"
	case reasonCertificateExpired:
		return "the API server's certificate expired on " + u.Date
	case reasonCertificate:
		return "the API server's certificate can't be used: " + u.Detail
	case reasonCredentials:
		return clusterRefusedCredentials
	case reasonClientCertificateExpired:
		return "the client certificate expired on " + u.Date
	case reasonClientCertificateRejected:
		return "the API server, or a proxy in front of it, refused the client certificate in the TLS handshake: " + u.Detail
	case reasonTLSRefused:
		return "the API server, or a proxy in front of it, ended the TLS handshake: " + u.Detail
	case reasonActFor:
		return clusterMayNotActForYou
	case reasonRefusedUser:
		return clusterRefusedUser
	case reasonBadEntry:
		if u.Detail == "" {
			return "KubeGlass can't use the context's kubeconfig entry"
		}
		return "KubeGlass can't use the context's kubeconfig entry: " + u.Detail
	case reasonTokenOther:
		return k8s.ErrTokenForOtherCluster.Error()
	}
	return clusterNoAnswer
}

// Refusal reports whether u is an answer from the API server that
// refuses: the credentials (expired ones too), acting for the user, or the
// user.
func (u Unreached) Refusal() bool {
	switch u.Reason {
	case reasonCredentials, reasonClientCertificateExpired, reasonActFor, reasonRefusedUser:
		return true
	}
	return false
}

// Answered reports whether u is an answer that refuses (Refusal), or a
// TLS handshake the other end refused: the cluster is there.
func (u Unreached) Answered() bool {
	return u.Refusal() || u.Reason == reasonClientCertificateRejected || u.Reason == reasonTLSRefused
}

// probeTrace notes how far a check's request got, to tell an API server
// that is slow from one that isn't there: whether it asked for a
// connection, and whether it got one. A connection is got once it is
// ready for the request: dialed, through a proxy's CONNECT and past its
// TLS handshake. An address that takes the TCP connection and says
// nothing, or a proxy that holds CONNECT, gives none. A request that never
// asked for a connection didn't get past its credential plugin, or waited
// for its turn in the client's rate limit.
type probeTrace struct {
	asked, connected atomic.Bool
}

// withProbeTrace returns ctx with a trace of the request made with it.
func withProbeTrace(ctx context.Context) (context.Context, *probeTrace) {
	pt := &probeTrace{}
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GetConn: func(string) { pt.asked.Store(true) },
		GotConn: func(httptrace.GotConnInfo) { pt.connected.Store(true) },
	}), pt
}

var (
	// pluginNotFound and pluginExited are client-go's errors for a
	// credential plugin that isn't installed and for one that failed.
	pluginNotFound = regexp.MustCompile(`exec: executable (.+?) not found`)
	pluginExited   = regexp.MustCompile(`exec: executable (.+?) failed with exit code`)
)

// unansweredText says why err, the first request's, got no answer
// KubeGlass could use (unreachedBy), in a sentence.
func unansweredText(err error) string {
	return unreachedBy(err, nil, nil).Text()
}

// unreachedBy says why err, the first request a check sent to cc's
// cluster, got no answer KubeGlass could use. cc and trace (withProbeTrace)
// may be nil; with cc it can name the credential plugin and see the client
// certificate's expiry, and with the trace it tells a request that ran out
// of time on its way to the server from one the server was slow to answer.
func unreachedBy(err error, cc *k8s.Clients, trace *probeTrace) Unreached {
	switch {
	case apierrors.IsUnauthorized(err):
		if expired, ok := expiredClientCertificate(cc, time.Now()); ok {
			return Unreached{Reason: reasonClientCertificateExpired, Date: expired.UTC().Format(time.RFC3339)}
		}
		return Unreached{Reason: reasonCredentials}
	case refusedImpersonation(err):
		return Unreached{Reason: reasonActFor}
	case apierrors.IsForbidden(err):
		// Not the certificate: the API server fails a request on an
		// expired one before anything else authenticates it, with a 401.
		return Unreached{Reason: reasonRefusedUser}
	case apierrors.IsTimeout(err) || apierrors.IsServerTimeout(err) || apierrors.IsTooManyRequests(err):
		// It answered, too busy to answer in time.
		return Unreached{Reason: reasonSlow}
	}
	if why, ok := credentialsFailed(err); ok {
		if m := pluginNotFound.FindStringSubmatch(why); m != nil {
			return Unreached{Reason: reasonPluginMissing, Program: m[1], Detail: installHint(cc)}
		}
		program := execProgram(cc)
		if m := pluginExited.FindStringSubmatch(why); m != nil {
			program = m[1]
		}
		return Unreached{Reason: reasonPluginFailed, Program: program, Detail: why}
	}
	var status apierrors.APIStatus
	if errors.As(err, &status) && status.Status().Code != 0 {
		// An answer, though not one a check can use.
		return Unreached{Reason: reasonNoAnswer}
	}
	if u, ok := certificateProblem(err); ok {
		return u
	}
	if alert, ok := tlsAlert(err); ok {
		// The other end answered the handshake, with a refusal.
		if expired, ok := expiredClientCertificate(cc, time.Now()); ok {
			return Unreached{Reason: reasonClientCertificateExpired, Date: expired.UTC().Format(time.RFC3339)}
		}
		if clientCertificateAlerts[alert] {
			return Unreached{Reason: reasonClientCertificateRejected, Detail: alert}
		}
		return Unreached{Reason: reasonTLSRefused, Detail: alert}
	}
	if timedOut(err) {
		switch {
		case trace != nil && !trace.asked.Load() && execProgram(cc) != "":
			// It never got past the credential plugin.
			return Unreached{Reason: reasonSlow, Program: execProgram(cc)}
		case trace != nil && trace.asked.Load() && !trace.connected.Load(), trace == nil && dialFailed(err):
			// No connection was ready in time: nothing took it, or the
			// TLS handshake or a proxy's CONNECT didn't finish.
			return Unreached{Reason: reasonNoAnswer}
		}
		return Unreached{Reason: reasonSlow}
	}
	return Unreached{Reason: reasonNoAnswer}
}

// clientCertificateAlerts are the TLS alerts, as Go words them, with which
// the other end of a handshake refuses the client certificate, or the lack
// of one.
var clientCertificateAlerts = map[string]bool{
	"bad certificate":               true,
	"unsupported certificate":       true,
	"revoked certificate":           true,
	"expired certificate":           true,
	"unknown certificate":           true,
	"unknown certificate authority": true,
	"access denied":                 true,
	"certificate required":          true,
}

// tlsAlert is the TLS alert the other end of the handshake sent, such as
// "bad certificate", when err is one.
func tlsAlert(err error) (string, bool) {
	var op *net.OpError
	if !errors.As(err, &op) || op.Op != "remote error" || op.Err == nil {
		return "", false
	}
	alert, ok := strings.CutPrefix(op.Err.Error(), "tls: ")
	return alert, ok
}

// dialFailed reports whether err is from dialing the API server, for a
// request with no trace.
func dialFailed(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}

// timedOut reports whether err is a request that ran out of time.
func timedOut(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// certificateProblem says what was wrong with the API server's certificate
// when err is that it failed the check client-go makes.
func certificateProblem(err error) (Unreached, bool) {
	var hostname x509.HostnameError
	var unknownAuthority x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var verification *tls.CertificateVerificationError
	switch {
	case errors.As(err, &hostname):
		return Unreached{Reason: reasonCertificateHost, Host: hostname.Host, Names: certificateNames(hostname.Certificate)}, true
	case errors.As(err, &unknownAuthority):
		return Unreached{Reason: reasonCertificateAuthority}, true
	case errors.As(err, &invalid):
		if invalid.Reason == x509.Expired && invalid.Cert != nil {
			return Unreached{Reason: reasonCertificateExpired, Date: invalid.Cert.NotAfter.UTC().Format(time.RFC3339)}, true
		}
		return Unreached{Reason: reasonCertificate, Detail: strings.TrimPrefix(invalid.Error(), "x509: ")}, true
	case errors.As(err, &verification):
		return Unreached{Reason: reasonCertificate, Detail: strings.TrimPrefix(verification.Err.Error(), "x509: ")}, true
	}
	// An error that lost its type on the way still names x509.
	if _, after, ok := strings.Cut(err.Error(), "x509: "); ok {
		return Unreached{Reason: reasonCertificate, Detail: after}, true
	}
	return Unreached{}, false
}

// certificateNames are the names and addresses cert is for, its common
// name when it has neither.
func certificateNames(cert *x509.Certificate) []string {
	if cert == nil {
		return nil
	}
	names := append([]string{}, cert.DNSNames...)
	for _, ip := range cert.IPAddresses {
		names = append(names, ip.String())
	}
	if len(names) == 0 && cert.Subject.CommonName != "" {
		names = append(names, cert.Subject.CommonName)
	}
	return names
}

// expiredClientCertificate returns when the client certificate of cc's
// kubeconfig entry (client-certificate-data, or the client-certificate
// file) expired, when it has one and it expired before now.
func expiredClientCertificate(cc *k8s.Clients, now time.Time) (time.Time, bool) {
	if cc == nil || cc.Config == nil {
		return time.Time{}, false
	}
	cert := clientCertificateOf(cc.Config.TLSClientConfig)
	if cert == nil || !now.After(cert.NotAfter) {
		return time.Time{}, false
	}
	return cert.NotAfter, true
}

// clientCertificateOf is the first certificate of tc's client
// certificate, or nil when it has none or it can't be read.
func clientCertificateOf(tc rest.TLSClientConfig) *x509.Certificate {
	data := tc.CertData
	if len(data) == 0 && tc.CertFile != "" {
		var err error
		if data, err = os.ReadFile(tc.CertFile); err != nil {
			return nil
		}
	}
	for len(data) > 0 {
		var block *pem.Block
		if block, data = pem.Decode(data); block == nil {
			return nil
		}
		if block.Type == "CERTIFICATE" {
			cert, err := x509.ParseCertificate(block.Bytes)
			if err != nil {
				return nil
			}
			return cert
		}
	}
	return nil
}

// execProgram is the credential plugin cc's kubeconfig entry runs, or "".
func execProgram(cc *k8s.Clients) string {
	if cc == nil || cc.Config == nil || cc.Config.ExecProvider == nil {
		return ""
	}
	return cc.Config.ExecProvider.Command
}

// installHint is what the kubeconfig entry says about installing its
// credential plugin (exec installHint), or "".
func installHint(cc *k8s.Clients) string {
	if cc == nil || cc.Config == nil || cc.Config.ExecProvider == nil {
		return ""
	}
	return strings.TrimSpace(cc.Config.ExecProvider.InstallHint)
}

// noClientsWhy says why there are no clients for context name, when that
// is a token for another cluster or a kubeconfig entry KubeGlass can't
// build them from, in the words the setup screen has for it
// (k8s.ContextProblem). It returns false for other reasons, such as Act As
// refused or a context no longer in the kubeconfig.
//
// The files it names are written for whoever asks (ctx): the local user
// sees the whole path of one outside the home folder, others its name.
func noClientsWhy(ctx context.Context, name string, err error) (Unreached, bool) {
	if errors.Is(err, k8s.ErrTokenForOtherCluster) {
		return Unreached{Reason: reasonTokenOther}, true
	}
	if errors.Is(err, k8s.ErrActAsForbidden) || errors.Is(err, k8s.ErrContextNotFound) {
		return Unreached{}, false
	}
	if problem := k8s.ContextProblemNow(name, k8s.IsLocalUser(middleware.GetUserID(ctx))); problem != "" {
		return Unreached{Reason: reasonBadEntry, Detail: problem}, true
	}
	return Unreached{}, false
}

// probeCluster asks cc's cluster for path, giving it timeout to answer.
// It returns the answer, or why there is none and the request's error. A
// request that ran out of time while KubeGlass's own checks of its current
// cluster pass found it busy, not gone: slow.
func probeCluster(ctx context.Context, km *k8s.KubeManager, cc *k8s.Clients, path string, timeout time.Duration) ([]byte, Unreached, error) {
	pctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tctx, trace := withProbeTrace(pctx)
	body, err := rawGet(tctx, cc, path)
	if err == nil {
		return body, Unreached{}, nil
	}
	why := unreachedBy(err, cc, trace)
	if why.Reason == reasonNoAnswer && timedOut(err) && ownChecksPass(km, cc.Context) {
		why = Unreached{Reason: reasonSlow}
	}
	return nil, why, err
}

// slowAnswerTTL is how long a slow cluster's answer is kept, and the
// answer of the check that asks it again in the background.
const slowAnswerTTL = 10 * time.Second

// lastAnswerTTL is how long a cluster's last answer that wasn't slow is
// its last known state, given while a slow first try is asked again.
const lastAnswerTTL = 5 * time.Minute

// slowRetry is how the checks of every cluster don't wait for a slow one:
// a check whose first try ran out of time answers at once with the
// cluster's last known state, its last answer that wasn't slow, or "slow"
// when it has none, which is kept for slowAnswerTTL like another answer;
// and asks again in the background with more time, whose answer takes its
// place. Under load a working API server, or a credential plugin's first
// run, can take longer than a first try, and one slow answer isn't a
// cluster that is down, nor one that changed.
type slowRetry[T any] struct {
	kept *util.TTLCache[T]
	last *util.TTLCache[T]
	sf   singleflight.Group
	// slow reports whether an answer is a slow one, and rechecking marks
	// one given while a background check runs (its Rechecking).
	slow       func(T) bool
	rechecking func(T) T
}

func newSlowRetry[T any](slow func(T) bool, rechecking func(T) T) *slowRetry[T] {
	return &slowRetry[T]{kept: util.NewTTLCache[T](slowAnswerTTL, 1000), last: util.NewTTLCache[T](lastAnswerTTL, 1000), slow: slow, rechecking: rechecking}
}

// keep keeps answer for key, for slowAnswerTTL, as remember does.
func (s *slowRetry[T]) keep(key string, answer T) {
	s.kept.Set(key, answer)
	s.remember(key, answer)
}

// remember notes answer, one that isn't slow, as key's last known state.
func (s *slowRetry[T]) remember(key string, answer T) {
	if !s.slow(answer) {
		s.last.Set(key, answer)
	}
}

// get is the answer kept for key: one given for a slow first try, or the
// background check's.
func (s *slowRetry[T]) get(key string) (T, bool) {
	return s.kept.Get(key)
}

// again is the answer for key, whose first try was slow: its last known
// state, or slow when it has none, marked as given while a background
// check runs, so the page asks again soon. It keeps it, and runs check in
// the background, one at a time per key; check's answer is kept in its
// place, unmarked, or the last known state again when check is slow too.
// check must end by itself: it runs on no request.
func (s *slowRetry[T]) again(key string, slow T, check func() T) T {
	answer := slow
	if last, ok := s.last.Get(key); ok {
		answer = last
	}
	answer = s.rechecking(answer)
	s.kept.Set(key, answer)
	util.SafeGoNamed("slow-cluster-check", func() {
		_, _, _ = s.sf.Do(key, func() (any, error) {
			got := check()
			if s.slow(got) {
				if last, ok := s.last.Get(key); ok {
					got = last
				}
			}
			s.keep(key, got)
			return nil, nil
		})
	})
	return answer
}

// detachedFrom is ctx's values (the user, the session) without its
// deadline or end, ending instead when life does (nil: never): for a check
// that outlives its request, not the server. done releases it.
func detachedFrom(ctx, life context.Context) (_ context.Context, done func()) {
	d, cancel := context.WithCancel(context.WithoutCancel(ctx))
	if life == nil {
		return d, cancel
	}
	stop := context.AfterFunc(life, cancel)
	return d, func() {
		stop()
		cancel()
	}
}

// ownChecksPass reports whether name is KubeGlass's current context and
// the health check KubeGlass runs on it (the circuit breaker's) passed the
// last time it ran.
func ownChecksPass(km *k8s.KubeManager, name string) bool {
	if km == nil || name == "" || name != km.CurrentContext() {
		return false
	}
	cb := km.CircuitBreakerFor(name)
	return cb != nil && !cb.LastCheck().IsZero() && cb.FailingSince().IsZero()
}
