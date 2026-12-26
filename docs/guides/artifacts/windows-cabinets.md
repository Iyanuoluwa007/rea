# Windows cabinets

`inspect-artifact` and `extract-artifact` read Windows cabinet (`.cab`) files
offline. Drivers, updates and older installers use this format. The cabinet is
inventoried as a container, and each packed file is a member that can be hashed,
classified and extracted.

```bash
rea inspect-artifact package.cab --detail complete --json
rea extract-artifact package.cab --output-root /absolute/new/directory --json
```

Detection reads the header, so the file name does not matter. Version 1 cabinets
are read. InstallShield `.cab` files use another format and are not recognized.

## What is reported

The root's `format_metadata` (`kind: "cabinet"`) gives the declared and actual
sizes, folder and file counts, set number and position, the names of the previous
and next cabinet, and the location of an embedded signature. REA does not verify
the signature.

Each member's `format_metadata` (`kind: "cabinet-entry"`) gives its index, stored
name, folder, offset in the decompressed folder, compression, attributes and
modification time. The format stores that time without a time zone.

Names are read as UTF-8 when they are valid UTF-8, and as Windows-1252 otherwise.
Names read as Windows-1252 also have `stored_name_hex`. An older cabinet can use
another code page, which the file does not record.

A member is listed as `unnamed/<index>.bin` when its name is unsafe, too long, or
already used (ignoring case), or when it is marked as UTF-8 but is not valid.

## Compression

| Method  | Members               |
| ------- | --------------------- |
| None    | Extracted             |
| MSZIP   | Extracted             |
| LZX     | Listed, without bytes |
| Quantum | Listed, without bytes |

Block checksums are checked when a member is read. A block without a checksum, or
in a cabinet that reserves bytes in each block, is not checked.

## Cabinet sets

A large set can be split over several cabinets. REA reads one cabinet at a time.
A member that continues in another cabinet is listed without bytes, and so is
every member of a folder that starts in an earlier cabinet.

## Coverage

Coverage is `complete` when every member can be read and every byte belongs to a
table, a data block, a member or the signature. Otherwise it is `unknown`, with a
limitation.

## Limits

A cabinet can declare up to 1,048,576 data blocks. This release has no runtime
override for this limit. Member bytes share `artifact_limits.expanded_bytes`. A
folder is one compressed stream, so members that overlap also count the bytes
that must be decompressed again to reach them.
