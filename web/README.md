# docs

One binary, two systemd services. `docs private` answers questions about your
personal documents over Tailscale; `docs public` serves a fetched file once
via an expiring link, behind the VPS's existing reverse proxy (TLS).

Files live in an encrypted borg repo on BorgBase. `docs private` fetches one
file at a time into `/dev/shm/docs`, shows it, and can copy it to the drop
directory the public service reads. Only the public service knows how to
expire and delete links; it has no access to borg, `ragu`, or any key.

The tailnet needs MagicDNS and HTTPS certificates enabled for `ListenTLS`.

## Build

    go build          # -> ./docs
    install -m 755 docs /usr/local/bin/docs

## One-time setup

On a trusted machine (your Mac):

    age-keygen -o identity.txt                     # keep secret
    grep 'public key:' identity.txt | awk '{print $4}' > recipient.txt
    age -p -o identity.age < identity.txt          # scrypt passphrase
    pass borgbase.com/repos/documents | head -n1 | age -R recipient.txt -o borg.age
    htpasswd -nbBC 10 docs 'the-password' | cut -d: -f2   # bcrypt hash

    ssh vps 'sudo -u docs tee /var/lib/docs/identity.age >/dev/null' < identity.age
    ssh vps 'sudo -u docs tee /var/lib/docs/borg.age >/dev/null' < borg.age

Delete `identity.txt` after creating `identity.age` and `recipient.txt`; losing
it only means regenerating `identity.age`/`borg.age` and pushing again.

`recipient.txt` stays next to `push` (the Mac), never on the VPS.

On the VPS:

    useradd --system docs
    useradd --system docs-public
    groupadd docsdrop
    usermod -a -G docsdrop docs docs-public
    install -d -o docs -g docs       -m 700  /var/lib/docs
    install -d -o docs -g docs       -m 700  /var/lib/docs/borg
    install -d -o docs -g docsdrop   -m 2770 /var/lib/docs-drop

    install -m 644 docs-private.service docs-public.service /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable --now docs-private docs-public

`ragu` and `borg` must be installed on the VPS. `ragu` comes from this
flake; set `DOCS_RAGU` to its path.

## Env

`/etc/docs/private.env`:

    DOCS_USER=docs
    DOCS_PASSWORD_HASH=<bcrypt hash>
    DOCS_TS_LOGIN=name@github
    DOCS_PUBLIC_URL=https://docs.example.com
    DOCS_PREFIX=/Users/maca/
    BORG_REPO=...
    BORG_RSH=ssh -i /var/lib/docs/ssh_key -o UserKnownHostsFile=/var/lib/docs/known_hosts
    OPENAI_BASE_URL=https://<mac>.<tailnet>.ts.net:60000/v1
    OMLX_API_KEY=<an oMLX sub-key>
    TS_AUTHKEY=...            # one-time tsnet auth key

`BORG_RSH` points at a BorgBase append-only key. The VPS reaches the Mac's
oMLX over the tailnet; on the Mac run
`tailscale serve --bg --https=60000 http://127.0.0.1:60000`.

`/etc/docs/public.env`:

    DOCS_LISTEN=127.0.0.1:8081
    DOCS_DROP=/var/lib/docs-drop

All vars have defaults except the ones above (`DOCS_STATE=/var/lib/docs`,
`DOCS_RUN=/dev/shm/docs`, `DOCS_DROP=/var/lib/docs-drop`, `DOCS_HOSTNAME=docs`,
`DOCS_RAGU=ragu`, `DOCS_BORG=borg`, `DOCS_IDLE=30m`, `DOCS_LISTEN=127.0.0.1:8081`).

## Deploy a new index

On the Mac:

    web/push vps

runs `ragu export`, encrypts with `recipient.txt`, and atomically installs
`/var/lib/docs/ragu.db.age` on the VPS. The new index takes effect at the
next unlock.
