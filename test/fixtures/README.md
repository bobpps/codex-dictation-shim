# Fixtures

`localhost-cert.pem` and `localhost-key.pem` are a public, test-only self-signed certificate
and private key for localhost/127.0.0.1. They are not production credentials. The certificate
expires in September 2036. Tests use Node's additional CA mechanism in a child process to
verify HTTPS/HTTP2 without disabling certificate checks. No openssl installation is required
to run the tests.
