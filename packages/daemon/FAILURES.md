# Cloud sync failure catalogue

A file doesn't sync, or you add a way that sync can fail.

The app and the CLI already say what happened and what to do (`packages/app/src/lib/cloud-folder-stuck-copy.ts`, `packages/cli/src/commands/folder-sync-stuck-copy.ts`).
**Copy details**, where a row has it, gives the reason and what is left to recover. The place in the code is `site` in the log's `a sync operation failed and was isolated to its document`.
`src/failure-classes.ts` holds every reason, and whether the person or we have to act.
This page has only what those three leave out.

## A file is stuck: what its row doesn't say

| Reason | What to know |
|---|---|
| `conflict` | Where Cloud deleted the page, **Keep this computer's version** makes a new page, and **Accept their deletion** moves the file to the sync trash. Where it was deleted here, **Keep file deleted** deletes the page in Cloud. If either side changes while the person decides, both are loaded again. A file that isn't UTF-8 can't be merged, so **Keep both as separate files** stores it beside the page |
| `cloud-open-too-large`, `cloud-edit-too-large` | Shortening the text may not help, because the page's edit history counts too. That is why the row asks for new pages |
| `page-too-large`, `page-not-utf8` | **Keep as read-only file** takes the editable page away from everybody in the brain. It goes to Cloud's trash |
| `path-refused` | Starting sync again can't clear it. The path has to be a regular file inside the folder again: no link, no folder, no loop. If an attachment already is one, the longer name that sync needs for a conflict copy or a move may not fit: shorten its name or a folder's |
| `permission` | It can also be an ignore file that can't be read. Then nothing that it might exclude is read or sent, until it can be read again |
| `name-refused` | A new file with a refused name is only on this computer. A page that synced before keeps its last text in Cloud, and the edits wait: the next name that Cloud takes sends them to that same page. An attachment that is deleted under the refused name is deleted in Cloud too. If the file is replaced and renamed while sync is off, sync can't tell that it is the same one, and the old page can be deleted |
| `name-clash` | Both files can be here, or this one here and the other only in Cloud. A review that keeps saying that part of the cloud couldn't be checked can have a cause of the same kind without this row: two pages or folders in Cloud whose names differ only in how an accent is written, also among the folders above. Find the two before you rename one |
| `name-unsupported-here` | On Windows, check each folder in the path too. If the file synced before and only its local path is too long now, shorten the local path: a new name in Cloud doesn't help |
| `cloud-rejected` on an attachment | A new file has **Try again**, and so has a changed one whose bytes Cloud refused twice: there the next edit helps too. Any other refused change has no such button, and more edits don't free it: that takes the synced bytes back, or a change in Cloud. Before you retry a renamed one, look whether the file was deleted here, because the retry then deletes it in Cloud too |
| `not-uploader` | Only the account that started the upload can finish it, on this computer. **Upload with this account** asks Cloud again if it refused even that account, and takes over an old upload that has no account recorded |
| `changes-too-often` | It clears after a quiet minute. Starting sync again starts the minute anew |
| `local-copy-damaged` | The bytes changed while size and time stayed the same. The file is damaged, or a program changed it and kept the time. Save a copy outside the folder and compare before you replace anything |
| `cloud-copy-damaged` | **Report problem** names the check that failed: the download is missing, the download doesn't match, or the upload didn't match |
| `cloud-removed-by-member`, `cloud-folder-deleted` | The local file stays until the person chooses **Upload again** or moves it away |
| `inbound-floor` | The chosen folder counts too: `auth.json` in a synced `.codex` folder is held back |

**Sync tries again by itself** while the row says so, as it mostly does for `unreachable` and `resident-limit`.
All tries of one page share one budget, which survives a restart, so starting the app again doesn't make it try more often. Only a page that waits for capacity (`resident-limit`, `cloud-edit-capacity`) gets one more try from it.
A page whose tries have run out opens again when its bytes, its text in Cloud or the app's version changes.
A wait also ends when a deletion in Cloud or a move of the file settles what the failed write was for. An edit made here since then keeps it going.
Attachments and links have waits of their own. A new or changed link that was refused because the account may not edit is sent again right after a restart. A refused deletion isn't: Cloud's link comes back.

## Is the change in Cloud?

- **"Couldn't confirm this file reached the cloud" means that it may be there.**
  The answer got lost. Look for the page in the brain, also under another name, and compare the two before you change either.
- **A row about a deletion that wasn't sent has no local copy to offer.** While sync still tries, don't delete the page in the app: sync keeps a page that has newer edits in Cloud, and that deletion doesn't.
- **A page that never arrived here has none either.** Look at the recovery details before you tell somebody that their file is safe.

## An excluded file still has a row

A page with unsent work that becomes ignored keeps its record, and nothing is retried.
A row without such work can be gone after the next start, so an empty list doesn't show that the file reached Cloud. Note the details first.
Take it back into sync before you choose **Try again**, **Check again** or a side of the conflict.
A download into an ignored place is a favour: if it fails, the row can go away on the next start without a file having arrived.

## Disk full, brain full

- **`disk-full` pauses both directions** until the folder's disk, the one with the sync records and the one that downloads go to have room for the downloads that wait and a little more. `disk-full.kept` in the log says how much is missing, not on which disk, or `unmeasurable` with an error code when a disk can't be read.
- **A full brain stops attachment uploads for the whole folder, changed files too,** and they go on by themselves once there is space. A page that it refuses stops only itself, until somebody chooses **Try again** or changes the file. A single file that is refused for its size or for the workspace's quota stops only itself too.

## What fails without a word

These show no row on purpose, so look in the log.

- A folder walk or a watcher event that failed. The next full look at the folder makes up for it.
- Files of Git and of OpenKnowledge itself (`.git`, `.openknowledge`), and files that are skipped only because an editor uses such a name for a moment.
- A change that arrives while the folder is still busy, or a save or rename from before the owning account has signed in. It waits for the next pass.

## Known gaps

- **A new file can take over a deleted page.**
  While sync runs and doesn't know when one of the two files was made, because the disk doesn't say or its record holds nothing, it recognizes a file that was moved and edited by its inode alone, and the system gives a freed inode to new files. The deletion then looks like a rename, unless another new file has the page's text.
  A stricter rule would turn a rename with an edit into a deletion and a new page (`src/rename-detect.ts`).
- **A synced file that is replaced by a link out of the folder shows no row at once.**
  The row comes at the next start, with the next change in Cloud, or after **Try again**.

## Add a failure

1. Add the place to `FailureSite` in `src/failure-classes.ts`, and see what `classifyFailure` makes of the error there: the same error means something else while a page is being opened.
2. For a new reason, extend `CLOUD_FOLDER_STUCK_REASONS` (`packages/core/src/desktop-bridge.ts`), `DEFAULT_OWNER` and `FAILURE_FIXTURES`.
   The type check and `failure-classes.test.ts` refuse a reason that lacks one of them.
3. Say in the app and in the CLI what the person can do, in the two files named at the top. Never promise a local file for a download that didn't arrive.
   `folder-sync status` shows the detail that `classifyFailure` gives and the advice below it, so test it with that detail. Only where every detail of a reason says what to do by itself, add the reason to `ADVICE_IN_THE_DETAIL`. A code that needs words in the terminal gets them in `stuckCodeCopy`.
4. Add a line here only for what those words can't say.
