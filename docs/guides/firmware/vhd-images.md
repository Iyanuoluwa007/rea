# VHD disk images

`inspect-artifact` and `extract-artifact` read Virtual Hard Disk files (`.vhd`),
the format of Virtual PC, Hyper-V generation 1 and Azure disks. REA rebuilds the
raw disk without mounting it or running a disk tool.

```sh
rea inspect-artifact ./machine.vhd --json
rea extract-artifact ./machine.vhd --json
```

## Recognition

REA uses the file content, not the name. A dynamic or differencing VHD starts
with the `conectix` cookie. A fixed VHD is a raw disk followed by a 512-byte
footer. When the first sector ends with the boot signature `55 AA`, as on any
partitioned disk, REA reads the end of the file and accepts a footer with a valid
checksum. A fixed VHD without that signature, such as an empty one, is not
recognized. A fixed VHD whose first bytes are another format REA knows, such as an
ext4 filesystem without a partition table, is reported as that format.

VHDX files are a different format and are not read.

## The disk

The inventory has one member, `disk.img`, with the size the footer declares.

| Disk type    | `disk.img`                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------- |
| Fixed        | The stored bytes before the footer                                                            |
| Dynamic      | Stored blocks in disk order. Unused blocks, and sectors a block bitmap leaves out, read as 0. |
| Differencing | Listed without bytes, because its contents depend on the parent VHD                           |

REA does not read partition tables, so `disk.img` can be reported as a plain
file.

## Metadata

Root `format_metadata` (kind `vhd`) records the disk type, disk and original
size, creation time, creator application and host, geometry, saved state and
unique identifier. Identifiers are shown in stored byte order.

- `blocks` gives the block size, block table and number of stored blocks of a
  dynamic or differencing disk.
- `parent` gives the name, identifier, time and path locators of a differencing
  disk's parent. The paths can contain user and folder names of the machine that
  made the file.
- `footer_source` is `start-copy` when the footer at the end is missing or
  damaged and REA used the copy at the start of a dynamic disk.

A checksum that does not match, a damaged footer, or extra bytes before the
footer of a fixed disk is reported as a limitation and makes coverage `unknown`.

## Limits

The declared disk size counts toward `artifact_limits.expanded_bytes`, which
defaults to 500 times the file size and at least 256 MiB. A nearly empty dynamic
disk can declare much more. Raise the limit to at least the size in
`details.reader_limit`:

```sh
rea inspect-artifact ./machine.vhd --json \
  --artifact-limits '{"expanded_bytes":137438953472}'
```

Extraction writes the whole disk, so check the free space first.

REA refuses a file when a block, the block table or the data of a fixed disk
lies outside the file.
