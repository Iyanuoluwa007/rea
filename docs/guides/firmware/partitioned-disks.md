# Partitioned disk images

`inspect-artifact` and `extract-artifact` read raw disk images with an MBR or GPT
partition table, such as SD card images, router flash dumps and disks copied with
`dd`. REA lists each partition and extracts it as stored bytes. Nothing is
mounted.

```sh
rea inspect-artifact ./sdcard.img --json
rea extract-artifact ./sdcard.img --json
```

## Recognition

REA uses the file content, not the name. The first sector must end with the boot
signature `55 AA` and hold at least one plausible partition: valid status bytes, a
start inside the file, and no overlap between MBR entries. A hybrid ISO image is
reported as `iso9660`.

## Partitions

Members are named `partition-N.img`, with the numbers Linux uses. MBR primary
partitions are 1 to 4, logical partitions start at 5, and GPT partitions use their
position in the table.

Each member is hashed and identified like any other file, so an ext4 partition is
reported as [`ext4`](ext4-images.md). To list the files inside it, extract the
disk and inspect the partition.

Member `format_metadata` (kind `disk-partition`) gives the role, type, first
sector and size. MBR partitions also have the `active` flag. GPT partitions have a
name, unique identifier and attributes.

A partition that ends past the end of the file is listed without bytes. This
happens when an image was cut short.

## Disk metadata

Root `format_metadata` (kind `partitioned-disk`) records:

- `scheme`, `sector_size` and the MBR `disk_signature`.
- `unpartitioned`, the byte ranges no partition covers. Boot loaders are often
  stored there. In an extended partition, these ranges include the logical
  partition records.
- `extended_partitions`, the ranges of MBR extended partitions, which are not
  listed as members.
- `gpt`, with the disk identifier and the state of both header copies.
  `hybrid_mbr` is true when the MBR lists more than the protective entry.

REA reads GPT disks with 512-byte and 4096-byte sectors. If the primary GPT header
is damaged, REA uses the backup in the last sector and says so in a limitation. If
neither is valid, only the MBR entries are listed. A missing backup header alone
is recorded in `gpt.backup` and does not change coverage.

## Limits

The sizes of all listed partitions count toward `artifact_limits.expanded_bytes`,
so overlapping partitions count more than once. A GPT entry array can hold up to
1 MiB, and a disk can have up to 1,024 logical partition records.

Apple partition maps, BSD disklabels, LVM volumes and Windows dynamic disks are
not read.
