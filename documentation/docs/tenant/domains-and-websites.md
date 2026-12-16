---
verified: 2026.9.12
---

# Domains & websites

A **domain** is your address on the internet — something like `example.com`.
To put a website online you do two things: tell the platform about your domain,
and point that domain's **DNS** at the platform.

!!! abstract "DNS in one sentence"
    DNS is the internet's address book: it translates a name people type
    (`example.com`) into the actual server that answers. When you "point your
    domain at the platform" you are updating that address book entry.

Open **Domains** in the left menu to see all your domains, their status, DNS
mode, and certificate (SSL) state. Click any row to open its detail page.

## Add a domain

1. On the **Domains** page, click **Add Domain**.
2. Enter the **Domain Name** (for example `example.com`).
3. Choose a **DNS Mode** — this decides who is in charge of your domain's
   address-book entry:

    | DNS Mode | Choose this when… |
    |---|---|
    | **CNAME — I manage my own DNS** | You keep your domain at your current registrar/DNS host and just point it here. The most common choice. |
    | **Primary — Platform manages DNS** | You want the platform to be the authoritative DNS host. You'll change your domain's nameservers at your registrar. |
    | **Secondary — Zone transfer from master** | Advanced: the platform mirrors records from your existing primary DNS server. |

4. Click **Add Domain**.

The new domain appears with an **Unverified** badge until DNS is pointed
correctly.

!!! note "Domains another account uses"
    A domain inside one that another account on this platform uses (for
    example `shop.example.com` when someone else has `example.com`), a domain
    that contains one, and a domain under the platform's own domain cannot be
    added: it would take over part of that account's DNS and mail. If the
    domain is yours, ask your hosting provider to add it to your account.
    Subdomains of your own domains are fine.

## Verify your domain

After you add a domain you must point it at the platform, then verify it.

1. Open the domain's detail page and click **Verify Now** (top right).
2. A check runs and tells you whether your DNS is set up correctly. The result
   includes an **Expected vs Actual** table so you can see exactly what the
   platform required and what your DNS returned — it is shown when the check
   passes too, not only when it fails.
3. If it fails, the panel explains exactly what to fix for your DNS mode:

    - **CNAME mode:** update your A/AAAA or CNAME record at your DNS provider so
      the domain resolves to the platform's address, then **Verify Again**.
    - **Primary mode:** set your domain's nameservers to the platform's
      nameservers at your registrar, then **Verify Again**.
    - **Secondary mode:** allow zone transfers (AXFR) from the platform on your
      primary DNS server, then **Verify Again**.

!!! tip "DNS takes time"
    DNS changes can take up to 24 hours (nameserver changes up to 48 hours) to
    spread across the internet. If verification fails right after you make a
    change, wait a while and try **Verify Again**.

Once it passes, the badge turns to **Verified**.

## DNS records (Primary / Secondary modes)

If your domain is in **Primary** or **Secondary** mode, the domain detail page
has a **DNS Records** tab where you can view, add, and delete records (A, AAAA,
CNAME, MX, TXT, and more).

To add a record: open the **DNS Records** tab, fill in **Type**, **Name**
(use `@` for the domain itself), **Value**, and **TTL**, then save.

!!! note "CNAME-mode domains have no DNS Records tab"
    In CNAME mode you manage DNS at your own provider, so there's nothing to
    edit here — the tab is hidden on purpose.

If you have more than one DNS provider group, a **Migrate DNS** button lets you
move the domain (and its records) to another group.

## Ingress routes — connecting a domain to a website

A **route** connects an address (your domain, or a subdomain like
`shop.example.com`, optionally with a path) to one of your running
applications. The **Ingress Routes** tab on the domain detail page is where you
do this.

**Add a route**

1. Open the domain → **Ingress Routes** tab → **Add Route** (bottom of the
   list).
2. Enter a **Hostname** — type a subdomain like `shop`, or leave it empty to
   use the root domain. (DNS records for the subdomain are created
   automatically.)
3. Optionally enter a **Path Prefix** (for example `/api/`) or leave it empty
   to route all traffic.
4. Click **Create Route**.

**Remove a route**

Click the bin icon on the route's row, then **Confirm**. While the route is
being removed the page says so with a spinner — it usually takes a few seconds,
and can take up to a minute when the DNS server is slow to answer. If the DNS
records for the address could not be removed at the same time, the page tells
you; they stay listed on the **DNS Records** tab, where you can delete them
later.

**Deactivate a route (keep its settings)**

To take a website offline for a while without losing anything, switch its
route off instead of removing it. The **Status** column shows each route as a
green **Active** or grey **Inactive** pill; the same pill sits at the top right
of the route's detail page. Click **Active**, then **Deactivate** to confirm.
While a route is inactive its address is not served: visitors get "404 page not
found" instead of your site, and over HTTPS their browser first warns about the
certificate, because no certificate is presented for an address that is not
served. Everything else stays as it was: the app it points at,
its redirect, security and access-control settings, its DNS records and its
certificate, which keeps renewing. You can still change those settings while
the route is inactive. Click **Inactive** to switch the route back on; it serves
again within a few seconds, exactly as before. Your dashboard's **Sites** list
shows a deactivated route as `inactive`.

**Finding a route**

The list is sorted alphabetically by hostname (see
[Sorting tables](index.md#sorting-tables)). Click **Hostname**, **Path** or
**Deployment** to sort by that column instead, and click again to reverse it.
Once a domain has more than one route a search box appears above the table; it
matches the hostname, the path prefix and the name of the app the route points
at.

### Point the route at an app

In the routes table, each route has a dropdown. Pick the application you want
visitors to reach at that address. (You install apps under
[Applications](deployments-and-applications.md).) The **TLS** column shows the
certificate state for that route.

Click any route to open its detail page, which has these tabs:

- **Redirects** — www and HTTPS behavior (below).
- **Security** — a per-website firewall (WAF) against common attacks. Its
  **Mode** is **Off**, **Detection only** or **Enforced**. *Detection only*
  checks every request and lists every rule match in the **WAF Log**, marked
  *detected · not blocked*, but blocks nothing: run it against your real
  traffic for as long as you need, add exclusions for anything your site
  legitimately does, then switch to *Enforced*, which blocks with a 403.
  The **WAF Log** opens with a summary for the last day, week or month —
  what was blocked or would have been. **By rule and path** lists each rule
  on each path with its busiest source addresses and an **Exclude on this
  path** button; **By source IP** lists each address with how many of its
  requests matched rules, how many were let through, the rules it tripped,
  and a **Trust** button. Click an address anywhere to show only its events
  in the event list below, which you can also filter by rule, path and
  outcome (blocked or not), sort, and page through with **Show more**.
  An event marked *not blocked* was let through: *detected* (Detection only
  mode), *platform allowlist* (the platform operator exempts that address on
  every site), *trusted IP* (one of your trusted addresses, below), or
  *below threshold* (rules matched, but not enough to block).
  An exclusion (under **WAF Exclusions**) switches one rule off for your
  website, or — when you give it a **path** such as `^/lib/ajax/service\.php$`
  — only for the pages whose address matches. For rule 920420 there is also
  **text_plain_as_json**, which accepts browser beacons sent as `text/plain`
  and still inspects them. **All rules** needs a path and stops the WAF
  checking that path at all — nothing on it is blocked or logged. Use it for an
  endpoint whose requests always carry content that looks like an attack,
  such as an MCP or API endpoint that receives HTML, SQL or shell text, and
  keep the path exact (for example `^/mcp$`).
  **WAF Trusted IPs** lists addresses whose requests to this website the WAF
  still checks and logs but never blocks — your own workstation, office or
  automation. A trusted address does not count toward the platform's automatic
  ban either. Prefer single addresses; a network can be at most a /24 (IPv4)
  or a /48 (IPv6), and a website can trust up to 20 entries. A trusted address
  is a gap in the firewall for that website, so remove it when you no longer
  need it. Changes take effect within a minute. A wildcard route
  (`*.example.com`) cannot have trusted addresses — add them to a route with
  the exact hostname. This is not the **IP Allowlist**, which decides who may
  reach the website at all.
- **Access Control** — [require a sign-in](#require-a-sign-in-oidc),
  client certificates (mTLS) and
  [password-protected folders](protected-directories.md).
- **Advanced** — custom error pages, extra response headers, and
  [HSTS](#hsts-https-only-enforcement). **Custom Error Pages** takes status
  codes and ranges between 400 and 599, separated by commas (`404, 500-599`).
  When your site answers with one of them, visitors see a page naming the
  error (*404 Page not found*, *503 Service unavailable*, …) instead of your
  site's own response, with the same status code. A request the WAF blocks, a
  rate limit or the IP Allowlist refuses keeps its own answer. Leave the field
  empty to show your site's own error pages.

### Require a sign-in (OIDC)

A route can admit only visitors who sign in at an identity provider first —
Google, Microsoft, Zitadel, Keycloak, Authentik or any other OpenID Connect
provider. The app behind it needs no changes: the platform checks the visitor
before the request reaches it.

1. **Create an OAuth client at your provider.** For Google: Google Cloud
   Console → APIs & Services → Credentials → *Create credentials* → *OAuth
   client ID*, type **Web application**. Under **Authorized redirect URIs**
   add the redirect URI the route's Access Control tab shows:
   `https://<host>/oauth2/callback`. For a route with a www redirect that is
   the host the site is served on (for *add www*, the `www.` form).
2. **Add the provider** under **Settings → OIDC Providers** (or enter it
   directly on the route): the issuer URL (Google: `https://accounts.google.com`),
   the client ID and the client secret. **Test issuer** checks the issuer and
   shows it exactly as the provider publishes it.
3. On the route's **Access Control** tab, open **Sign-in (OIDC)**, choose the
   provider and say **who may open the site**: email addresses, email
   domains (exact — `example.com` does not include `sub.example.com`), or
   groups from the ID token. Anyone matching any entry gets in. Leave them all
   empty and anyone who can sign in at the provider gets in — with Google, that
   is anyone with a Google account. **Claim rules** add conditions on the ID
   token's claims on top.
4. **Save.** The platform starts the sign-in service and waits until it runs;
   if it does not (a wrong issuer, an unreachable provider, an untrusted
   certificate), the form says why and the route answers with an error rather
   than opening up.

A visitor who is signed in but not allowed sees *Access denied* and can sign
out to try another account.

**What the app receives.** The visitor's identity, as `X-Auth-Request-User`,
`-Email`, `-Preferred-Username` and `-Groups` headers. The access token and the
ID token can be passed too. **Authorization: Bearer** replaces the request's
own `Authorization` header with the ID token — leave it off for apps that have
their own login or API tokens (Immich, Nextcloud, Gitea, …), which would reject
every call with it, and on routes with password-protected folders.

**Good to know.**

- `/oauth2/` on a protected host belongs to the sign-in.
- All of a tenant's protected routes use the same provider. The session
  settings (how long a sign-in lasts, how often it is re-checked) are shared,
  and the shortest values apply. *Re-check* needs a provider that issues
  refresh tokens; Google does not by default, so leave it at 0 there.
- A **cookie domain** that is a parent of the route's host (`example.com` for
  `photos.example.com`) shares one sign-in across protected sub-domains.
- Mobile and desktop apps that talk to the protected host directly (an app's
  own sync client, for example) cannot sign in through a browser page and are
  refused.
- Wildcard routes cannot be protected: the provider needs one redirect URI per
  host.

### Serve a specific folder (multi-host apps)

When a route points at an app with
[multi-host serving](deployments-and-applications.md#several-websites-on-one-app-instance)
turned on, two folder buttons appear next to the app dropdown: the
**application root** and, beside it, the **document root**.

**The application root** is the site's top folder — everything that site is
allowed to read. Click it to browse your storage and pick any folder; it does
not have to be named after the hostname. **clear** puts the hostname back on
the app's own document root.

**The document root** is the folder actually published on the web. By default
it is the application root itself, which is what a plain PHP site or WordPress
wants. Change it when your app serves from a subfolder — Nextcloud, Laravel and
Symfony all publish a `public/` directory and keep their data beside it rather
than inside it:

| | Folder |
|---|---|
| Application root | `mysite` |
| Document root | `mysite/public` |

Then `mysite/data` stays readable by the app and unreachable from the web.

The document-root picker only browses inside the application root, because a
site is not permitted to read outside it — a document root elsewhere would be a
folder the app itself could not open.

**Each site can only reach its own application root.** A site sharing an
instance with others cannot read their files, and cannot reach anything else on
your storage. If your app needs to run shell commands while serving a page —
Nextcloud's video previews and external SMB storage are the common cases — give
it its own instance instead; those commands are switched off on shared
instances, because they would let one site step outside its folder. Command-line
tools over SSH and scheduled tasks are unaffected.

**Paths for your app's config file.** Click the **?** beside the two folder
buttons. It explains the difference between the roots and lists, for each of
them, two paths:

- **In File Manager** — where the folder lives on your storage. Use this when
  uploading files or browsing in [Files & SFTP](files-and-sftp.md).
- **Inside the container** — the absolute path the web server actually uses.
  Applications that record their own location (Nextcloud's `datadirectory`,
  for instance) want this value literally.

The two differ, and pasting the wrong one into an application's configuration
is the usual cause of a site that installs but cannot find its own files.

**Clearing the document root.** The **✕** beside the folder buttons resets the
document root so the route serves the application root instead. It asks for
confirmation first — press <kbd>Enter</kbd> to confirm. **No files are
deleted**; only which folder is published changes, and you can pick a document
root again at any time.

The picker offers folders that already exist; create the folder and upload the
site first, under [Files & SFTP](files-and-sftp.md). Pointing a hostname at an
empty folder gives visitors a 404, which looks like a broken site rather than
an empty one.

Folder names may use letters, digits, dots, hyphens and underscores, and must
start with a letter or digit — so naming a folder after the site it holds
(`example.com`, `shop.example.com`) works, which is the usual convention. A
folder whose name starts with a dot, or contains spaces or other punctuation,
cannot be used as a website root; rename it first. If the panel refuses a
folder it tells you which rule it broke.

If you have a **www Redirect** set on the route, the folder is served for the
address visitors end up on. With *Add www*, that is the `www.` form; with
*Remove www*, the bare one. You do not need to do anything differently — but it
is why the panel shows the folder against the route as a whole, not against one
spelling of the name.

A wildcard route (`*.example.com`) serves its folder for every hostname it
matches, and each visitor's real address is still passed to the application.

## Hosting settings: www and HTTPS redirects

Open a route → **Redirects** tab. Changes apply within a few seconds.

| Setting | What it does |
|---|---|
| **Force HTTPS** | Sends all insecure `http://` visitors to secure `https://`. Needs a valid certificate. Recommended on. |
| **www Redirect** | Keep one canonical address. **Add www** sends `example.com` → `www.example.com`; **Remove www** does the reverse; **None** leaves both as-is. |

Both spellings stay reachable when a redirect is on: the non-canonical one is
served purely to issue the redirect, and the certificate covers both names, so
`https://` works on either. You do not need a second route for the `www` form.

### Redirect a hostname somewhere else

The same tab has a **Redirect URL**. Set it and every request to this route —
any path — is answered with a redirect to that address.

Once a target is set, a **Redirect Type** appears:

| Type | When to use it |
|---|---|
| **302 — Temporary** *(default)* | Anything you might change or undo. Browsers re-check the original address every time, so removing or repointing the redirect takes effect immediately. |
| **301 — Permanent** | Only once the move is final. Browsers and search engines cache a 301 hard and may keep redirecting long after you clear it here. |

Start on 302 and switch to 301 when you are sure. Going the other way — 301
first, then changing your mind — is the case that causes support tickets,
because visitors who already received the 301 keep following it.

This works **with or without an application**. A route that has no deployment
and only a redirect is a valid setup: use it for a domain you own but do not
host, an old address you are retiring, or a campaign name that should land on
a page elsewhere. Leave the deployment unset, fill in the redirect, save.

!!! tip "It still needs DNS and a certificate"
    Point the hostname at the platform like any other route — the redirect is
    issued by the platform's ingress, so traffic has to arrive here first. A
    certificate is requested automatically, and `https://` starts working once
    it has been issued (usually a minute or two after the route is saved).

!!! info "Permanent means browsers remember it"
    A 301 is cached by browsers, sometimes for a long time. While you are still
    deciding where a hostname should point, leave the type on **302** — that is
    why it is the default. Clearing a cached 301 from every visitor's browser
    is not something the platform can do for you.

!!! note "Changed in 2026.9"
    Redirects used to always be 301. Routes that already had a redirect
    configured **keep issuing 301** and are unchanged; only newly configured
    redirects default to 302. Change an existing one on its Redirects tab if
    you want it temporary.

!!! info "Where is the webroot / PHP version setting?"
    There is no separate webroot or PHP-version switch here. Which web server
    and language version your site runs are set by **the application you
    deploy** — see [Deployments & applications](deployments-and-applications.md).
    Your files live in the [File Manager](files-and-sftp.md).

### Refresh Route DNS (Primary mode)

Primary-mode domains show a **Refresh Route DNS** button on the domain page.

Your domain's apex records (`example.com` itself) point at the platform's
entry-point addresses as they were **when the route was created**. If your
provider later adds a server that also accepts web traffic, those existing
records do not know about it. Subdomains update themselves — they follow a
pointer the platform keeps current — but the apex cannot, because the DNS
standard forbids that kind of pointer at the top of a zone.

**Refresh Route DNS** rewrites the apex records from the current set. Use it
after being told new capacity was added. It replaces only the records the
platform created; anything you added by hand is left alone. It is not offered
in CNAME or Secondary mode, where the platform does not control your zone.

## HSTS (HTTPS-only enforcement)

Open a route → **Advanced** → **HSTS**. Off by default.

HSTS tells browsers to only ever reach this hostname over `https://`. Where
**Force HTTPS** redirects an insecure visit, HSTS stops the browser from making
the insecure request in the first place — which closes the gap that redirect
leaves open. It is added by the platform's ingress, so it works whichever
application you deploy, and it is only ever sent on HTTPS responses.

| Setting | What it does |
|---|---|
| **Enable HSTS** | Turns the policy on. Your site must already work over HTTPS. |
| **max-age** | How long browsers enforce it, in seconds. `31536000` (1 year) is the usual choice. Start lower (e.g. `300`) while testing. |
| **includeSubDomains** | Applies the policy to *every* subdomain — including any not hosted here. |
| **preload** | Marks the domain as eligible for the browsers' built-in preload list. Needs includeSubDomains and a max-age of at least 1 year. |

!!! warning "HSTS is sticky — plan the way out before you turn it on"
    Once a visitor's browser has seen the header it refuses plain HTTP for the
    whole max-age, and there is no way to take that back from the server. If
    HTTPS later breaks, those visitors cannot reach the site at all.

    To withdraw it: set **max-age to `0`** and leave HSTS enabled long enough for
    returning visitors to pick that up, *then* switch it off. Turning the toggle
    off first just stops sending the header — browsers that already cached the
    old policy keep enforcing it until it expires.

    Turn **includeSubDomains** on only if every subdomain has working HTTPS, and
    treat **preload** as close to irreversible — submitting to the list is a
    separate manual step, and removal takes months.

## TLS certificates (HTTPS)

A **TLS certificate** is what makes the padlock and `https://` work, encrypting
traffic between your visitors and your site. Open a domain → **SSL/TLS** tab.

### Automatic (recommended)

By default the platform gets and **renews certificates for you automatically**
(via Let's Encrypt) once your domain is verified — you don't have to do
anything. The **TLS Mode** badge shows **Automatic**.

A certificate is renewed when about a third of its lifetime is left — around
30 days before expiry for today's 90-day certificates, and proportionally
sooner as certificate authorities move to shorter lifetimes. The **Domains**
list shows the certificate's remaining days; it turns **amber** only when a
renewal is overdue (half of that renewal window has passed without a new
certificate), so a healthy certificate never shows amber. If you see amber, the
**SSL/TLS** tab says why the renewal is failing. A certificate you uploaded
yourself is not renewed automatically and turns amber 30 days before it
expires, as a reminder to upload its successor.

### Wildcard certificates and `*` routes

A **wildcard** route answers for every subdomain at one level:
`*.example.test` serves `shop.example.test`, `blog.example.test` and anything
else you have not routed individually. Add one by entering `*` as the subdomain
when you create a route (or `*.shop` for a wildcard one level deeper —
wildcards work at any depth).

A wildcard matches **exactly one label**. `*.example.test` covers
`shop.example.test` but not `a.b.example.test`; if you need that level too, add
`*.b.example.test` as its own route.

An exact route always wins over a wildcard, so you can point
`shop.example.test` at a different app while `*.example.test` catches the rest.

Wildcard hostnames need a **wildcard certificate**, which certificate
authorities only issue after a DNS check. That means the domain must be in
**Primary** DNS mode with a working DNS server configured by your provider —
the SSL/TLS tab tells you when it isn't, and why. Everything else (verification,
renewal) is unchanged.

### Managed certificates: what the panel shows

The **Managed Certificates** card on the SSL/TLS tab lists every certificate the
platform holds for the domain, with the names it covers, the issuer, the expiry,
and — when something has gone wrong — the reason straight from the certificate
authority. Common causes are DNS that does not point at the platform yet, or a
domain that is not in Primary mode when a wildcard was requested.

**Request Certificate** asks for a new one immediately. Use it after fixing the
cause of a failure rather than waiting for the automatic retry. It is limited to
once an hour per domain, because certificate authorities cap how many identical
certificates they will issue per week.

### When validation gets stuck

Occasionally a certificate stops making progress without failing: the card shows
a red **validation is stuck** notice naming the hostname and how long it has been
waiting. This happens when a validation attempt is left holding the domain's
slot — most often because DNS was pointed elsewhere when the certificate was
first requested, and it can also happen to a renewal if an attempt dies partway.

The platform clears these automatically within about fifteen minutes and lets
issuance restart, so in most cases you only need to wait. **Clear stuck
validation** on that notice does the same thing straight away.

!!! note "Why that button is not rate-limited"
    **Clear stuck validation** does not ask for a certificate — it removes the
    stalled attempt so the request already in flight can continue. It therefore
    spends none of the certificate authority's weekly allowance and stays
    available even while **Request Certificate** is in its one-hour cooldown,
    which is exactly when a stuck certificate needs unsticking. Pressing it when
    nothing is stuck does nothing.

If a wildcard certificate cannot be obtained, the platform issues an individual
certificate per hostname instead, so your sites keep working over HTTPS, and
keeps retrying the wildcard in the background. You are notified when that
happens, and again when the wildcard succeeds.

### Upload your own certificate

If you already have a certificate from another provider:

1. Open the domain → **SSL/TLS** tab → **Upload Certificate**.
2. Paste the **PEM Certificate** and **Private Key**. Add the **CA Bundle**
   (intermediate certificates) if your provider gave you one — it's optional.
3. Click **Upload Certificate**.

The mode switches to **Custom Certificate** and the panel shows the
certificate's subject, issuer, and expiry. Use **Replace Certificate** to swap
it, or **Delete Certificate** to go back to automatic certificates.

!!! warning "Custom certificates don't auto-renew"
    When you upload your own certificate, renewal is your responsibility. Watch
    the **Expires** date and upload a fresh one before it lapses, or delete it
    to return to hands-off automatic certificates.

The domain list also shows a small SSL badge per domain. Hover it to see the
issuer, type (single-hostname or wildcard), and days until expiry at a glance.

### Download the certificate files

Sometimes you need the certificate somewhere the platform doesn't run — your
own mail server, an appliance, a service hosted elsewhere on the same domain.
The **Certificate files** panel on the domain's **SSL/TLS** tab gives you both
a one-off download and a way to automate it.

!!! warning "The file contains your private key"
    Anyone holding it can impersonate your site. Store it where only your
    servers can read it, and never commit it to a repository.

**For a one-off copy**, click **Download certificate**. You get a single `.pem`
file containing, in order: the private key, the certificate, and the full
chain. That is the layout nginx, Apache and HAProxy expect, so it drops
straight into an existing configuration.

Because the file holds the private key, you are asked to confirm it is you
(your password or passkey) right before the download starts, and before you
create a download link below. The confirmation counts for 5 minutes, and only
in the browser session where you gave it: another browser, or someone holding
a copy of your session, is asked again. Signing in does not count as
confirming. An account that signs in only through single sign-on has neither
a password nor a passkey: register a passkey and turn on passkey sign-in under
**User settings** first.

#### Handing it to another server (download links)

To fetch the certificate on another server once, create a temporary link:

1. **SSL/TLS** tab → **Certificate files** → **Download links** → **New link**.
2. Give it a name you'll recognise later — one per server is a good habit.
3. Choose how long it lives: **15 minutes**, **1 hour** (the default) or
   **24 hours**. Nothing longer is possible.
4. **Copy its token now.** It is shown once and cannot be retrieved again.

Then fetch the certificate on that server before the link expires:

```bash
curl -H "Authorization: Bearer <token>" \
     https://admin.example.test/api/v1/certs/example.com/download \
     -o example.com.pem
```

**What a link can and cannot do.** It is bound to one domain and can only
download that domain's certificate. It gives no access to your panel, no access
to any other domain, and cannot change anything. It stops working when it
expires and is then deleted; you can also revoke it earlier from the same
panel, with immediate effect. A link works when your platform uses single
sign-on, because it is checked independently of the normal login.

Certificates issued by the platform renew roughly every 60 days, so a server
that uses the certificate needs the new one each time. A link does not last
that long. For unattended pickup of every renewal, ask your provider: it can be
done with an API token, which the platform's staff manage.

Every download — button or link — is recorded in the platform's audit log.
