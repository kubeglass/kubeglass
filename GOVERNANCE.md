# KubeGlass governance

Discussions, decisions and code are all public. Project direction is not
decided in private channels. Roles come from sustained contributions, and
decisions are recorded in GitHub issues and pull requests so anyone can see why
something was done.

## Project roles

### Contributors

Anyone who contributes to the project in any form (code, documentation, bug
reports, reviews, community support) is a contributor. Contributors are
recognized in release notes and the project's contributor list.

To become a contributor, submit a pull request, file a well-documented issue,
or take part in discussions.

### Reviewers

Reviewers are contributors who have shown expertise in one or more areas of the
codebase. They can approve pull requests in those areas.

Reviewers:

- review pull requests for correctness, style and test coverage
- give constructive feedback promptly
- help mentor new contributors

To become a reviewer, give consistent, careful reviews over time. A maintainer
nominates you and the maintainer group decides by lazy consensus.

### Maintainers

Maintainers have full commit access and are responsible for the health and
direction of the project. They make the final decisions on technical matters,
releases and governance.

Maintainers:

- merge pull requests
- triage issues and manage the roadmap
- cut releases
- enforce the Code of Conduct
- onboard new reviewers and maintainers
- keep the project's security, licensing and conduct policies current

The current maintainers are listed in [MAINTAINERS.md](MAINTAINERS.md). The
[CODEOWNERS](https://github.com/kubeglass/kubeglass/blob/main/.github/CODEOWNERS)
file assigns reviews to the `@kubeglass/maintainers` team.

## How to become a maintainer

An existing maintainer nominates a new maintainer, and the current maintainer
group approves by lazy consensus (no objections within 7 days).

Criteria for nomination:

- sustained contributions over a significant period (typically 3 months or more)
- a deep understanding of the project's architecture and codebase
- a record of careful reviews and mentoring
- agreement with the project's goals and values
- regular participation in issue triage and community discussions

Maintainers who have been inactive for 6 months or more may be moved to
emeritus status by consensus of the remaining maintainers. Emeritus maintainers
are credited for their contributions but no longer have commit access. They can
return to active status by contributing again and being re-nominated.

## Decision-making

Most decisions are made by lazy consensus:

1. Someone makes a proposal in a GitHub issue or pull request.
2. The proposal stays open for discussion for a reasonable period (at least 72
   hours for significant changes).
3. If no maintainer objects, the proposal is accepted.
4. If a maintainer objects, discussion continues until there is consensus.

Significant decisions (architecture changes, major new features, governance
changes, creating a sub-project) need a discussion period of at least 7 days
and explicit approval from at least two maintainers.

### While there is one maintainer

KubeGlass has one maintainer today (see [MAINTAINERS.md](MAINTAINERS.md)).
Until there are two or more:

- Significant decisions are still proposed in a public issue or pull request
  and left open for at least 7 days. The maintainer then decides and writes
  down the reasoning in that issue or pull request.
- The rules above that need two maintainers or a vote apply from the day a
  second maintainer joins.
- Adding a second maintainer, preferably from a different organization, is a
  project goal (see [ROADMAP.md](ROADMAP.md)).

## Releases

Any maintainer may cut a release. Pushing a `v*` tag runs the release workflow,
which uses GoReleaser (see `.goreleaser.yml`). All CI checks must pass before a
release is tagged.

Security releases follow the process in [SECURITY.md](.github/SECURITY.md).

## Conflict resolution

If a conflict cannot be resolved within the project:

1. The people involved should first try to resolve it by talking directly.
2. If that fails, any of them may take it to the full maintainer group.
3. If the maintainers cannot reach consensus, they decide by vote.

## Code of Conduct

KubeGlass follows the
[Contributor Covenant Code of Conduct](.github/CODE_OF_CONDUCT.md).
Everyone taking part in the project, including maintainers, reviewers and
contributors, is expected to follow it.

Report violations as described in [CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md).

## Changes to governance

Changing this document requires a pull request, a discussion period of at
least 7 days, and approval from at least two-thirds of active maintainers
(the sole maintainer, while there is only one).
