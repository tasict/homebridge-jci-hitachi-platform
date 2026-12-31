# Releasing

Pushing a version tag starts [`release.yml`](.github/workflows/release.yml), which checks and builds the plugin, publishes it to npm and creates the GitHub Release with the version's section of [CHANGELOG.md](CHANGELOG.md).

## Releasing a version

1. Describe the changes under `[Unreleased]` in `CHANGELOG.md`, and commit everything to `master`.
2. Create the version: `patch` for fixes, `minor` for new features, `major` for breaking changes.

   ```sh
   npm version minor
   ```

   This lints and builds first. Then it raises the version in `package.json`, moves the `[Unreleased]` entries into a section for the new version, commits both and tags the commit. Nothing has left your computer yet.
3. Push the commit and its tag. This is what publishes the version.

   ```sh
   git push --atomic --follow-tags
   ```

4. Follow it on the [Actions page](https://github.com/tasict/homebridge-jci-hitachi-platform/actions/workflows/release.yml).

To undo step 2 before pushing: `git tag -d v1.9.0 && git reset --hard HEAD~1`.

### Beta versions

```sh
npm version preminor --preid=beta   # 1.8.0 → 1.9.0-beta.0
npm version prerelease              # 1.9.0-beta.0 → 1.9.0-beta.1
npm version minor                   # 1.9.0-beta.1 → 1.9.0
```

Push them the same way. A beta is published under npm's `beta` tag and marked as a pre-release on GitHub, so only those who ask for it get it (`npm install -g homebridge-jci-hitachi-platform@beta`). Its entries stay under `[Unreleased]` until the version itself is released.

### Trying the build

*Run workflow* on the Actions page checks, builds and packs `master` without publishing. The package is attached to the run.

## Setting up npm (once)

npm accepts the package from this workflow as a [trusted publisher](https://docs.npmjs.com/trusted-publishers), so there is no token to store or renew. It needs npm 11.15 or later and two-factor authentication on the npm account:

```sh
npm login
npm trust github homebridge-jci-hitachi-platform --repo tasict/homebridge-jci-hitachi-platform --file release.yml --allow-publish
```

Or on npmjs.com, in the package's *Settings* → *Trusted publishing*: GitHub Actions, user `tasict`, repository `homebridge-jci-hitachi-platform`, workflow `release.yml`, no environment, and allow `npm publish`.

**Do this right before the first release.** npm drops a new trusted publisher that hasn't published anything within 2 days.

Once a release has gone through, *Publishing access* → *Require two-factor authentication and disallow tokens* closes the other ways in.

## When a release fails

- **`build` failed.** Nothing was published. Fix it on `master`, then move the tag to the fix:

  ```sh
  git tag -d v1.9.0 && git push --delete origin v1.9.0
  git tag -a v1.9.0 -m 1.9.0 && git push --atomic origin master v1.9.0
  ```

- **`publish` failed with `ENEEDAUTH`.** The trusted publisher is missing, expired or doesn't match. Set it up again as above and choose *Re-run failed jobs*.
- **`github-release` failed.** The version is on npm already. Choose *Re-run failed jobs*.
- **The published version is broken.** npm never accepts the same version twice, so release a fix as the next patch version.
