# `@arnilo/prism-extensions/keyring`

Credentials slot package for [Prism](https://github.com/ashiqrniloy/prism). Claims the `credentials`
slot with the OS keyring or an encrypted file, resolves `keyring:` refs, stores host-captured
secrets and OAuth tokens, and delegates `env:` refs to the kernel default.

## Install

```sh
bun add @arnilo/prism-extensions
```

## Use

```ts
import keyring from "@arnilo/prism-extensions/keyring";
import hyper from "@arnilo/prism-ai/hyper";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model: "hyper/hyper",
  packages: [
    keyring({ backend: "os", service: "prism" }),
    hyper({ apiKey: "keyring:hyper" }),
  ],
});
```

Without the package, the kernel's default resolver only reads `env:` refs and has no `store`, so a
`secret` host request answers `unavailable`. With it, `keyring:` refs read and write the backend and
the `secret` request persists.

## Config

| key | type | default | meaning |
| --- | --- | --- | --- |
| `backend` | `"os"` \| `"file"` | `"os"` | `os` uses the platform keyring (Secret Service, Keychain, Credential Manager). `file` uses the scrypt/AES-256-GCM vault at `file.path`. Host or user scope only. |
| `service` | string | `"prism"` | OS keyring service name. |
| `file.path` | string | — | Encrypted vault path, required for `backend: "file"`. Created owner-only (`0600`, parent `0700`) on first write. The whole `file` key is host or user scope only. |
| `file.keyRef` | `env:`/`keyring:` ref | — | Ref holding the vault passphrase, required for `backend: "file"`. A literal passphrase is rejected (`secret_literal`). The ref must resolve to a stable value. |
| `namespace` | `"none"` \| `"principal"` | `"none"` | Scope private keyring refs to the caller's principal. Host or user scope only. |
| `shared` | string[] | `["kilo", "openai-codex"]` | Keyring names available to every caller in principal mode. Supply the full list to override the default. Host or user scope only. |

Set config through the code instance (`keyring({ backend: "file", file: { path, keyRef } })`) or
through `AgentConfig.packageConfig` (which wins). The factory-only `probe` option is a test seam and
cannot come from a manifest.

## Per-principal secrets

Set `namespace: "principal"` to let two users store different credentials at the same ref, such as
`keyring:mail`. Reads, writes, and deletes use the principal supplied by the host. Use a stable
`kind` and `id` pair that is unique across all tenants using the resolver. The backend derives a
private name from that pair. The package reserves names starting with `p/` for internal use.

Use `shared` for host-wide keys and refs used by background workers without a session. List names
without the `keyring:` prefix. The default list preserves the shipped Kilo and OpenAI Codex login
refs. Outside-run logins can write shared refs. To provision a private grant, pass the live tool
context or provider request when writing through the package credentials API. Without a principal,
private reads return `undefined` and private writes and deletes throw `KeyringUnavailableError`.

Existing unscoped entries remain readable in principal mode when their names are shared. Provision
private entries for each principal when switching modes. Keep the backend accessible only to trusted
host code, including any resolver using the same service or vault path.

## Behaviour

- **Claim, never throw.** Setup always calls `prism.slots.credentials.provide(...)`. When the OS
  keyring is unavailable (no Secret Service, CI) or the encrypted file cannot be opened, it records
  `status.note("warn", …)` and still claims the slot, so `agent.models` keeps working and a
  credential problem never turns into an unknown slot.
- **Fail closed, never a plaintext fallback.** With no backend, `keyring:<name>` reads answer
  `undefined` (the asking package then fails with `credential_unavailable`), and `store`/`delete`
  throw `KeyringUnavailableError` (`code: "keyring_unavailable"`). Nothing silently writes a
  plaintext file.
- **Cost.** The OS backend makes one native read per `resolve`; there is no cache. The file backend
  decrypts the vault at setup and serves reads from memory; each read makes one `stat` of the file and
  decrypts again only when another writer changed it (device, inode, size, or `mtimeMs` differ), so a
  rotated OAuth token written by another process is seen on the next read.
- **Concurrent writes keep every entry.** Writes on one encrypted store run one at a time. Every
  write on the encrypted or plaintext file store (and `rotateEncryptedCredentialStorePassphrase`)
  takes an exclusive lock file `<path>.lock` (`0600`, holding the writer's pid and the time, no
  credential data), reloads the vault if another handle or process changed the file, applies its
  change to that vault, writes atomically, and removes the lock. Waiting for the lock is bounded by
  the store option `lockTimeoutMs` (default 10,000 ms; the plaintext store waits with a synchronous
  sleep); past it the write fails with `CredentialStoreError` code `credential_store_busy` and the
  file is unchanged. A lock file older than 60 s was left by a writer that died and is replaced. The
  lock serializes writers on one host; it is not a network-filesystem lock.
- **Envelope format.** The encrypted vault is a JSON envelope `{ version: 2, kdf: { algorithm:
  "scrypt", N, r, p, salt, keyLength }, cipher: { algorithm: "aes-256-gcm", iv }, ciphertext }`. Version 2
  binds associated data into the GCM tag: the label `"prism-keyring-vault:v2"` and every KDF field,
  salt included. The KMS envelope (`encryptWithHostKms`) is version 2 too and binds
  `"prism-keyring-kms:v2"` plus the wrapped DEK. A ciphertext relabelled or moved into another
  envelope fails with `CredentialDecryptError`. Version-1 envelopes (no associated data) still
  decrypt; a version-1 vault is rewritten as version 2 on its next write. The DEK is zeroed even
  when `wrapKey` throws or times out.
- **KDF cost.** New vaults use scrypt N = 2^17, r = 8, p = 1 (`DEFAULT_SCRYPT_N`, OWASP 2024):
  128 MiB and about 0.5 s per derivation on a desktop CPU, about 2.8× the old default (N = 2^15).
  A derivation runs at setup, on every write, and on a read after another writer changed the file.
  Vaults written at a lower N (down to `MIN_SCRYPT_N`, 2^14) keep opening at their stored N until
  the next write. A host lowers the cost with the store option `scrypt: { N }`.
- **Durable writes.** Every file write goes to a temporary file that is fsynced, renamed over the
  vault, and followed by an fsync of the directory (POSIX), so a crash after a write returns leaves
  the new file on disk.
- **Two claimants fail closed.** Two packages providing `credentials` fail the load with
  `SlotConflictError` until `AgentConfig.slots.credentials` names an owner.
- **Secrets never surface.** A value the kernel stores joins the agent's redaction set, so it is
  masked in events, `inspect()`, status notes, and errors. `inspect()` shows only the backend kind and
  the service name.
- **The native addon is lazy.** `@napi-rs/keyring` is imported only when the OS backend is used, so
  an agent without this package (or with `backend: "file"`) never loads it.

## Named exports

The backends stay public for hosts that manage a store themselves: `createKeychainCredentialStore`,
`probeKeychainAvailability`, `createFileCredentialStore`, `openEncryptedCredentialStore`,
`createEncryptedCredentialStore`, `rotateEncryptedCredentialStorePassphrase`, the KMS envelope
helpers, the credential-store errors (`CredentialStoreError`, `CredentialDecryptError`,
`CredentialStoreUnavailableError`, `KeyringUnavailableError`, …), the OAuth row adapters
(`createOAuthCredentialStoreAdapter`, `createOAuthCredentialSink`, `createStoredCredentialResolver`),
and `createKeyringCredentialResolver` — the slot implementation this package claims, which a host can
build over a store it opened itself to run an OAuth login outside a run.

## License

MIT

## Optional peer

The OS backend requires the optional peer `@napi-rs/keyring` (`bun add @napi-rs/keyring`). The encrypted-file backend needs no native peer.
