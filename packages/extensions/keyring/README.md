# `@arnilo/prism-extensions/keyring`

Credentials slot package for [Prism](https://github.com/ashiqrniloy/prism). Claims the `credentials`
slot with the OS keyring, an encrypted file or a remote secret manager, resolves `keyring:` refs, stores host-captured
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
| `backend` | `"os"` \| `"file"` \| `"none"` | `"os"` | `os` uses the platform keyring (Secret Service, Keychain, Credential Manager). `file` uses the AES-256-GCM vault at `file.path`, protected by a passphrase or by your KMS. `none` opens no local store, for a host that reads only `remote` names. Host or user scope only. |
| `service` | string | `"prism"` | OS keyring service name. |
| `file.path` | string | — | Encrypted vault path, required for `backend: "file"`. Created owner-only (`0600`, parent `0700`) on first write. The whole `file` key is host or user scope only. |
| `file.keyRef` | `env:`/`keyring:` ref | — | Ref holding the vault passphrase. The `file` backend needs exactly one of `file.keyRef` and `file.kms`. A literal passphrase is rejected (`secret_literal`). The ref must resolve to a stable value. |
| `file.kms` | `"service"` | — | Wrap the vault's data key with the `keyring.kms` service instead of a passphrase. See [KMS vault](#kms-vault). |
| `namespace` | `"none"` \| `"principal"` | `"none"` | Scope private keyring refs to the caller's principal. Host or user scope only. |
| `shared` | string[] | `["kilo", "openai-codex"]` | Keyring names available to every caller in principal mode. Supply the full list to override the default. Host or user scope only. |
| `remote` | `{ [name]: { backend, path, field?, version? } }` | `{}` | Names read from Vault, AWS or Google Cloud instead of the local store. See [Remote secrets](#remote-secrets). Host or user scope only. |
| `backends` | `{ vault?, aws?, gcp? }` | `{}` | Connection settings of the remote backends. Host or user scope only. |
| `remoteCacheMs` | integer ≥ 0 | `300000` | How long a remote value is served from memory. `0` asks the backend on every read. Host or user scope only. |

Set config through the code instance (`keyring({ backend: "file", file: { path, keyRef } })`) or
through `AgentConfig.packageConfig` (which wins). These options exist only in code and cannot come from
a manifest: `kms` (a `HostKms`, see below), and the test seams `probe`, `loadAwsSecretsManager` and
`loadGoogleAuth`.

## KMS vault

With `file.kms: "service"` no passphrase exists, on disk or in the environment. Each write encrypts the
vault with a new random data key, and your KMS wraps that key. The file holds only the wrapped key and
the ciphertext.

```ts
import { definePackage } from "@arnilo/prism";
import keyring, { type HostKms } from "@arnilo/prism-extensions/keyring";

declare const myKms: HostKms; // wrapKey and unwrapKey call your KMS
const kms = definePackage({
  name: "@acme/kms",
  version: "1.0.0",
  requires: { api: 2 },
  setup: (prism) => prism.services.provide("keyring.kms", myKms),
});

packages: [kms, keyring({ backend: "file", file: { path: "/var/lib/prism/vault.json", kms: "service" } })];
```

- **Order.** List the KMS package before the keyring. It must not read its own credentials through a
  `keyring:` ref: this keyring cannot open without it. Use `env:` or the platform's own identity.
- **In code** you can skip the service: `keyring({ backend: "file", file: { path }, kms: myKms })`.
- **Missing or wrong setup fails closed.** No service, a service without `wrapKey`/`unwrapKey`, no
  `file.path`, or both or neither key source: setup records a `warn` note, `keyring:` reads answer
  `undefined`, and writes throw.
- **Cost.** One unwrap when the vault opens, one more after another writer changed the file, and one
  wrap per write. Reads of an unchanged file make no KMS call.
- **Timeout.** Each KMS call may take 10 s (`DEFAULT_VAULT_KMS_TIMEOUT_MS`). The store option
  `kmsTimeoutMs` changes it; it must be below 30,000, because one write can unwrap and wrap while it
  holds the lock file, and a lock older than 60 s is taken over. A write that waits for a slow KMS also
  makes other writers wait; they fail with `credential_store_busy` after `lockTimeoutMs` (default 10 s).
- **One mode per file.** Opening a passphrase vault with a KMS, or the reverse, fails with
  `CredentialStoreError` code `credential_vault_mode_mismatch`. A write is refused too, so the file is
  never replaced by the other kind.
- **Move a passphrase vault to the KMS** once, then change the config. The passphrase no longer opens
  the file, and there is no way back through this package, so keep a copy until the new config works:

  ```ts
  await rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase, toKms: myKms });
  ```

- **KMS key rotation** needs nothing here while the KMS still unwraps old keys. The next write (or
  `store.flush()`) wraps a new data key with the current KMS key. If the KMS key is destroyed, the vault
  cannot be read again.
- **KMS outage.** Reads and writes on one store run one at a time. When another writer changed the file and the KMS
  then fails or times out, the store remembers that failure for 10 s: every read and write in that time fails at
  once with the same error, also when the KMS is back sooner. While the file is unchanged, reads do not need the KMS.
- **Errors.** A failed or refused wrap, or an empty wrapped key, throws `credential_kms_failed` and leaves the old file; a failed unwrap throws
  `credential_decrypt_failed`, the same as a changed file; a timeout throws `credential_store_timeout`.
  The KMS's own error text is not passed on.

## Remote secrets

A name in `remote` is read from a secret manager. Packages do not change: they still ask for
`keyring:openai`.

```jsonc
{
  "backend": "none",
  "remote": {
    "openai": { "backend": "vault", "path": "kv/data/prism/openai", "field": "key" },
    "db-url": { "backend": "aws", "path": "prod/prism/db", "field": "url" },
    "hyper": { "backend": "gcp", "path": "hyper-key" }
  },
  "backends": {
    "vault": { "address": "https://vault.example.com:8200", "auth": { "kubernetes": { "role": "prism" } } },
    "aws": { "region": "eu-west-1" },
    "gcp": { "project": "acme-prod" }
  }
}
```

- **Read-only.** `store` and `delete` on a remote name throw `CredentialStoreError` code
  `credential_ref_readonly`. So do not map a name that holds an OAuth or device login, such as
  `openai-codex` or `kilo`: its token could not be saved.
- **Host-wide.** With `namespace: "principal"` a remote name still works for every caller, with or without
  a principal. A local entry with the same name is hidden.
- **Value.** The secret must be text. With `field`, Prism takes that key; without it, a Vault secret must
  have exactly one key, and an AWS or Google secret is used whole. On AWS and Google, `field` needs a secret
  that is a JSON object. The text is used exactly as stored: a line break at the end stays.
- **Cost.** One request per name per `remoteCacheMs` (default 5 minutes), made on the first read, plus one
  login per token lifetime for Vault. Concurrent reads of one name share a request. The value stays in process
  memory for that time and is not written anywhere. A rotated secret is used at the latest after
  `remoteCacheMs`; an expired value is never served when the backend fails.
- **Failure.** The name answers `undefined`, and one `warn` status note per name per minute gives the backend
  and the HTTP status or a fixed reason. A note never holds a value, a token or the backend's answer. The next
  attempt waits 10 s. Each network step ends after `timeoutMs` (default 10,000, set per backend); a read
  can take up to four steps when Vault asks for a new login.
- **Wrong config** (a missing backend, a bad path, two login methods) gives a `warn` note at setup, and the
  name answers `undefined`. It never falls back to the local store.

### Vault

`backends.vault` has these keys: `address` (an origin, without a path), `namespace`, `auth`, `allowedCidrs`,
`allowLoopback` and `timeoutMs`. Set exactly one login method in `auth`:

| `auth` | meaning |
| --- | --- |
| `token: "<ref>"` | A Vault token. The ref is read again for each request, so a new token works without a restart. |
| `appRole: { roleId: "<ref>", secretId: "<ref>", mount? }` | AppRole login. `mount` defaults to `approle`. |
| `kubernetes: { role, jwtPath?, mount? }` | Login with the pod's service-account token. `mount` defaults to `kubernetes`. |

- **Refs only.** A literal token or role secret is rejected (`secret_literal`). A ref is `env:NAME`, or
  `keyring:<name>` in this keyring's own store, by its plain name even in principal mode. It cannot be a
  remote name.
- **Path.** `path` is the API path below `/v1/`. For KV version 2 it contains `data`:
  `<mount>/data/<path>`. KV version 1 works too. `version` picks a KV version 2 version number.
- **Token lifetime.** Prism logs in again when the lease has passed. Vault answers 403 both for an expired
  token and for a path that the policy denies. So after a 403 Prism logs in once more and tries once more,
  but not when the token is younger than a minute. Do not use a role that limits the number of token uses.
- **Private servers.** Requests go through the kernel's pinned fetch: only `address` is contacted,
  redirects are refused, and an answer may have at most 64 KiB. A server on a private address needs its range
  in `allowedCidrs`, for example `["10.0.0.0/8"]`. It also needs `https`, with a certificate from a CA that
  the runtime trusts (`NODE_EXTRA_CA_CERTS` adds one). `allowLoopback: true` permits a server on the same
  machine, over `http` too.

### AWS Secrets Manager

Needs the optional peer: `bun add @aws-sdk/client-secrets-manager`. `path` is the secret name or ARN.
`version` is a staging label; the default is `AWSCURRENT`. Binary secrets are not supported. `backends.aws`
takes `region`, `profile` and `timeoutMs`.

Prism passes no credentials. The SDK finds them with its default chain: environment, shared config files, SSO,
web identity, and the container or instance metadata service.

### Google Secret Manager

Needs the optional peer: `bun add google-auth-library`. `path` is the secret id. `version` is a number or
an alias; the default is `latest`. The payload must be UTF-8 text, and it is checked against the CRC-32C that
the service stores with it. `backends.gcp` takes `project` and `timeoutMs`. Regional secrets are not
supported.

The library finds credentials with Application Default Credentials and gives Prism an access token.

### Notes on the two cloud libraries

- They load on the first read of a name on that backend. If the package is missing, one `warn` note says
  so and the names answer `undefined` until you install it and restart.
- Their own traffic (all AWS calls, and Google's token calls) is outside Prism's SSRF guard. Only the
  Google Secret Manager request goes through it.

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
- **Cost.** Remote names have [their own cost](#remote-secrets). The OS backend makes one native read per `resolve`; there is no cache. The file backend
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
  salt included. The KMS envelope (a KMS vault, or `encryptWithHostKms`) is `{ version: 2, algorithm:
  "aes-256-gcm", iv, tag, wrappedDek, ciphertext }` and binds `"prism-keyring-kms:v2"` plus the wrapped
  DEK. A ciphertext relabelled or moved into another
  envelope fails with `CredentialDecryptError`. Version-1 envelopes (no associated data) still
  decrypt; a version-1 vault is rewritten as version 2 on its next write. The DEK is zeroed even
  when `wrapKey` throws or times out.
- **KDF cost** (passphrase vaults only). New vaults use scrypt N = 2^17, r = 8, p = 1 (`DEFAULT_SCRYPT_N`, OWASP 2024):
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
  masked in events, `inspect()`, status notes, and errors. `inspect()` shows the
  package config as you set it: file path, addresses, secret paths, namespaces, roles and refs, but never a resolved
  value or token. Do not show it to people who may not see those.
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

## Optional peers

The OS backend requires the optional peer `@napi-rs/keyring` (`bun add @napi-rs/keyring`). The AWS backend
requires `@aws-sdk/client-secrets-manager`, and the Google backend requires `google-auth-library`. The
encrypted-file and Vault backends need no peer.
