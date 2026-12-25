# syntax=docker/dockerfile:1
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.

# Build:
#   docker build --build-arg VERSION=v1.0.0 --build-arg COMMIT=$(git rev-parse --short HEAD) \
#     --build-arg BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) -t kubeglass .

# Base images are pinned by digest so a build is reproducible; Dependabot
# keeps the digests current.

# The UI build writes to internal/frontend/dist, which the Go binary embeds.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS frontend
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
# tsc checks the tests too, and some of them read the cases the Go tests use
# (each file a web test imports from internal/; cmd/kubeglass/dockerfile_test.go).
COPY internal/podstatus/testdata/cases.json /src/internal/podstatus/testdata/
COPY internal/api/testdata/rbac-matrix.json /src/internal/api/testdata/
COPY internal/api/testdata/route-timeouts.json /src/internal/api/testdata/
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS backend
ARG TARGETOS
ARG TARGETARCH
ARG VERSION=dev
ARG COMMIT=unknown
ARG BUILD_DATE=unknown
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY scripts/third-party-licenses.sh ./scripts/
COPY --from=frontend /src/internal/frontend/dist ./internal/frontend/dist/
# The licenses and notices of the Go modules and npm packages in the binary.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    sh scripts/third-party-licenses.sh /out/licenses && \
    cp internal/frontend/dist/third-party-licenses.txt /out/licenses/web-ui.txt
# Gzip the UI so the binary embeds about a third of the bytes.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go run ./internal/frontend/precompress internal/frontend/dist
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath \
    -ldflags "-s -w \
      -X github.com/kubeglass/kubeglass/internal/version.version=${VERSION} \
      -X github.com/kubeglass/kubeglass/internal/version.commit=${COMMIT} \
      -X github.com/kubeglass/kubeglass/internal/version.buildDate=${BUILD_DATE} \
      -X github.com/kubeglass/kubeglass/internal/version.buildOrigin=dockerfile \
      -X github.com/kubeglass/kubeglass/internal/version.sourceIdentity=github.com/kubeglass/kubeglass@${COMMIT}" \
    -o /out/kubeglass ./cmd/kubeglass

# No shell or package manager: only the binary, CA certificates, time zone
# data and a nonroot user.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

ARG VERSION=dev
ARG COMMIT=unknown
ARG BUILD_DATE=unknown

LABEL org.opencontainers.image.title="KubeGlass" \
      org.opencontainers.image.description="Web console for Kubernetes clusters" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.revision="${COMMIT}" \
      org.opencontainers.image.source="https://github.com/kubeglass/kubeglass" \
      org.opencontainers.image.url="https://github.com/kubeglass/kubeglass" \
      org.opencontainers.image.documentation="https://kubeglass.com/docs/" \
      org.opencontainers.image.vendor="The KubeGlass Authors" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.base.name="gcr.io/distroless/static-debian13:nonroot"

COPY --from=backend /out/kubeglass /kubeglass
COPY --from=backend /out/licenses /licenses/
COPY LICENSE /licenses/LICENSE

# A container must listen on all of its interfaces for port publishing to
# work. KUBEGLASS_IN_CONTAINER makes the warning about that advise
# publishing the port on 127.0.0.1, where bind_address would cut -p off.
ENV KUBEGLASS_BIND_ADDRESS=0.0.0.0 \
    KUBEGLASS_IN_CONTAINER=1

USER nonroot:nonroot
VOLUME /home/nonroot/.kubeglass/data
EXPOSE 8090

# For Docker and Compose. Kubernetes uses the /healthz and /readyz probes in the Helm chart.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/kubeglass", "--healthcheck"]

ENTRYPOINT ["/kubeglass"]
