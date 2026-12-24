# Keep optional AI advice outside the CLI

The CLI produces its audit and patch from repository files and explicit maintainer choices. Maintainers can share a reviewable summary with their existing coding agent to interpret ambiguous findings. A built-in model integration would make that handoff smoother, but using the existing agent gives maintainers control over what they share and keeps the same patch reproducible across agents.
