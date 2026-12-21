# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.

MODULE  := github.com/kubeglass/kubeglass
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
DATE    := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
IMAGE   ?= ghcr.io/kubeglass/kubeglass

LDFLAGS := -s -w \
	-X $(MODULE)/internal/version.version=$(VERSION) \
	-X $(MODULE)/internal/version.commit=$(COMMIT) \
	-X $(MODULE)/internal/version.buildDate=$(DATE) \
	-X $(MODULE)/internal/version.buildOrigin=makefile \
	-X $(MODULE)/internal/version.sourceIdentity=$(MODULE)@$(COMMIT)

# Dev builds relax OIDC issuer and audience checks for local identity providers.
DEV_LDFLAGS := $(LDFLAGS) -X $(MODULE)/internal/auth.devMode=true

.DEFAULT_GOAL := help

##@ Build

.PHONY: build
build: ui ## Build the UI and the kubeglass binary into bin/
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/kubeglass ./cmd/kubeglass

.PHONY: ui
ui: web/node_modules ## Build the UI into internal/frontend/dist (embedded by the binary)
	cd web && npm run build
	go run ./internal/frontend/precompress internal/frontend/dist

# Go code embeds the UI, so it must exist before Go can compile.
UI_DIST := internal/frontend/dist/index.html
$(UI_DIST):
	$(MAKE) ui

web/node_modules: web/package-lock.json
	cd web && npm ci
	@touch $@

.PHONY: image
image: ## Build the container image
	docker build --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT) \
		--build-arg BUILD_DATE=$(DATE) -t $(IMAGE):$(VERSION) .

##@ Develop

.PHONY: run
run: build ## Build and run against the current kubeconfig context
	./bin/kubeglass

.PHONY: demo
demo: build ## Build and run with sample data (no cluster needed)
	./bin/kubeglass --demo

.PHONY: dev
dev: $(UI_DIST) ## Run the backend on :8090, rebuilding on change when air is installed
	@if command -v air >/dev/null; then air; else go run -ldflags "$(DEV_LDFLAGS)" ./cmd/kubeglass; fi

.PHONY: dev-ui
dev-ui: web/node_modules ## Run the UI dev server on :3000, proxying the API to :8090
	cd web && npm run dev

##@ Check

.PHONY: check
check: lint test test-ui chart release-check ## Run everything CI runs, except e2e, fuzzing and the image build

.PHONY: lint
lint: web/node_modules $(UI_DIST) ## Lint Go and TypeScript
	golangci-lint run
	cd web && npm run lint && npm run typecheck

.PHONY: fmt
fmt: ## Format Go code
	golangci-lint fmt

.PHONY: test
test: $(UI_DIST) ## Run Go tests with the race detector
	go test -race ./...

.PHONY: test-ui
test-ui: web/node_modules ## Run UI unit tests
	cd web && npm test

.PHONY: fuzz
fuzz: $(UI_DIST) ## Fuzz each Go fuzz target for FUZZTIME (30s by default)
	scripts/fuzz.sh

.PHONY: e2e
e2e: web/node_modules ## Run Playwright tests against the UI dev server
	cd web && npm run test:e2e

.PHONY: chart
chart: ## Lint the Helm chart and check its manifests against the supported Kubernetes versions
	scripts/check-chart.sh

.PHONY: release-check
release-check: ## Check that Chart.yaml, CHANGELOG.md and the Argo CD example name the same release
	scripts/check-release.sh

.PHONY: vuln
vuln: ## Check Go dependencies for known vulnerabilities
	go run golang.org/x/vuln/cmd/govulncheck@latest ./...

##@ Other

.PHONY: clean
clean: ## Remove build output
	rm -rf bin tmp internal/frontend/dist web/node_modules/.vite

.PHONY: help
help: ## Show this help
	@awk 'BEGIN {FS = ":.*##"} /^[a-zA-Z_-]+:.*##/ {printf "  %-10s %s\n", $$1, $$2} /^##@/ {printf "\n%s\n", substr($$0, 5)}' $(MAKEFILE_LIST)
