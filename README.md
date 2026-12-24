# VIRAN CI

Public CI runner for testing exact commits from the private `mfeyziaz-web/viran` repository.

## Security model

- Runs only through manual `workflow_dispatch`; no `pull_request`, `push`, or fork-triggered workflow receives private-repository credentials.
- Checks out one exact 40-character commit SHA from the private VIRAN repository.
- Uses a repository secret named `VIRAN_READ_TOKEN` for read-only access to the private source.
- Does not upload source files, caches, or build artifacts.
- Does not deploy Workers or modify Cloudflare resources.
- The private source is present temporarily on the GitHub-hosted runner while tests execute. Workflow logs are public because this repository is public; do not add commands that print source files or secrets.

## Required setup

Before running the workflow, create a fine-grained GitHub token restricted to the private `mfeyziaz-web/viran` repository with **Contents: Read-only** permission. Add it as an Actions repository secret in this repository named:

`VIRAN_READ_TOKEN`

Never paste the token into chat, workflow files, commits, or logs.

After the workflow is available on `main`, open **Actions → VIRAN private-source CI → Run workflow**, enter the exact VIRAN commit SHA, and start the run. Confirm all three jobs succeed for that exact SHA.
