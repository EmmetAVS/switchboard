# Manual updates

Installation owners review early-access updates manually. The dashboard shows GitHub’s latest listed release and compares its version string with the running version. It does not order versions or verify signatures. A tag without a GitHub release may not appear there.

## Verify the signed release

The release signing identity is `switchboard-release`. The [OpenSSH public key](../.switchboard/release-signing.pub) has fingerprint `SHA256:lM8nKaEOn3PbS/apD9/Md+mEYFFemGudaSIcweCjE4I`. The [allowed-signers file](../.switchboard/allowed_signers) limits that identity to the Git signing namespace.

Before trusting the key, confirm its fingerprint with the maintainer through a separate channel you already trust. A key and fingerprint obtained only from an unverified release do not establish its authenticity. Stop if the maintainer cannot confirm the fingerprint.

Use Git 2.34 or newer with OpenSSH’s `ssh-keygen` installed. In a clone of the official public upstream, set the release tag, full release commit hash, and fingerprint to the values confirmed through the maintainer’s trusted channel. When updating an existing installation, confirm that the intended version is newer than the version you are running. Stop if the maintainer names a different version or commit, or if the update would downgrade your installation.

```sh
release_tag=v0.5.0
release_commit='REPLACE_WITH_MAINTAINER_CONFIRMED_FULL_COMMIT_HASH'
release_fingerprint='SHA256:lM8nKaEOn3PbS/apD9/Md+mEYFFemGudaSIcweCjE4I'
release_ref="refs/tags/$release_tag"
verify_dir=$(mktemp -d) &&
  test "$(ssh-keygen -E sha256 -lf .switchboard/release-signing.pub | awk '{ print $2 }')" = "$release_fingerprint" &&
  awk 'NR == 1 { print "switchboard-release namespaces=\"git\" " $1 " " $2 }' \
    .switchboard/release-signing.pub > "$verify_dir/allowed_signers" &&
  cmp -s "$verify_dir/allowed_signers" .switchboard/allowed_signers &&
  git fetch --no-tags origin "$release_ref:$release_ref" &&
  git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$verify_dir/allowed_signers" \
    verify-tag "$release_ref" &&
  test "$(git cat-file tag "$release_ref" | awk '/^$/ { exit } /^tag / { print substr($0, 5) }')" = "$release_tag" &&
  test "$(git rev-parse --verify "${release_ref}^{commit}")" = "$release_commit"
```

Proceed only if the commands succeed and Git reports a good signature for `switchboard-release` with the expected fingerprint. These checks verify the signer, the annotated tag’s embedded name, and the commit it ultimately references. Review that exact commit before you deploy.

## Review and deploy the update

1. Read the release notes and compare the source to the repository connected to your Worker. Keep your D1 binding, Worker secrets, and optional resources. Use the release-specific procedure if the installed repository has a different history. Make a recoverable D1 backup and retain the setup secret and any optional R2 data before deployment.
2. Check the selected update on a review branch. Merge only when the build and release checks pass. Cloudflare Workers Builds deploys changes to its configured production branch. After a deploy, verify sign-in, a connector read, and existing data. The running Worker applies forward schema migrations when needed.
3. If the update fails, pause further changes and follow the release’s recovery guidance. Rolling back a Worker version does not restore databases or files. Restore data only from a verified compatible backup when needed.

Cross-version upgrades and restores need a disposable rehearsal for the versions involved before this procedure is offered to early-access users.

[Git tag verification](https://git-scm.com/docs/git-verify-tag) · [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
