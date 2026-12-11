# Recovering the EZOffer app release

GitHub Pages is only the public showcase. A working Pages deployment does not
confirm that signup, the dashboard or the Telegram backend is live.

## If GHCR denies the release

1. Read the failing image job. Successful registry login and build do not
   confirm an uploaded manifest. A failed push must stay visible as a failed
   release; do not deploy an unknown older digest.
2. A package administrator should check that the existing container package
   grants this repository Actions write access. The source and revision labels
   on new builds are helpful provenance, not a permissions override for an
   existing package.
3. If authorized by the operator, the existing Fly app can be updated without
   repairing GHCR first. Dispatch **Deploy app** on `main` and opt into
   **Fly-only**. This builds the same reviewed commit remotely using the
   existing Fly secret. A successful push CI on the exact current revision is
   required. It does not run or report a successful GHCR upload.
   Leaving the checkbox off preserves the usual sequence and gates.
4. Stop if Fly access, account limits or the existing app/volume are unclear.
   Keep the existing persistent data volume and single-machine SQLite layout.
   Do not create accounts, rotate secrets, attach a card or create a new
   instance as a workaround.
5. Verify the Fly rollout and public health after it finishes. Do not infer
   application recovery from image build success or from GitHub Pages alone.

See [GitHub Packages access control](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)
and [Fly deploy](https://fly.io/docs/flyctl/deploy/).
