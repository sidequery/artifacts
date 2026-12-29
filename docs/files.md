# Artifact files

Use file storage when an app needs uploads, attachments, or downloadable results.
Files persist independently of source revisions. Publishing an app makes its files
readable through the public app; public viewers cannot upload or delete them.

## Upload and download from an app

Hosted artifacts and the managed local server support persistent files without
requiring artifacts server code. Import `artifactFiles` from `sidequery/artifacts`:

```tsx
const file = await artifactFiles.upload(selectedFile);
const page = await artifactFiles.list(); // { files, cursor? }, up to 100 entries
const next = page.cursor ? await artifactFiles.list({ cursor: page.cursor }) : null;
const contents = await artifactFiles.read(file.id); // Blob
await artifactFiles.download(file.id); // ask the host to start a browser download
await artifactFiles.delete(file.id);
```

`upload` accepts a `File` or `Blob`, with optional `{ name, signal }`. `read` accepts
`{ signal }`. Each file has an opaque `id`, original `name`, byte `size`, MIME `type`,
and ISO `uploaded` timestamp. Uploads create new files even when names match. Each
file may be at most 25 MiB. Empty files are supported. Upload failures require a
new upload request; multipart/resumable uploads are not part of this API.

## Ownership and sharing

Files belong to **library + workspace + artifact name**, matching the artifact's
database identity. Private libraries isolate users; the team library shares files.
Source changes, archived previews, source restores, and URL renames all use the
same live files. Files are not embedded in source history or source downloads.
Deleting a file does not change the artifact source. Treat deletion as permanent.

Public standalone artifacts can list and download their files, but cannot upload
or delete through their public URL. Publishing an artifact therefore exposes its
files for reading. Private standalone views use the same library authorization
as the gallery. Plain file-based previews without the hosted/managed server do
not have persistent file storage; their SDK calls report that files are unavailable.

## MCP file transfers

The `artifact_files` MCP tool accepts `{ name?, version_id?, request }`. Requests are
`{ operation: "list", cursor? }`, `{ operation: "upload", name, size, type }`, or
`{ operation: "download" | "delete", id }`. Upload/download return
`{ file, url, expires }`; list returns `{ files, cursor? }`. Upload bytes using HTTP
PUT with exactly the declared `Content-Length`; the response is `201 { file }`.
Download with HTTP GET. File bytes never go through MCP or `artifactFetch`'s 256 KiB
JSON bridge. The SDK performs transfers automatically, without sending cookies.

Transfer URLs are bearer capabilities valid for five minutes. An upload URL is
single-use; a download URL can be reused until it expires or the file is deleted.
Do not publish or log these URLs. Restricting a formerly public artifact does not
revoke already issued download URLs immediately; they expire within five minutes.
Downloads are forced attachments with a sandbox policy, including uploaded HTML.
The gallery and standalone wrapper initiate downloads outside the artifact iframe;
MCP views ask the chat host to open the download link. The host may decline it.

## Deployment

The canonical Wrangler configuration binds `FILES` to the `canvas-files` R2 bucket
and adds the SQLite `CanvasFiles` Durable Object (`FILE_BACKENDS`). On Cloudflare,
create the R2 bucket before deploying (`bun x wrangler r2 bucket create canvas-files`), or change
the bucket name to a deployment-owned bucket. The `v4` Durable Object migration
creates the supervisor class; it does not alter existing artifact databases.

On a standalone workerd host the R2 binding stores files in the host's local
data directory. In a cluster the files live in the cluster bucket. The local
host needs no Cloudflare account or credentials. To retain files from a
previous celld installation, [migrate its store](workerd-migration.md) first.
Generated `ArtifactServer` isolates do not receive the bucket or transfer
credentials.

MCP file transfers need the deployment origin in the resource's `connectDomains`;
the server advertises it when file storage is configured. Gallery and standalone
frames allow connections only to the transfer path. If Cloudflare Access or a
reverse proxy protects every path, exempt `/api/artifact/files/transfer/*` from its
interactive login requirement: those routes validate their own short-lived grants.
Keep all management and grant-creation routes protected. Configure proxy upload
limits to accept 25 MiB.

See [the file artifact example](../examples/files.artifact.tsx).
