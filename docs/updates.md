# Manual updates

Installation owners review early-access updates manually. The dashboard shows GitHub’s latest listed release and compares its version string with the running version. It does not order versions or verify signatures. A tag without a GitHub release may not appear there.

## Verify the signed release

The release signing identity is `switchboard-release`. The [OpenSSH public key](../.switchboard/release-signing.pub) has fingerprint `SHA256:lM8nKaEOn3PbS/apD9/Md+mEYFFemGudaSIcweCjE4I`. The [allowed-signers file](../.switchboard/allowed_signers) limits that identity to the Git signing namespace.

Before trusting the key, confirm its fingerprint with the maintainer through a separate channel you already trust. A key and fingerprint obtained only from an unverified release do not establish its authenticity. Stop if the maintainer cannot confirm the fingerprint.

From a Git clone of the official public upstream, set `release_fingerprint` to the value confirmed through that channel. These commands validate the key and allowed-signers entry, fetch the specific tag, and check its signature. Use the intended release tag if you are verifying a later version.

```sh
release_tag=v0.5.0
release_fingerprint='SHA256:lM8nKaEOn3PbS/apD9/Md+mEYFFemGudaSIcweCjE4I'
verify_dir=$(mktemp -d) &&
  test "$(ssh-keygen -E sha256 -lf .switchboard/release-signing.pub | awk '{ print $2 }')" = "$release_fingerprint" &&
  awk 'NR == 1 { print "switchboard-release namespaces=\"git\" " $1 " " $2 }' \
    .switchboard/release-signing.pub > "$verify_dir/allowed_signers" &&
  cmp -s "$verify_dir/allowed_signers" .switchboard/allowed_signers &&
  git fetch --no-tags origin "refs/tags/$release_tag:refs/tags/$release_tag" &&
  git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$verify_dir/allowed_signers" \
    verify-tag "$release_tag"
```

Proceed only if the commands succeed and Git reports a good signature for `switchboard-release` with the expected fingerprint. Review the source referenced by that verified tag.

## Review and deploy the update

1. Read the release notes and compare the source to the repository connected to your Worker. Keep your D1 binding, Worker secrets, and optional resources. Use the release-specific procedure if the installed repository has a different history. Make a recoverable D1 backup and retain the setup secret and any optional R2 data before deployment.
2. Check the selected update on a review branch. Merge only when the build and release checks pass. Cloudflare Workers Builds deploys changes to its configured production branch. After a deploy, verify sign-in, a connector read, and existing data. The running Worker applies forward schema migrations when needed.
3. If the update fails, pause further changes and follow the release’s recovery guidance. Rolling back a Worker version does not restore databases or files. Restore data only from a verified compatible backup when needed.

Cross-version upgrades and restores need a disposable rehearsal for the versions involved before this procedure is offered to early-access users.

[Git tag verification](https://git-scm.com/docs/git-verify-tag) · [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
