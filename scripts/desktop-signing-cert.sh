#!/bin/bash
# Creates a local self-signed code-signing certificate "Figma MCP Desktop Local"
# in the login keychain. desktop/build.sh signs the app with it, so the app keeps
# the same identity across rebuilds and Keychain stops asking after every build.
# It is only good on this Mac: it is not trusted by anyone else and not notarized.
set -euo pipefail

name="Figma MCP Desktop Local"
if security find-certificate -c "$name" >/dev/null 2>&1; then
  echo "Certificate \"$name\" already exists."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat >"$work/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF

openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$work/cert.cnf" \
  -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
pass=$(openssl rand -hex 16)
openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" \
  -name "$name" -out "$work/cert.p12" -passout "pass:$pass" 2>/dev/null \
  || openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" \
       -name "$name" -out "$work/cert.p12" -passout "pass:$pass"
security import "$work/cert.p12" -k "$HOME/Library/Keychains/login.keychain-db" \
  -P "$pass" -T /usr/bin/codesign
echo "Created \"$name\". Rebuild the app (npm run desktop:build) — Keychain asks once more, then remembers."
