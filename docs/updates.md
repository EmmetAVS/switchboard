# Manual updates

Early-access updates are reviewed by the installation owner. Releases are Git tags signed with the maintainer’s SSH release key. Before installing an update, obtain the public key and its fingerprint from the project’s release instructions and verify the fingerprint through the maintainer’s trusted channel.

1. Fetch the specific version from the official public upstream. Verify the annotated tag with `git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile=/path/to/allowed-signers verify-tag vX.Y.Z`. The allowed-signers file uses OpenSSH’s principal and public key format. The command must report a good signature for the expected key. Stop if the release, key, or signature cannot be verified.
2. Read the release notes and compare the source to the repository connected to your Worker. Keep your D1 binding, Worker secrets, and optional resources. Use the release-specific procedure if the installed repository has a different history. Make a recoverable D1 backup and retain the setup secret and any optional R2 data before deployment.
3. Check the selected update on a review branch. Merge only when the build and release checks pass. Cloudflare Workers Builds deploys changes to its configured production branch. After a deploy, verify sign-in, a connector read, and existing data. The running Worker applies forward schema migrations when needed.
4. If the update fails, pause further changes and follow the release’s recovery guidance. Rolling back a Worker version does not restore databases or files. Restore data only from a verified compatible backup when needed.

[Git tag verification](https://git-scm.com/docs/git-verify-tag) · [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
