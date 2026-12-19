"""The deployment body the catalog harness posts for one entry.

Reads the entry (as integration-catalog-local.sh resolves it: id, type,
name, components, parameters) on stdin; args: ENTRY_ID DEPLOYMENT_NAME HOST.
Prints the JSON body of POST /tenants/:id/deployments.

A required parameter with no default is one the deploy form makes the
customer fill in. Each gets a test value of its kind, chosen by its key (and
label): a reserved .example.test host for a domain, https://<host> for a URL,
an address at that host for an email, a fresh random value for a secret, a
TEST-NET-1 address for a public IP. Optional parameters and parameters with a
default are left to the platform, as the form leaves them.
"""
import base64
import json
import secrets
import sys


def test_value(param: dict, host: str) -> str:
    k = param["key"].lower()
    ptype = param.get("type", "string")
    # wordpress's WORDPRESS_URL is labelled "Domain" and takes a bare host.
    label = param.get("label", "").lower()
    if "email" in k:
        return f"catalog-test@{host}"
    if ptype == "secret":
        # A Laravel APP_KEY (invoiceninja's app.key) must decode to 32 bytes.
        if k.endswith(".key") or k.endswith("app_key"):
            return "base64:" + base64.b64encode(secrets.token_bytes(32)).decode()
        return secrets.token_hex(24)
    if "domain" in k or "domain" in label or "realm" in k:
        return host
    if "url" in k:
        return f"https://{host}"
    if "publicip" in k:
        return "192.0.2.10"
    if "host" in k:
        return f"smtp.{host}"
    if "user" in k:
        return "catalog-test"
    return "catalog-test"


def main() -> None:
    entry_id, name, host = sys.argv[1], sys.argv[2], sys.argv[3]
    entry = json.load(sys.stdin)
    configuration = {
        p["key"]: test_value(p, host)
        for p in entry.get("parameters") or []
        if p.get("required") and p.get("default") in (None, "")
    }
    body = {
        "catalog_entry_id": entry_id,
        "name": name,
        "replica_count": 1,
        # Generous CPU + memory (see the comment at the call site).
        "cpu_request": "1",
        "memory_request": "1Gi",
    }
    if configuration:
        body["configuration"] = configuration
    print(json.dumps(body))


if __name__ == "__main__":
    main()
