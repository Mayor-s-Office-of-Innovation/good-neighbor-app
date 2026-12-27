exception_mode     = "active"
exception_site_ids = ["1661-15th-1661-15th-st-san-francisco-ca"]

enable_policy_editor = true

enable_auto_proof   = false
auto_proof_site_ids = ["1661-15th-1661-15th-st-san-francisco-ca"]

# Public verification key for media cookies; private PEM lives in Secrets Manager.
# Populate the private-key secret immediately after the first production deployment.
media_signing_public_key_pem = <<-PEM
-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzSG2ys9t+3mZN3ZDjXFV
6w/hTzyPhri4ccqgH+blz2BtYLPWLj4xHnl0sl0Cv/QYuV7ZHW8Pj7zv6GPGtEIq
1xK+d2kJ5jhnf2tOdrggbL3yBFBhMF3cU4JgnIP/LTy+auw3Y/Vt/bxefXjTtRc4
YMewGjbh+1wP6Po3VzSuP6PyktsH8YnOgw6qBLHXP/YltuJ+d4UvBnGRyoHpUWYc
tX6dAQ1WDpFpnteHIjW0iUzEMk/V3zfRYGF+YFYlOf4iOaSZcvQw1wh8rDgzGJUE
zMsUWj7DqZLq3U7f7kGYiZXKTpNOMBLywnuH+T0da6q9amt4JxO21JdvC8rmCEKl
rwIDAQAB
-----END PUBLIC KEY-----
PEM
