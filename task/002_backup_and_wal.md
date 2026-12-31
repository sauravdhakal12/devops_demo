# Problem
How to backup properly so data recovery is easy? Just a dump is not enough, we will have larger data-loss window. In out table, if we remove all rows from "scores" table, can we recovery to just that point?

# Solution
Enabled Point-in-Time Recovery in psql using two parts:
- A physical base backup (pg_basebackup) taken as a starting snapshot.
- Continuous Write-Ahead Log archiving (wal_level=replica, archive_mode=on) saved into a separate backup volume (pgbackups).

To recover after deleting all rows from scores, started a separate temporary psql container loaded with the base backup, recovery.signal,
restore_command, and recovery_target_time set right before the deletion. PostgreSQL replayed the Write-Ahead Log up to that exact timestamp, stopped before the
DELETE, removed recovery.signal, and promoted itself with the before_mistake row intact.
