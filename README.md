# gmail-draft-link-cleaner

Google Apps Script that unwraps Gmail redirect links in your drafts.

Drafts created through Claude's Gmail connector (and possibly other Gmail MCP/API tools) come out
with every link rewritten to a Google redirect:

```
https://www.google.com/url?q=https://github.com/hl7ch/ch-ems/pull/98&source=gmail&ust=1795870503068000&sa=E
```

instead of `https://github.com/hl7ch/ch-ems/pull/98`. The `ust` parameter is an expiry timestamp, so
once it has passed, recipients land on Google's "you are being redirected" warning page.

This script runs every minute, looks at drafts changed since its last run, and rewrites such links
back to their target in the `text/plain` and `text/html` parts. Attachments and all other MIME parts
are left untouched, byte for byte. A draft keeps its draft ID; only its underlying message ID changes.

## Install (about 5 minutes)

1. Sign in with the Google account whose drafts should be cleaned and go to
   <https://script.google.com>. Click **New project**.
2. Open **Project Settings** (gear icon) and tick **Show "appsscript.json" manifest file in editor**.
3. Back in the **Editor**, replace the contents of `appsscript.json` with the file from this repo
   (it enables the advanced Gmail service and sets the scopes), and replace `Code.gs` with
   [`Code.gs`](Code.gs). Save.
4. Choose **`selfTest`** in the function dropdown and click **Run**. Grant the requested
   permissions (Gmail modify, manage triggers). Check the execution log for two lines:
   - `Unwrap test: OK`
   - `API test: OK - the Gmail API keeps links clean. Safe to run install().`

   If the second line says **PROBLEM**, the Gmail API itself is wrapping links in your setup; don't install.
5. Run **`install`**. This creates a time-driven trigger that runs `cleanDrafts` every minute.

To stop it, run **`uninstall`** (or delete the trigger under **Triggers**).

## Notes

- **Delay:** up to about a minute after a draft is created or changed. If a draft is open in Gmail's
  compose window during that minute, Gmail's autosave can overwrite the cleaned version (or the
  other way round). Reopen the draft after a minute to be safe.
- **Loop guard:** a draft is rewritten at most 3 times per 6 hours, and only when it actually
  contains a wrapped link.
- **Quota:** 1,440 short runs per day. That fits easily in a Google Workspace account's daily trigger
  runtime quota; free Gmail accounts have a much tighter quota.
- **Scope:** any `https://www.google.com/url?q=<http(s) URL>…` link in a draft is unwrapped,
  including ones pasted from elsewhere.
- Logs: **Executions** in the Apps Script editor.

## Files

- `Code.gs`: the script (`cleanDrafts`, `install`, `uninstall`, `selfTest`)
- `appsscript.json`: manifest (V8 runtime, advanced Gmail service v1, OAuth scopes)

## License

[Apache License 2.0](LICENSE)
