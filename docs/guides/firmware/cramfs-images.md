# cramfs filesystem images

`inspect-artifact` and `extract-artifact` read cramfs filesystem images on macOS,
Linux and Windows. Older routers, cameras and set-top boxes often keep their root
filesystem in this format. REA does not mount the image, run anything from it, or
need another tool or administrator rights.

```sh
rea inspect-artifact ./rootfs.cramfs
rea extract-artifact ./rootfs.cramfs --output-root "$PWD/rootfs"
```

REA recognizes the image by its superblock at byte 0, or at byte 512 after a boot
block, not by its file name. Little-endian and big-endian images are both read.

## What the inventory lists

The root occurrence's `format_metadata` (`kind: "cramfs"`) has the byte order,
the superblock offset, the volume name, the declared size, the names of the
filesystem features, the edition, the declared block and inode counts, and counts
of directories, files, symbolic links and special nodes.

`checksum` is `matched` or `mismatched` when the image was compared with the
CRC-32 in its superblock. It is `null` when the image is cut or is a version 1
image, which has no checksum.

Every file, directory and symbolic link that the directory tree reaches is
listed. Its `format_metadata` (`kind: "cramfs-entry"`) has:

- `inode_offset`: the byte offset of the file's inode
- `mode`: the permission bits as a decimal number, including set-user-ID,
  set-group-ID and sticky. For example, `0755` is `493`
- `uid` and `gid`. cramfs keeps only the lowest 8 bits of the group
- `layout`, for files: `compressed`, `empty`, `sparse` when every block is a
  hole, `contiguous` or `fragmented` for blocks stored without compression, or
  `unknown` when the content cannot be read
- `name_hex`, only when the stored name is not UTF-8. The entry is then listed
  as `entry-<number>`

cramfs stores no times. Symbolic links have a `link_target` and are not
followed. Extraction writes only regular files. FIFOs, sockets and device nodes
are reported as omissions.

`compare_artifacts` reports changes to `mode`, `uid` and `gid`.

## What is not read

Coverage is `unknown`, with a limitation that says why, when:

- the image does not match its checksum
- a directory, file or link target cannot be read, or a directory is reached a
  second time
- the image is shorter than the superblock declares, or bytes follow the
  filesystem

The rest of the tree stays listed. A damaged compressed block is reported when
the file is read. An image that uses a feature REA does not know is refused as
unsupported.

## Limits

Set these per call with `artifact_limits.cramfs`:

| Field             | Default | Bounds                                      |
| ----------------- | ------- | ------------------------------------------- |
| `entry_count`     | 262,144 | Directory records followed                  |
| `directory_bytes` | 64 MiB  | Total size of the directories read          |
| `path_bytes`      | 64 MiB  | Total size of listed paths and link targets |
| `mapping_bytes`   | 64 MiB  | Block pointers read                         |

File sizes also count toward `artifact_limits.expanded_bytes`. Identical files
that share stored bytes each count. See
[limits and recovery](../../reference/limits-and-recovery.md).
