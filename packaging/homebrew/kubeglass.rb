# The formula to submit to homebrew/core, so that `brew install kubeglass`
# works without the tap. Homebrew builds it from the release's source
# tarball; CI builds it from each checkout (scripts/brew-formula-check.sh).
# After a release, set url and sha256 to that release's tarball.
class Kubeglass < Formula
  desc "Web console for Kubernetes clusters"
  homepage "https://kubeglass.com"
  url "https://github.com/kubeglass/kubeglass/archive/refs/tags/v1.1.0.tar.gz"
  sha256 "3eb17693262cdd84fe7e46b0e027388327d101abc4cfcf467be636509dfce441"
  license "AGPL-3.0-or-later"
  head "https://github.com/kubeglass/kubeglass.git", branch: "main"

  depends_on "go" => :build
  depends_on "node" => :build

  def install
    # The UI is built into internal/frontend/dist, which the binary embeds.
    cd "web" do
      system "npm", "install", *std_npm_args(prefix: false)
      system "npm", "run", "build"
    end
    system "go", "run", "./internal/frontend/precompress", "internal/frontend/dist"

    project = "github.com/kubeglass/kubeglass"
    ldflags = %W[
      -X #{project}/internal/version.version=v#{version}
      -X #{project}/internal/version.commit=#{tap.user}
      -X #{project}/internal/version.buildDate=#{time.iso8601}
      -X #{project}/internal/version.buildOrigin=homebrew
      -X #{project}/internal/version.sourceIdentity=#{project}@v#{version}
    ]
    ENV["CGO_ENABLED"] = "0"
    system "go", "build", *std_go_args(ldflags:), "./cmd/kubeglass"
  end

  test do
    assert_match "KubeGlass v#{version}", shell_output("#{bin}/kubeglass --version")

    # The demo needs no cluster. Its page loads the UI the build embedded.
    port = free_port
    pid = spawn bin/"kubeglass", "--demo", "--no-browser", "--port", port.to_s
    begin
      up = (1..30).any? do
        sleep 1
        quiet_system "curl", "-fs", "http://127.0.0.1:#{port}/healthz"
      end
      assert up, "kubeglass --demo didn't answer on port #{port}"
      assert_match %r{/assets/index-[\w-]+\.js}, shell_output("curl -fs http://127.0.0.1:#{port}/")
    ensure
      Process.kill("TERM", pid)
      Process.wait(pid)
    end
  end
end
