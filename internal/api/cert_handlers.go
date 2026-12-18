// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//

import (
	"context"
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math"
	"net/http"
	"sort"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// CertInfo represents a single TLS certificate found in the cluster.
type CertInfo struct {
	Name string `json:"name"`

	Namespace string `json:"namespace"`

	// Source describes where the certificate was found.
	// One of: "secret", "cert-manager"
	Source string `json:"source"`

	// DNSNames lists the Subject Alternative Names (SANs) on the certificate.
	DNSNames []string `json:"dnsNames,omitempty"`

	// CommonName is the CN from the certificate subject.
	CommonName string `json:"commonName,omitempty"`

	// Issuer is the certificate issuer's common name.
	Issuer string `json:"issuer,omitempty"`

	// NotBefore is when the certificate becomes valid (absent when unknown).
	NotBefore time.Time `json:"notBefore,omitzero"`

	// NotAfter is the certificate expiry time (absent when unknown).
	NotAfter time.Time `json:"notAfter,omitzero"`

	// DaysRemaining is the number of days until expiry (negative = expired).
	DaysRemaining int `json:"daysRemaining"`

	// Status is a human-friendly status label. One of: "valid",
	// "expiring-soon", "expired", "not-yet-valid", "parse-error", and for a
	// cert-manager Certificate not issued yet "issuing", "issue-failed" or
	// "pending".
	Status string `json:"status"`

	// StatusReason is why a cert-manager Certificate isn't ready, from its
	// conditions.
	StatusReason string `json:"statusReason,omitempty"`

	// SerialNumber is the certificate serial number in hex.
	SerialNumber string `json:"serialNumber,omitempty"`

	// IsCA indicates whether this is a CA certificate.
	IsCA bool `json:"isCA"`

	// KeyAlgorithm is the public key algorithm (RSA, ECDSA, Ed25519).
	KeyAlgorithm string `json:"keyAlgorithm,omitempty"`

	// KeySize is the key size in bits (e.g. 2048, 4096 for RSA; 256, 384 for ECDSA).
	KeySize int `json:"keySize,omitempty"`

	// CertManagerIssuerRef is the cert-manager issuer reference, if applicable.
	CertManagerIssuerRef string `json:"certManagerIssuerRef,omitempty"`

	// CertManagerReady indicates the cert-manager Certificate's Ready condition.
	CertManagerReady *bool `json:"certManagerReady,omitempty"`

	// CertificateName is the cert-manager Certificate that manages it.
	CertificateName string `json:"certificateName,omitempty"`

	// SecretName is the Secret a cert-manager Certificate writes.
	SecretName string `json:"secretName,omitempty"`

	// ChainExpiresFirst is the certificate further up the chain in the
	// Secret's tls.crt that expires soonest, when that is before this one.
	ChainExpiresFirst *ChainCert `json:"chainExpiresFirst,omitempty"`
}

// ChainCert is a certificate of a chain, an intermediate or root.
type ChainCert struct {
	CommonName string    `json:"commonName"`
	NotAfter   time.Time `json:"notAfter"`
	Expired    bool      `json:"expired"`
}

// CertSummary holds statistics for the certificate dashboard.
type CertSummary struct {
	Total        int `json:"total"`
	Valid        int `json:"valid"`
	ExpiringSoon int `json:"expiringSoon"` // ≤30 days
	Expired      int `json:"expired"`
	ParseErrors  int `json:"parseErrors"`
	NotYetValid  int `json:"notYetValid"`
	// cert-manager Certificates not issued yet: issuing now, failed (and
	// retried later), or not started.
	Issuing     int `json:"issuing"`
	IssueFailed int `json:"issueFailed"`
	Pending     int `json:"pending"`
}

// CertResponse is the JSON envelope for GET /certificates.
type CertResponse struct {
	Certificates []CertInfo  `json:"certificates"`
	Summary      CertSummary `json:"summary"`
	// SkippedNamespaces are namespaces whose Secrets the user may not list.
	// Their cert-manager Certificates are listed when CertManager is "ok",
	// from the Certificate's status, without the x509 detail.
	SkippedNamespaces []string `json:"skippedNamespaces,omitempty"`
	// SecretsRefused means the user may list Secrets in none of the
	// namespaces asked about: the list is cert-manager's Certificates only.
	SecretsRefused bool `json:"secretsRefused,omitempty"`
	// CertManager says whether cert-manager's Certificates were read: "ok",
	// or why not ("notInstalled", "forbidden", "unavailable").
	CertManager string `json:"certManager"`
	// CertManagerSkippedNamespaces are namespaces whose cert-manager
	// Certificates the user may not list, when CertManager is "ok". Where
	// their Secrets were skipped too, nothing of the namespace is listed.
	CertManagerSkippedNamespaces []string `json:"certManagerSkippedNamespaces,omitempty"`
}

// CertHandler serves certificate dashboard data.
type CertHandler struct {
	clientset     kubernetes.Interface
	dynamicClient dynamic.Interface
	logger        zerolog.Logger
	// contextNamespace is the namespace a cluster's credentials are for
	// (KubeManager.ContextNamespace), read for a user who may not list
	// namespaces.
	contextNamespace func(contextName string) string
}

// NewCertHandler initializes a CertHandler.
func NewCertHandler(cs kubernetes.Interface, dc dynamic.Interface) *CertHandler {
	return &CertHandler{
		clientset:     cs,
		dynamicClient: dc,
		logger:        log.With().Str("component", "api-certs").Logger(),
	}
}

// WithContextNamespace gives the namespace of a cluster's credentials,
// whose Secrets and Certificates are read for a user who may list neither
// across the cluster nor the namespaces.
func (h *CertHandler) WithContextNamespace(ns func(contextName string) string) *CertHandler {
	h.contextNamespace = ns
	return h
}

// RegisterRoutes mounts certificate routes on the API router.
func (h *CertHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/certificates", h.handleListCertificates)
}

// handleListCertificates scans TLS secrets and cert-manager Certificate CRDs,
// parses x509 data, and returns a unified certificate inventory.
//
// GET /api/v1/certificates?namespace=&namespaces=a,b&status=
//
// Without a namespace it reads every namespace, or every one the user can
// list Secrets in when they may not list them cluster-wide, or else their
// kubeconfig context's when they may not list namespaces. cert-manager's
// Certificates are read apart, the same way, so a user who may not read
// Secrets gets their dates from the Certificates' status; it answers 403
// only when neither could be read.
func (h *CertHandler) handleListCertificates(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}
	statusFilter := r.URL.Query().Get("status")
	now := time.Now()
	fallback := ""
	if c := k8s.ClientsFrom(ctx); c != nil && h.contextNamespace != nil {
		fallback = h.contextNamespace(c.Context)
	}

	// 1. Scan kubernetes.io/tls Secrets
	cs := requestClientset(ctx, h.clientset)
	var certs []CertInfo
	skipped, _, err := eachReadableNamespace(ctx, cs, asked, fallback, func(ns string) error {
		secrets, err := cs.CoreV1().Secrets(ns).List(ctx, metav1.ListOptions{FieldSelector: "type=kubernetes.io/tls"})
		if err != nil {
			return err
		}
		for _, s := range secrets.Items {
			certs = append(certs, h.parseTLSSecret(s.Name, s.Namespace, s.Data["tls.crt"], now))
		}
		return nil
	})
	secretsRefused := errors.Is(err, errNoReadableNamespace)
	if err != nil && !secretsRefused {
		h.logger.Warn().Err(err).Msg("failed to list TLS secrets")
		formatResourceError(w, r, err, "secrets", "")
		return
	}

	// 2. Scan cert-manager Certificate CRDs
	cmCerts, cmSkipped, cmState := h.scanCertManagerCertificates(ctx, cs, asked, fallback, now)
	if secretsRefused && cmState != scannerOK {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"You can't list Secrets in any namespace this covers, so KubeGlass can't read the certificates. Pick a namespace you can read, or add the ones you use under Settings › Clusters › Allowed namespaces.")
		return
	}
	if secretsRefused {
		skipped = nil // all of them; SecretsRefused says so
	}
	certs = h.mergeCertManagerData(certs, cmCerts)

	// Apply status filter
	if statusFilter != "" {
		filtered := make([]CertInfo, 0, len(certs))
		for _, c := range certs {
			if c.Status == statusFilter {
				filtered = append(filtered, c)
			}
		}
		certs = filtered
	}

	// Sort: expired first, then expiring-soon, then by days remaining ascending
	sort.SliceStable(certs, func(i, j int) bool {
		return certSortKey(certs[i]) < certSortKey(certs[j])
	})

	// Build summary
	summary := CertSummary{Total: len(certs)}
	for _, c := range certs {
		switch c.Status {
		case "valid":
			summary.Valid++
		case "expiring-soon":
			summary.ExpiringSoon++
		case "expired":
			summary.Expired++
		case "parse-error":
			summary.ParseErrors++
		case "not-yet-valid":
			summary.NotYetValid++
		case "issuing":
			summary.Issuing++
		case "issue-failed":
			summary.IssueFailed++
		case "pending":
			summary.Pending++
		}
	}

	writeJSON(w, http.StatusOK, CertResponse{
		Certificates:                 ensureSlice(certs),
		Summary:                      summary,
		SkippedNamespaces:            skipped,
		SecretsRefused:               secretsRefused,
		CertManager:                  cmState,
		CertManagerSkippedNamespaces: cmSkipped,
	})
}

// certSortKey returns a sort key that orders certs by urgency.
func certSortKey(c CertInfo) int {
	switch c.Status {
	case "expired":
		return -10000 + c.DaysRemaining // most expired first
	case "issue-failed":
		return -5000
	case "expiring-soon":
		return c.DaysRemaining // soonest expiry first
	case "issuing", "pending":
		return 5000
	case "parse-error":
		return 100000
	default:
		return 10000 + c.DaysRemaining
	}
}

func (h *CertHandler) parseTLSSecret(name, namespace string, certPEM []byte, now time.Time) CertInfo {
	ci := CertInfo{
		Name:      name,
		Namespace: namespace,
		Source:    "secret",
	}

	if len(certPEM) == 0 {
		ci.Status = "parse-error"
		return ci
	}

	var chain []*x509.Certificate
	for rest := certPEM; ; {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		c, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			h.logger.Debug().Err(err).Str("secret", namespace+"/"+name).Msg("failed to parse x509 certificate")
			continue
		}
		chain = append(chain, c)
	}
	if len(chain) == 0 {
		ci.Status = "parse-error"
		return ci
	}

	// The certificate the Secret serves is the leaf, the first that isn't a
	// CA's: tls.crt may start with its CA. Its expiry is the status, as for
	// a client that builds its own path; one further up that expires first
	// is named apart.
	leaf := chain[0]
	for _, c := range chain {
		if !c.IsCA {
			leaf = c
			break
		}
	}
	for _, c := range chain {
		if c != leaf && c.NotAfter.Before(leaf.NotAfter) && (ci.ChainExpiresFirst == nil || c.NotAfter.Before(ci.ChainExpiresFirst.NotAfter)) {
			cn := c.Subject.CommonName
			if cn == "" {
				cn = c.Subject.String()
			}
			ci.ChainExpiresFirst = &ChainCert{CommonName: cn, NotAfter: c.NotAfter, Expired: now.After(c.NotAfter)}
		}
	}
	cert := leaf

	ci.CommonName = cert.Subject.CommonName
	ci.DNSNames = cert.DNSNames
	ci.Issuer = cert.Issuer.CommonName
	ci.NotBefore = cert.NotBefore
	ci.NotAfter = cert.NotAfter
	ci.IsCA = cert.IsCA
	ci.SerialNumber = cert.SerialNumber.Text(16)
	ci.KeyAlgorithm = cert.PublicKeyAlgorithm.String()
	ci.KeySize = keySize(cert)

	remaining := cert.NotAfter.Sub(now)
	ci.DaysRemaining = daysRemaining(remaining)

	switch {
	case now.After(cert.NotAfter):
		ci.Status = "expired"
	case now.Before(cert.NotBefore):
		ci.Status = "not-yet-valid"
	case remaining <= 30*24*time.Hour:
		ci.Status = "expiring-soon"
	default:
		ci.Status = "valid"
	}

	return ci
}

// daysRemaining is the whole days left, negative once it has expired: one
// that expired an hour ago is at -1, not 0.
func daysRemaining(remaining time.Duration) int {
	return int(math.Floor(remaining.Hours() / 24))
}

// keySize extracts the public key bit length.
func keySize(cert *x509.Certificate) int {
	switch pub := cert.PublicKey.(type) {
	case *rsa.PublicKey:
		return pub.N.BitLen()
	case *ecdsa.PublicKey:
		return pub.Curve.Params().BitSize
	default:
		// Ed25519 keys are always 256 bits.
		if cert.PublicKeyAlgorithm == x509.Ed25519 {
			return 256
		}
		return 0
	}
}

// cert-manager Certificate CRD scanning (best-effort)

var certManagerGVR = schema.GroupVersionResource{
	Group:    "cert-manager.io",
	Version:  "v1",
	Resource: "certificates",
}

// scanCertManagerCertificates lists cert-manager Certificates in the
// namespaces asked about, or the whole cluster, or else every namespace the
// user may list them in, as for the Secrets, and returns the namespaces
// where they were refused. It says whether they were read as
// VulnResponse.Scanner does: most clusters don't run cert-manager.
func (h *CertHandler) scanCertManagerCertificates(ctx context.Context, cs kubernetes.Interface, asked []string, fallback string, now time.Time) ([]CertInfo, []string, string) {
	dc := requestDynamic(ctx, h.dynamicClient)
	if dc == nil {
		return nil, nil, scannerNotInstalled
	}
	// RBAC refuses a list before the API server looks for the type, so a
	// user who may not list it everywhere would ask each namespace.
	if served, known := resourceServed(ctx, certManagerGVR); known && !served {
		return nil, nil, scannerNotInstalled
	}

	var certs []CertInfo
	skipped, _, err := eachReadableNamespace(ctx, cs, asked, fallback, func(ns string) error {
		list, err := dc.Resource(certManagerGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			return err
		}
		for _, item := range list.Items {
			certs = append(certs, certManagerCertInfo(item.Object, item.GetName(), item.GetNamespace(), now))
		}
		return nil
	})
	switch {
	case err == nil:
		return certs, skipped, scannerOK
	case errors.Is(err, errNoReadableNamespace):
		return nil, nil, scannerForbidden
	default:
		// cert-manager might not be installed - this is expected
		h.logger.Debug().Err(err).Msg("cert-manager certificates not available (this is normal if cert-manager is not installed)")
		return nil, nil, scannerState(err)
	}
}

// certCondition is a condition of a cert-manager Certificate.
type certCondition struct{ status, reason, message string }

// certManagerCertInfo reads a cert-manager Certificate.
func certManagerCertInfo(obj map[string]interface{}, name, namespace string, now time.Time) CertInfo {
	ci := CertInfo{
		Name:            name,
		Namespace:       namespace,
		Source:          "cert-manager",
		CertificateName: name,
	}

	spec, _ := obj["spec"].(map[string]interface{})
	status, _ := obj["status"].(map[string]interface{})

	// spec.secretName is required; the Certificate's name stands in for an
	// object that lacks it.
	ci.SecretName, _ = spec["secretName"].(string)
	if ci.SecretName == "" {
		ci.SecretName = name
	}

	// Extract issuer ref
	if issuerRef, ok := spec["issuerRef"].(map[string]interface{}); ok {
		kind, _ := issuerRef["kind"].(string)
		name, _ := issuerRef["name"].(string)
		ci.CertManagerIssuerRef = kind + "/" + name
	}

	// Extract DNS names from spec
	if dnsNames, ok := spec["dnsNames"].([]interface{}); ok {
		for _, d := range dnsNames {
			if s, ok := d.(string); ok {
				ci.DNSNames = append(ci.DNSNames, s)
			}
		}
	}

	// Extract common name from spec
	if cn, ok := spec["commonName"].(string); ok {
		ci.CommonName = cn
	}

	conditions := map[string]certCondition{}
	if list, ok := status["conditions"].([]interface{}); ok {
		for _, c := range list {
			m, _ := c.(map[string]interface{})
			typ, _ := m["type"].(string)
			st, _ := m["status"].(string)
			reason, _ := m["reason"].(string)
			message, _ := m["message"].(string)
			conditions[typ] = certCondition{status: st, reason: reason, message: message}
		}
	}
	if ready, ok := conditions["Ready"]; ok {
		isReady := ready.status == "True"
		ci.CertManagerReady = &isReady
		if !isReady {
			ci.StatusReason = conditionText(ready)
		}
	}

	// Parse notBefore / notAfter from status
	if nb, ok := status["notBefore"].(string); ok {
		if t, err := time.Parse(time.RFC3339, nb); err == nil {
			ci.NotBefore = t
		}
	}
	if na, ok := status["notAfter"].(string); ok {
		if t, err := time.Parse(time.RFC3339, na); err == nil {
			ci.NotAfter = t
		}
	}

	if ci.NotAfter.IsZero() {
		// Not issued yet: say what cert-manager is doing about it.
		_, failedBefore := status["lastFailureTime"].(string)
		issuing, hasIssuing := conditions["Issuing"]
		switch {
		case hasIssuing && issuing.status == "True":
			ci.Status, ci.StatusReason = "issuing", conditionText(issuing)
		case hasIssuing && issuing.reason == "Failed", failedBefore:
			ci.Status = "issue-failed"
			if hasIssuing && issuing.message != "" {
				ci.StatusReason = conditionText(issuing)
			}
		default:
			ci.Status = "pending"
		}
		return ci
	}

	remaining := ci.NotAfter.Sub(now)
	ci.DaysRemaining = daysRemaining(remaining)
	switch {
	case now.After(ci.NotAfter):
		ci.Status = "expired"
	case now.Before(ci.NotBefore):
		ci.Status = "not-yet-valid"
	case remaining <= 30*24*time.Hour:
		ci.Status = "expiring-soon"
	default:
		ci.Status = "valid"
	}
	return ci
}

// certNotIssued reports whether status is that of a cert-manager
// Certificate with no certificate yet.
func certNotIssued(status string) bool {
	return status == "issuing" || status == "issue-failed" || status == "pending"
}

// conditionText is a condition's message, or its reason when it has none.
func conditionText(c certCondition) string {
	if c.message != "" {
		return c.message
	}
	return c.reason
}

// mergeCertManagerData adds cert-manager metadata to the certificates read
// from the Secrets the Certificates write (spec.secretName), and lists the
// Certificates whose Secret wasn't read, which usually means not issued yet.
func (h *CertHandler) mergeCertManagerData(secretCerts, cmCerts []CertInfo) []CertInfo {
	cmIndex := make(map[string]*CertInfo, len(cmCerts))
	for i := range cmCerts {
		cmIndex[cmCerts[i].Namespace+"/"+cmCerts[i].SecretName] = &cmCerts[i]
	}

	merged := make(map[string]bool, len(cmCerts))
	for i := range secretCerts {
		key := secretCerts[i].Namespace + "/" + secretCerts[i].Name
		cm, ok := cmIndex[key]
		if !ok {
			continue
		}
		merged[key] = true
		// The x509 data from the Secret is the more exact; the Certificate adds who manages it.
		secretCerts[i].Source = "cert-manager"
		secretCerts[i].CertManagerIssuerRef = cm.CertManagerIssuerRef
		secretCerts[i].CertManagerReady = cm.CertManagerReady
		secretCerts[i].CertificateName = cm.CertificateName
		secretCerts[i].StatusReason = cm.StatusReason
		// A Secret with no certificate in it yet is the Certificate's Secret
		// before issuance, not a broken one: say what cert-manager is doing
		// and what the certificate is for.
		if secretCerts[i].Status == "parse-error" && certNotIssued(cm.Status) {
			secretCerts[i].Status = cm.Status
			secretCerts[i].DNSNames = cm.DNSNames
			secretCerts[i].CommonName = cm.CommonName
		}
	}

	for i := range cmCerts {
		if !merged[cmCerts[i].Namespace+"/"+cmCerts[i].SecretName] {
			secretCerts = append(secretCerts, cmCerts[i])
		}
	}
	return secretCerts
}
