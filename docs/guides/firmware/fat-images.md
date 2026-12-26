# FAT filesystem images

`inspect-artifact` and `extract-artifact` read FAT12, FAT16 and FAT32 filesystem
images on macOS, Linux and Windows. EFI system partitions, the boot image of an
install disc, floppy images and the storage partitions of many devices are common
examples. REA does not mount the image, run anything from it, or need another
tool or administrator rights.

```sh
rea inspect-artifact ./efisys.bin
rea extract-artifact ./efisys.bin --output-root "$PWD/efisys"
```

REA recognizes the image by its boot sector, not by its file name. The
filesystem must start at byte 0. A disk image that starts with a partition table
is not recognized; copy the partition out of it first.

## What the inventory lists

The root occurrence's `format_metadata` (`kind: "fat"`) has the `variant`
(`fat12`, `fat16` or `fat32`), the OEM name, volume label and serial number, the
sector and cluster sizes, the cluster count, the declared size, and counts of
directories and files.

Every file and directory that the directory tree reaches is listed under its
long name when it has a valid one, otherwise under its short name. Its
`format_metadata` (`kind: "fat-entry"`) has:

- `first_cluster`: `0` for an empty file
- `attributes`: the attribute byte as a decimal number. Read-only is 1, hidden 2,
  system 4, directory 16 and archive 32
- `modified_local`: the stored date and time, which has no time zone, or `null`
  when it is not a real date
- `layout`, for files: `contiguous`, `fragmented`, `empty`, or `unknown` when the
  content cannot be read
- `name_hex`, only when the short name is not UTF-8, because the image does not
  record its code page. The entry is then listed as `entry-<number>`

For a `fragmented` file, `source_location` covers only the first stored run.

`compare_artifacts` reports changes to `attributes`.

## What is not read

- Deleted files, unused clusters and the second allocation table
- exFAT and NTFS volumes
- Creation and access times

Coverage is `unknown`, with a limitation that says why, when:

- a cluster chain ends early, loops, or points outside the volume
- a directory is reached a second time
- two files use the same cluster. Only the first one listed can be read
- the image is shorter than the boot sector declares, or bytes follow the
  filesystem

The rest of the tree stays listed.

## Limits

Set these per call with `artifact_limits.fat`:

| Field             | Default | Bounds                                              |
| ----------------- | ------- | --------------------------------------------------- |
| `entry_count`     | 262,144 | Directory records followed                          |
| `directory_bytes` | 64 MiB  | Total size of the directories read                  |
| `path_bytes`      | 64 MiB  | Total size of listed paths                          |
| `mapping_bytes`   | 64 MiB  | Allocation table bytes read, and 4 per cluster step |

File sizes also count toward `artifact_limits.expanded_bytes`. See
[limits and recovery](../../reference/limits-and-recovery.md).
