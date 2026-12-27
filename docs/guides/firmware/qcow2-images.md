# qcow2 disk images

`inspect-artifact` and `extract-artifact` read qcow2 files, the disk format of
QEMU, KVM and most cloud images. REA rebuilds the raw disk without mounting it or
running a disk tool.

```sh
rea inspect-artifact ./machine.qcow2 --json
rea extract-artifact ./machine.qcow2 --json
```

REA uses the file content, not the name. It reads versions 2 and 3, cluster sizes
from 512 bytes to 2 MiB, and zlib and zstd compressed clusters. The older QCOW
version 1 is refused.

## The disk

The inventory has one member, `disk.img`, with the size the header declares.
Clusters that are not allocated, or are marked as zero, read as 0.

These images are listed without disk bytes, and the member's limitation gives the
reason:

- An image with a backing file. It stores only what differs from that file.
- An encrypted image.
- An image that keeps its data in a separate file.
- An image with extended L2 entries, an unknown compression type or an
  incompatible feature REA does not know.

If the file ends inside a cluster, the missing bytes read as 0 and a limitation
says how many clusters are affected.

## Snapshots

Up to 256 internal snapshots are listed with their name, creation time and saved
memory size. Only the current disk is extracted, so an image with snapshots has
`unknown` coverage.

## Metadata

Root `format_metadata` (kind `qcow2`) records the version, disk and cluster size,
compression and encryption type, and the `dirty` and `corrupt` flags.
`backing_file` gives the name and format of the backing file. The name can contain
user and folder names of the machine that made the image.

`clusters` counts the stored, compressed, zero and unallocated clusters. It is
null when the disk is not read. REA does not check the reference counts.

## Limits

The declared disk size counts toward `artifact_limits.expanded_bytes`, which
defaults to 500 times the file size and at least 256 MiB. A nearly empty image can
declare much more. Raise the limit to at least the size in `details.reader_limit`:

```sh
rea inspect-artifact ./machine.qcow2 --json \
  --artifact-limits '{"expanded_bytes":137438953472}'
```

Extraction writes the whole disk, so check the free space first.
