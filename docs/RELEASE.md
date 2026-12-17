# Release

1. Run `npm test` and `npm run lint`.
2. Run `npm pack` and install the result in a temporary consumer outside the repository.
3. Confirm the tree contains no secrets.
4. Commit the release.
5. Create an annotated or lightweight tag that matches `package.json`. Do not move an existing tag.
6. Push the branch and the new tag.
7. Create a GitHub Release for that tag.

Do not publish to the npm registry while `private` remains `true`.

Consumers roll back by installing the previous tag or commit.
