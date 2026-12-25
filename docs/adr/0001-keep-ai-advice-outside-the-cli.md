# Keep optional AI advice outside the CLI

The CLI produces its suggestions, status and patches from repository files, GitHub and explicit maintainer choices. The judgment, such as which area to start with and how to write a check, is left to the maintainer's own coding agent, which reads the guide that `start` prints. A built-in model integration would make that smoother, but using the existing agent gives maintainers control over what they share and keeps the same output reproducible across agents.
