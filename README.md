# textarea.my sync

Browser extensions for Chrome and Firefox that save and share named
[`textarea.my`](https://textarea.my) documents through one secret GitHub Gist.

If another device saves a document while you are editing it, the next sync
(every 30 seconds, on save, or from **Check for updates**) merges its changes
into yours line by line. Incoming lines are wrapped in `<<<<<<< incoming` /
`>>>>>>> incoming` markers and tinted blue; where both sides changed the same
lines, your version stays and the incoming one follows it inside the markers.
Delete the markers once you have reviewed the changes.

Shared extension code is in `extension-shared/`.

```sh
make sync-extensions
make test
make -C chrome-extension package
make -C firefox-extension package
```

GitHub receives the document URL, which contains the document text. Secret
Gists are unlisted, not encrypted. Do not use this for secrets.
