# PHP archives (PHAR)

A PHAR packs a PHP application into one file, such as `composer.phar`. REA lists
and extracts its members without running PHP.

```sh
rea inspect-artifact ./tool.phar --json
rea extract-artifact ./tool.phar --json
```

REA recognizes a PHAR by its content, so the file name does not matter. The PHP
code at the start, called the stub, can have any length.

## What REA reports

For the archive:

- the stub size, the manifest range, the API version and the alias;
- the signature type, value and range, and whether a hash signature matches the
  file;
- the range of the serialized metadata, if there is any.

For each member: its stored name, sizes, compression, permissions, time in UTC,
CRC-32 and the range of its own serialized metadata.

PHP can unserialize this metadata, which has been used in attacks. REA gives only
its position and does not decode it.

## What can be extracted

| Storage | Result                             |
| ------- | ---------------------------------- |
| Stored  | Extracted, checked against CRC-32  |
| DEFLATE | Extracted, checked against CRC-32  |
| bzip2   | Listed, content reported as unread |

Members with a missing, unsafe, repeated or undecodable name are listed by index.
The stored name stays in their metadata.

Coverage is `unknown`, with the reason, when a member cannot be read, the
signature is damaged or does not match, or bytes belong to no member.

## Not covered

- OpenSSL signatures are located, but not verified. That needs the separate public
  key file.
- A PHAR that was compressed as a whole is a gzip or bzip2 file. Decompress it
  first.
- PHARs in tar or ZIP form are read as tar or ZIP files.
- An unsigned PHAR is recognized only when its manifest starts within the first
  bytes that REA reads to recognize a file.

## Limits

The manifest can hold up to 16 MiB. This limit has no runtime override. The
unpacked size of all members counts toward `artifact_limits.expanded_bytes`. See
[limits and recovery](../../reference/limits-and-recovery.md).

## Verification

Every file in the official `composer.phar` (849 files) and PHPUnit 11 PHAR (1,602
files) was compared with what PHP 8.3.6 reads from it, and all contents matched.
Both SHA-512 signatures matched too. Small archives written by PHP cover the other
signature types, folders, permissions and metadata.
