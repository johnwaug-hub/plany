#!/usr/bin/env python3
"""Signing for the iOS TestFlight job, with no Mac and no registered device.

Ported from the TDT repo (scripts/ios-signing.py, 9.3.100).

Xcode's automatic signing needs a *development* profile to archive, and Apple
won't make one for a team with no registered iPhone. So each CI run makes its
own App Store signing instead, through the App Store Connect API key:

  setup    make a fresh key + CSR, create an Apple Distribution certificate,
           create an App Store profile for work.plany.app with it, and write
           the .p12, the .mobileprovision and a state file.
  cleanup  revoke that certificate and delete that profile (the workflow runs
           this even when the build fails, so they never pile up; Apple allows
           only a few distribution certificates per team). Builds already sent
           to TestFlight are re-signed by Apple and aren't affected.

Environment: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (the .p8), and for setup
P12_PASSWORD. Usage: ios-signing.py setup OUT_DIR | ios-signing.py cleanup OUT_DIR
"""
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import jwt
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID

API = 'https://api.appstoreconnect.apple.com/v1'
BUNDLE_ID = 'work.plany.app'
PROFILE_NAME = 'Plany CI App Store'


def token():
    with open(os.environ['ASC_KEY_PATH'], 'rb') as f:
        key = f.read()
    now = int(time.time())
    return jwt.encode({'iss': os.environ['ASC_ISSUER_ID'], 'iat': now, 'exp': now + 1100, 'aud': 'appstoreconnect-v1'},
                      key, algorithm='ES256', headers={'kid': os.environ['ASC_KEY_ID'], 'typ': 'JWT'})


def call(method, path, body=None):
    url = path if path.startswith('http') else API + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={'Authorization': 'Bearer ' + token(), 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors='replace')
        try:
            errs = json.loads(detail).get('errors', [])
            detail = '; '.join(f"{x.get('title')}: {x.get('detail')}" for x in errs) or detail
        except ValueError:
            pass
        raise SystemExit(f'::error::App Store Connect API {method} {path} -> HTTP {e.code}: {detail}')


def make_csr():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    csr = (x509.CertificateSigningRequestBuilder()
           .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Plany CI'),
                                    x509.NameAttribute(NameOID.COUNTRY_NAME, 'US')]))
           .sign(key, hashes.SHA256()))
    return key, csr.public_bytes(serialization.Encoding.PEM).decode()


def make_p12(key, cert_der, password):
    cert = x509.load_der_x509_certificate(cert_der)
    # Legacy 3DES/SHA1 encryption: macOS `security import` reads it on every version.
    enc = (serialization.PrivateFormat.PKCS12.encryption_builder()
           .kdf_rounds(50000)
           .key_cert_algorithm(pkcs12.PBES.PBESv1SHA1And3KeyTripleDESCBC)
           .hmac_hash(hashes.SHA1())
           .build(password.encode()))
    return pkcs12.serialize_key_and_certificates(b'Plany CI', key, cert, None, enc)


def find_bundle_id():
    q = urllib.parse.urlencode({'filter[identifier]': BUNDLE_ID, 'limit': 50})
    for b in call('GET', f'/bundleIds?{q}').get('data', []):
        if b['attributes']['identifier'] == BUNDLE_ID:
            return b['id']
    raise SystemExit(f'::error::App ID {BUNDLE_ID} is not registered. Add it under Certificates, IDs & Profiles → Identifiers.')


def delete_stale_profiles():
    q = urllib.parse.urlencode({'filter[name]': PROFILE_NAME, 'limit': 50})
    for p in call('GET', f'/profiles?{q}').get('data', []):
        if p['attributes']['name'] == PROFILE_NAME:
            call('DELETE', f"/profiles/{p['id']}")
            print(f"Deleted leftover profile {p['id']}")


def setup(out):
    os.makedirs(out, exist_ok=True)
    state_path = os.path.join(out, 'state.json')
    state = {}
    key, csr_pem = make_csr()
    cert = call('POST', '/certificates', {'data': {'type': 'certificates', 'attributes': {
        'certificateType': 'DISTRIBUTION', 'csrContent': csr_pem}}})['data']
    state['certificate_id'] = cert['id']
    with open(state_path, 'w') as f:  # written early so cleanup can revoke even if a later step fails
        json.dump(state, f)
    print(f"Created distribution certificate {cert['id']} (expires {cert['attributes'].get('expirationDate')})")

    with open(os.path.join(out, 'dist.p12'), 'wb') as f:
        f.write(make_p12(key, base64.b64decode(cert['attributes']['certificateContent']), os.environ['P12_PASSWORD']))

    bundle = find_bundle_id()
    delete_stale_profiles()
    prof = call('POST', '/profiles', {'data': {'type': 'profiles',
        'attributes': {'name': PROFILE_NAME, 'profileType': 'IOS_APP_STORE'},
        'relationships': {'bundleId': {'data': {'type': 'bundleIds', 'id': bundle}},
                          'certificates': {'data': [{'type': 'certificates', 'id': cert['id']}]}}}})['data']
    state['profile_id'] = prof['id']
    state['profile_uuid'] = prof['attributes']['uuid']
    state['profile_name'] = PROFILE_NAME
    with open(os.path.join(out, 'profile.mobileprovision'), 'wb') as f:
        f.write(base64.b64decode(prof['attributes']['profileContent']))
    with open(state_path, 'w') as f:
        json.dump(state, f)
    print(f"Created App Store profile '{PROFILE_NAME}' ({prof['attributes']['uuid']})")


def cleanup(out):
    state_path = os.path.join(out, 'state.json')
    if not os.path.exists(state_path):
        print('Nothing to clean up')
        return
    with open(state_path) as f:
        state = json.load(f)
    if state.get('profile_id'):
        call('DELETE', f"/profiles/{state['profile_id']}")
        print(f"Deleted profile {state['profile_id']}")
    if state.get('certificate_id'):
        call('DELETE', f"/certificates/{state['certificate_id']}")
        print(f"Revoked certificate {state['certificate_id']}")


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('setup', 'cleanup'):
        raise SystemExit(__doc__)
    (setup if sys.argv[1] == 'setup' else cleanup)(sys.argv[2])
