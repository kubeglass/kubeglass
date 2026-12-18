// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"math/rand/v2"
	"time"
)

// Jitter returns d randomly adjusted by up to ±25%, so that many clients
// retrying after the same failure do not all reconnect at the same moment.
func Jitter(d time.Duration) time.Duration {
	if d <= 0 {
		return d
	}
	quarter := int64(d / 4)
	if quarter == 0 {
		return d
	}
	return d + time.Duration(rand.Int64N(2*quarter+1)-quarter) //nolint:gosec // not security sensitive
}
