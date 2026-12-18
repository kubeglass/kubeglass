// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"crypto/tls"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/rs/zerolog/log"
)

// defaultTLSReloadInterval is how often the server looks at its
// certificate and key files for a new pair.
const defaultTLSReloadInterval = 30 * time.Second

// certReloader serves the key pair in two files, and a new pair once the
// files change, such as one cert-manager renewed in a Secret the kubelet
// updates in the pod: no restart needed. The files are looked at during a
// handshake at most once an interval; os.Stat follows the symlinks a
// mounted Secret swaps.
type certReloader struct {
	certFile, keyFile string
	interval          time.Duration
	now               func() time.Time

	mu      sync.Mutex
	cert    *tls.Certificate
	stamp   [2]fileStamp // of the files cert was read from
	checked time.Time
	warned  bool // about a pair that didn't load, since the last that did
}

// fileStamp tells a file that changed from one that didn't.
type fileStamp struct {
	mod  time.Time
	size int64
}

// newCertReloader reads the pair, and fails as start-up should when it
// doesn't load.
func newCertReloader(certFile, keyFile string, interval time.Duration) (*certReloader, error) {
	r := &certReloader{certFile: certFile, keyFile: keyFile, interval: interval, now: time.Now}
	stamp, err := r.stamps()
	if err != nil {
		return nil, err
	}
	pair, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("loading the TLS certificate and key: %w", err)
	}
	r.cert, r.stamp, r.checked = &pair, stamp, r.now()
	return r, nil
}

// stamps are the files' stamps now.
func (r *certReloader) stamps() ([2]fileStamp, error) {
	var out [2]fileStamp
	for i, path := range []string{r.certFile, r.keyFile} {
		fi, err := os.Stat(path)
		if err != nil {
			return out, fmt.Errorf("reading the TLS certificate and key: %w", err)
		}
		out[i] = fileStamp{mod: fi.ModTime(), size: fi.Size()}
	}
	return out, nil
}

// GetCertificate is tls.Config.GetCertificate: the pair last read, read
// again first when the interval has passed and the files changed. A new
// pair that doesn't load, such as a certificate copied before its key,
// leaves the last good one served, with one warning.
func (r *certReloader) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if now := r.now(); now.Sub(r.checked) >= r.interval {
		r.checked = now
		r.reload()
	}
	return r.cert, nil
}

// reload reads the pair again if its files changed. r.mu is held.
func (r *certReloader) reload() {
	stamp, err := r.stamps()
	if err == nil && stamp == r.stamp {
		return
	}
	if err == nil {
		var pair tls.Certificate
		if pair, err = tls.LoadX509KeyPair(r.certFile, r.keyFile); err == nil {
			r.cert, r.stamp, r.warned = &pair, stamp, false
			log.Info().Str("cert", r.certFile).Msg("TLS certificate changed on disk; serving the new one")
			return
		}
	}
	if !r.warned {
		r.warned = true
		log.Warn().Err(err).Str("cert", r.certFile).Str("key", r.keyFile).
			Msg("The TLS certificate or key changed on disk but doesn't load; still serving the last one that did")
	}
}
