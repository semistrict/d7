# Move local threads from T3 Code

Finish any running work and quit T3 Code, including its background server. Open Dockyard 7 on the same computer and choose **Move threads**. Choose **Not now** to defer the move until the next launch.

Dockyard 7 looks in `~/.t3/userdata` for local V2 threads, including archived threads. It keeps existing Dockyard projects and history. A progress bar shows how far the move is. A library of several gigabytes takes a minute or more, and longer if you already have threads in Dockyard 7. Keep free space of about three times the size of `~/.t3/userdata/statev2.sqlite`. Leave both apps alone until the move finishes.

Dockyard 7 backs up your data and reads every imported thread before removing any from T3 Code. The removal also shrinks T3 Code's database. Workspace files and Git worktrees stay in place. Provider sign-ins, app settings, scheduled tasks, and remote servers stay separate. If you linked this machine to Dockyard 7, imported threads sync like your other local threads.

## Recover a backup

The completion dialog shows a folder under `~/.d7/userdata/thread-backups`. Each move gets its own folder. Keep it private. The database backups contain the full application databases, which can include sensitive account information.

- `t3.sqlite` holds the original T3 Code database.
- `dockyard.sqlite` holds the previous Dockyard 7 database if one existed.
- `attachments` contains copies of files belonging to the moved threads, if any.

If the move stops early, both apps can have copies. Check both before retrying. Dockyard 7 stops on a conflicting thread ID to avoid overwriting either history.

To restore a whole database, quit both apps and their servers. Save a separate copy of the current data directory first. Move aside `statev2.sqlite` and any matching `-wal` and `-shm` files in the app you want to restore. Copy its backup into that directory as `statev2.sqlite`. Restore missing files from the backup's `attachments` folder into the app's `attachments` folder. Reopen the app. A restore returns that app to the time of the backup, so keep the newer copy until you have checked your work.
