# repo-protection

Applies the same protection settings to every repo you own on a forge, so a collaborator can't push, release, or publish anything without your approval. Only GitHub has settings so far.

## What it sets on GitHub

-   **Pull requests:** ensures that only collaborators can open them.
-   **Pages** (only on repos that have Pages): ensures that Pages deploys only from GitHub Actions and that the `github-pages` environment only allows the default branch, so pushing to a `gh-pages` branch or deploying from any other branch can't change the site.
-   **Releases:** ensures that releases are immutable, so a published release's files and tag can't change.
-   **`default-branch-protection` ruleset** (public repos only): creates or updates a ruleset that blocks pushing to, merging into, creating, deleting, or force-pushing the default branch, and that requires pull requests into it to be squash-merged with one approval and every review thread resolved. On repos with a `package.json`, the ruleset also requires the `tests (macos-latest)`, `tests (ubuntu-latest)`, and `tests (windows-latest)` checks to pass.
-   **`tag protection` ruleset** (public repos only): creates or updates a ruleset that blocks creating, moving, or deleting any tag.
-   **Old rulesets** (public repos only): ensures that the `gh-pages` and `dev protection` rulesets are deleted.

Repo admins bypass both rulesets, so in practice only you can change the default branch or tags.

The rulesets live in [`src/github-rulesets`](./src/github-rulesets) as the JSON GitHub's API takes. Edit them there and re-run to update every repo.

## Usage

1. Make sure you have the `gh` GitHub CLI installed and authenticated (https://github.com/cli/cli#installation, `gh auth login`)
2. Clone this repo
3. Run `npm ci` in this repo
4. run `npm start github`

Try a run on a few repos before applying it everywhere:

```sh
npm start github -- --limit 3
```

Each run records the repos it finished in a state file in your temp directory and skips them on the next run, so after a crash or a `--limit` run, run it again to pick up where it stopped. A repo with a failed setting isn't recorded, so the next run retries it. Once every repo is finished the state file is deleted, so the run after that covers every repo again.
